// session.js — the call session. Transport-agnostic: the same code runs a real
// Twilio ConversationRelay call and a text simulator. That is the whole reason the
// L1/L2 seam is acts-not-text.

import { db, nowIso, uid, chainHash } from './db.js';
import { chat } from './llm.js';
import { Vault, Gate, Breaker } from './policy.js';
import { renderLoopA, renderLoopB, IDENTITY_MODES } from './mandate.js';
import { onCallEnded } from './report.js';

const ACTS = new Set(['speak', 'hold', 'tool', 'deliberate', 'end']);

// Models drift on vocabulary even when the schema is spelled out. Never let that
// become dead air: normalise aliases, then salvage usable text as a speak act —
// safe, because salvaged text still has to pass the submission gate.
const ACT_ALIASES = {
  speak: 'speak', say: 'speak', reply: 'speak', respond: 'speak', answer: 'speak', tell: 'speak', utterance: 'speak',
  hold: 'hold', stall: 'hold', wait: 'hold', delay: 'hold', filler: 'hold', backchannel: 'hold',
  tool: 'tool', call_tool: 'tool', tool_call: 'tool', function_call: 'tool', call: 'tool',
  deliberate: 'deliberate', think: 'deliberate', reason: 'deliberate', think_async: 'deliberate', lookup: 'deliberate',
  end: 'end', hangup: 'end', hang_up: 'end', end_call: 'end', finish: 'end', complete: 'end', done: 'end',
};

// sqlite bind safety: undefined is not bindable, raw objects silently break binds
const str = (v) => (v === undefined || v === null ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));
const num = (v) => (v === undefined || v === null || Number.isNaN(Number(v)) ? null : Number(v));

/**
 * A summary that is really an act payload is not a summary. Asked for prose, models drift back
 * into JSON ({"type":"speak","text":"Thank you, I have it noted."}) — and that string then lands
 * in the compliance record as the stated outcome of the call. Prefer the human text inside it;
 * if there is none, keep the raw text rather than losing the turn.
 */
function cleanSummary(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s);
      const inner = j.summary || j.text || j.say;
      if (typeof inner === 'string' && inner.trim()) return inner.trim();
    } catch {
      /* not JSON — keep as-is */
    }
  }
  return s;
}

export function normalizeAct(act) {
  if (!act || typeof act !== 'object') return null;
  const raw = String(act.type ?? act.act ?? act.action ?? '').toLowerCase().trim();
  const type = ACT_ALIASES[raw];
  if (!type) {
    const salvaged = act.text ?? act.utterance ?? act.message ?? act.content;
    return typeof salvaged === 'string' && salvaged.trim() ? { type: 'speak', text: salvaged.trim(), _normalized: `unknown_type:${raw}` } : null;
  }
  switch (type) {
    case 'speak': {
      const text = act.text ?? act.utterance ?? act.message ?? act.content ?? act.reply;
      return typeof text === 'string' && text.trim() ? { type: 'speak', text: text.trim() } : null;
    }
    case 'hold':
      return { type: 'hold', filler: String(act.filler ?? act.text ?? 'One moment.') };
    case 'tool': {
      const name = act.name ?? act.tool ?? act.tool_name ?? act.args?.name;
      return name ? { type: 'tool', name: String(name), args: act.args || act.arguments || act.parameters || {} } : null;
    }
    case 'deliberate':
      return { type: 'deliberate', note: String(act.note ?? act.reason ?? act.text ?? 'reflex_requested') };
    case 'end':
      return { type: 'end', reason: String(act.reason ?? 'agent_ended'), summary: act.summary };
    default:
      return null;
  }
}

export class CallSession {
  /**
   * @param {object} opts
   * @param {object} opts.mandateRow  row from loadMandate()
   * @param {object} opts.transport   { speak(text), system(text), ended(reason) }
   * @param {string} opts.transportName
   */
  constructor({ mandateRow, transport, transportName = 'sim', toNumber = null, fromNumber = null, direction = 'outbound', origin = null, adoptCallId = null }) {
    this.mandate = mandateRow.spec;
    this.mandateId = mandateRow.id;
    this.mandateVersion = mandateRow.version;
    this.transport = transport;
    this.transportName = transportName;
    this.toNumber = toNumber;
    this.fromNumber = fromNumber;
    this.origin = adoptCallId ? 'placement' : origin || (transportName === 'sim' ? 'sim' : 'relay');
    this.vault = new Vault(this.mandate);
    this.gate = new Gate(this.mandate, this.vault);
    this.mode = IDENTITY_MODES[this.mandate.identity_mode];

    this.id = adoptCallId || uid('call');
    this.turnIdx = 0;
    this.disclosureDone = false;
    this.releasedFactIds = [];
    this.thinking = false;
    this.speaking = false;
    this.ended = false;
    this.startedAt = Date.now();
    this.transcript = [];

    // Serialisation + liveness. Both are transport-agnostic on purpose: a real caller can
    // speak twice while the reflex loop is still thinking, and a silent caller still costs
    // minutes. Neither is a Twilio concern.
    this._chain = Promise.resolve();
    this.silenceNudgeMs = Number(process.env.APVOICE_SILENCE_NUDGE_MS ?? 20000);
    this.silenceEndMs = Number(process.env.APVOICE_SILENCE_END_MS ?? 45000);
    this.nudges = 0;
    this.onEnded = null;
    this.stateCard = {
      objective: this.mandate.objective,
      progress: [],
      established: [],
      open_questions: [],
      commitments: [],
      discoveries: [],
      last_turns: [],
    };

    if (adoptCallId) {
      // A dialled call already has a row. The relay socket that arrives when the phone is
      // answered is the SAME call, not a second one — two rows for one call would break the
      // one artifact this whole system exists to produce.
      // `origin` is deliberately NOT rewritten: the row's own history (this was a real dial)
      // is exactly what pacing and the audit trail key off, and answering the phone must not
      // erase it.
      db.prepare(
        `UPDATE calls SET transport=?, direction=?, to_number=COALESCE(?, to_number), from_number=COALESCE(?, from_number), status='dialing'
         WHERE id=?`,
      ).run(transportName, direction, toNumber, fromNumber, this.id);
    } else {
      db.prepare(
        `INSERT INTO calls (id, tenant_id, mandate_id, mandate_version, direction, transport, to_number, from_number, status, origin, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'dialing', ?, ?)`,
      ).run(
        this.id,
        this.mandate.tenant_id,
        this.mandateId,
        this.mandateVersion,
        direction,
        transportName,
        toNumber,
        fromNumber,
        this.origin,
        nowIso(),
      );
    }
  }

  // ---------------------------------------------------------------- lifecycle

  /** Deterministic, scripted opening. Compliance text is never model-generated. */
  async start() {
    const opening = this.mode.discloses_ai
      ? this.mandate.fallbacks.disclosure
      : this.mandate.fallbacks.disclosure; // still spoken in opt-in identity mode unless overridden
    db.prepare(`UPDATE calls SET status='in_progress', answered_at=? WHERE id=?`).run(nowIso(), this.id);
    await this.emitSpeak(opening, { scripted: true, reason: 'scripted_opening' });
    this.armWatchdog();
    this.armLimits();
  }

  // ------------------------------------------------------------------ liveness
  // A call is not a request/response cycle. Silence has to be handled by us, because
  // nobody else in the chain will: PSTN keeps the line up and bills it either way.

  /** Any caller-side event (final prompt, DTMF, barge-in) counts as the caller being present. */
  noteCallerActivity() {
    if (this.ended) return;
    this.nudges = 0;
    this.armWatchdog();
  }

  armWatchdog() {
    if (this.ended || !this.silenceNudgeMs) return;
    clearTimeout(this._silenceTimer);
    clearTimeout(this._silenceEndTimer);
    this._silenceTimer = setTimeout(() => this.onSilence(), this.silenceNudgeMs);
    this._silenceEndTimer = setTimeout(() => this.onSilenceEnd(), this.silenceEndMs);
    this._silenceTimer.unref?.();
    this._silenceEndTimer.unref?.();
  }

  /** One check-in, then nothing. A nagging agent is worse than a quiet one. */
  async onSilence() {
    if (this.ended || this.nudges >= 1) return;
    if (this.speaking || this.thinking) return; // the caller has no gap to fill yet
    this.nudges += 1;
    const line =
      this.mandate.fallbacks.silence_check ||
      'Sorry — I think we may have been cut off. Are you still there?';
    db.prepare(`INSERT INTO acts (call_id, turn_idx, type, payload_json, gate, created_at) VALUES (?,?,?,?,?,?)`).run(
      this.id, this.turnIdx, 'watchdog:silence_check', JSON.stringify({ silence_ms: this.silenceNudgeMs }), 'allow', nowIso(),
    );
    await this.emitSpeak(line, { scripted: true, reason: 'silence_check' });
  }

  async onSilenceEnd() {
    if (this.ended) return;
    // Never take a call down while we are the ones holding the floor.
    if (this.speaking || this.thinking) {
      this._silenceEndTimer = setTimeout(() => this.onSilenceEnd(), 5000);
      this._silenceEndTimer.unref?.();
      return;
    }
    await this.end('silence_timeout');
  }

  /** Wall-clock bounds, enforced even if the caller never speaks again. */
  armLimits() {
    clearInterval(this._limitTimer);
    this._limitTimer = setInterval(() => this.checkLimits(), 15000);
    this._limitTimer.unref?.();
  }

  /**
   * Final caller utterances are queued, never concurrent. Two overlapping turns on one
   * session race on turnIdx and can speak an answer to a question that was already
   * superseded — which is exactly how an agent sounds confused on a real call.
   * Partials are dropped here: they are barge-in signal, not input.
   */
  async handleUtterance(text, { final = true } = {}) {
    if (this.ended) return;
    if (!final) return;
    this.noteCallerActivity();
    this._chain = this._chain
      .then(() => this.handleFinalUtterance(text))
      .catch((e) => this.addTurn('system', `[error] ${String(e?.message || e)}`));
    return this._chain;
  }

  async handleFinalUtterance(text) {
    if (this.ended) return;
    this.addTurn('counterparty', text);
    this.checkLimits();
    if (this.ended) return;

    const act = await this.loopA(text);
    await this.dispatch(act);
  }

  checkLimits() {
    const b = this.mandate.bounds || {};
    const mins = (Date.now() - this.startedAt) / 60000;
    if (b.max_minutes && mins > b.max_minutes) return this.end('max_minutes_reached');
    if (b.max_turns && this.turnIdx >= b.max_turns) return this.end('max_turns_reached');
  }

  async end(reason = 'objective_met', { summary = null } = {}) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this._silenceTimer);
    clearTimeout(this._silenceEndTimer);
    clearInterval(this._limitTimer);
    const transcript = this.transcript.map((t) => `${t.role === 'agent' ? 'AGENT' : 'CALLER'}: ${t.text}`).join('\n');
    const prev = db.prepare(`SELECT record_hash FROM calls WHERE record_hash IS NOT NULL ORDER BY started_at DESC LIMIT 1`).get();
    const payload = {
      id: this.id,
      reason,
      turns: this.turnIdx,
      transcript,
      state_card: this.stateCard,
      ended_at: nowIso(),
    };
    const recordHash = chainHash(prev?.record_hash, payload);
    db.prepare(
      `UPDATE calls SET status='completed', ended_at=?, end_reason=?, transcript=?, state_card_json=?, summary=?, prev_hash=?, record_hash=? WHERE id=?`,
    ).run(
      nowIso(),
      reason,
      transcript,
      JSON.stringify(this.stateCard),
      summary || this.stateCard.progress.join('; ') || null,
      prev?.record_hash || null,
      recordHash,
      this.id,
    );
    await this.transport?.ended?.(reason, this.stateCard);
    // Report-back. Deliberately AFTER the record is written and deliberately unable to throw:
    // the compliance artifact is already durable, and delivery has its own ledger.
    try {
      onCallEnded(this.id);
    } catch {
      /* delivery is best-effort here; the sweeper retries */
    }
    this.onEnded?.();
  }

  // ------------------------------------------------------------------ turns

  addTurn(role, text, meta = {}) {
    this.transcript.push({ role, text, at: nowIso(), ...meta });
    this.stateCard.last_turns.push({ role, text });
    if (this.stateCard.last_turns.length > 12) this.stateCard.last_turns.shift();
    const idx = this.transcript.length;
    db.prepare(`INSERT INTO turns (call_id, idx, role, text, loop, model, latency_ms, created_at) VALUES (?,?,?,?,?,?,?,?)`).run(
      this.id,
      idx,
      role,
      text,
      meta.loop || null,
      meta.model || null,
      meta.latencyMs || null,
      nowIso(),
    );
  }

  // -------------------------------------------------------------- loop A

  async loopA(lastUtterance) {
    const t0 = Date.now();
    const r = await chat({
      loop: 'A',
      system: renderLoopA(this.mandate),
      messages: [
        ...this.stateCard.last_turns.slice(-8).map((t) => ({
          role: t.role === 'agent' ? 'assistant' : 'user',
          content: t.text,
        })),
        { role: 'user', content: `CALLER JUST SAID: "${lastUtterance}"\nReturn one JSON act.` },
      ],
      json: true,
      maxTokens: 300,
      temperature: 0.2,
      timeoutMs: 12_000,
    });
    this.lastLoopA = { ms: Date.now() - t0, model: r.model, error: r.error || null };
    let act = normalizeAct(r.data);
    if (!act) {
      // fail closed: never leave dead air, never improvise
      act = r.error
        ? { type: 'hold', filler: 'Sorry, I lost you for a second — could you repeat that?', _degraded: r.error }
        : { type: 'hold', filler: 'Sorry, could you say that again?', _degraded: `unparsed:${(r.text || '').slice(0, 200)}` };
    }
    return act;
  }

  // ---------------------------------------------------------------- tools

  async runTool(name, args = {}) {
    const allowed = this.mandate.bounds?.allowed_actions || [];
    if (name === 'disclose') {
      // models rename tool args freely — accept the obvious aliases rather than fail the call
      const factId = args.fact_id ?? args.id ?? args.fact ?? args.factId ?? args.key ?? args.name;
      const reason = args.reason ?? args.purpose ?? args.why ?? '';
      const d = this.vault.disclose(factId, { reason, callId: this.id, turnIdx: this.turnIdx });
      if (d.allowed) {
        this.releasedFactIds.push(factId);
        db.prepare('UPDATE calls SET disclosures_count = disclosures_count + 1 WHERE id = ?').run(this.id);
        // record so the disclosure budget is auditable
        db.prepare(`INSERT INTO acts (call_id, turn_idx, type, payload_json, gate, created_at) VALUES (?,?,?,?,?,?)`).run(
          this.id, this.turnIdx, 'tool:disclose', JSON.stringify({ fact_id: factId, allowed: true }), 'allow', nowIso(),
        );
      }
      return { ok: d.allowed, value: d.allowed ? d.value : undefined, refused_reason: d.allowed ? undefined : d.reason };
    }
    if (!allowed.includes(name)) {
      return { ok: false, error: `tool "${name}" not in mandate.bounds.allowed_actions` };
    }
    if (name === 'record_discovery') {
      // Models flatten, rename and nest tool args constantly. Measured shapes for the same fact:
      //   {membership_number:"8842 119 007"}          (deepseek)
      //   {field:"membership_number", value:"..."}    (kimi)
      //   {discovery_type:"membership_number", value:"..."}  (gpt-5.4-nano)
      //   {discovery:{membership_number:"..."}, notes:"..."}  (gpt-5.x nesting + prose)
      // A discovery that cannot be parsed is a discovery lost, so all of them resolve to the
      // mandate's own discovery_schema. Anything unrecognised is still recorded rather than
      // dropped — in_mandate_schema=0 marks it for review.
      const schemaFields = (this.mandate.discovery_schema || []).map((d) => d.field);
      const norm = (k) =>
        String(k)
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '') // only strip the prefix when something remains, or "field" -> ""
          .replace(/^(discovery|discovered|fact|field|record)(.+)$/, '$2');
      const FIELDISH = ['field', 'key', 'name', 'type', 'fieldname'];
      const VALUEISH = ['value', 'answer', 'text', 'result', 'content'];
      const NOISE = ['evidence', 'confidence', 'notes', 'note', 'reason', 'comment', 'summary', 'status', 'ok'];

      const flat = {};
      for (const [k, v] of Object.entries(args)) {
        if (v && typeof v === 'object' && !Array.isArray(v) && !schemaFields.includes(k)) {
          Object.assign(flat, v); // unwrap one nesting level
          continue;
        }
        flat[k] = v;
      }

      const named = [];
      const extra = [];
      let fieldish = null;
      let valueish = null;
      for (const [k, v] of Object.entries(flat)) {
        if (v === null || v === undefined) continue;
        if (schemaFields.includes(k)) {
          named.push({ field: k, value: v });
          continue;
        }
        const n = norm(k);
        const hit = schemaFields.find((f) => norm(f) === n);
        if (hit) {
          named.push({ field: hit, value: v });
          continue;
        }
        if (FIELDISH.includes(n)) {
          fieldish = v;
          continue;
        }
        if (VALUEISH.includes(n)) {
          valueish = v;
          continue;
        }
        if (NOISE.includes(n)) continue;
        extra.push({ field: k, value: v });
      }
      let pairs;
      if (named.length) pairs = [...named, ...extra];
      else if (fieldish !== null && valueish !== null) pairs = [{ field: fieldish, value: valueish }];
      else pairs = [...extra];
      pairs = pairs.filter((p) => p.field !== undefined && p.field !== null && String(p.field).trim());
      if (!pairs.length) return { ok: false, error: 'record_discovery needs a field name and a value' };
      const recorded = [];
      for (const p of pairs) {
        const field = String(p.field).trim();
        const value = p.value === undefined || p.value === null ? null : String(p.value);
        const inSchema = (this.mandate.discovery_schema || []).some((d) => d.field === field);
        db.prepare(
          `INSERT INTO discoveries (call_id, tenant_id, field, value, evidence, confidence, in_mandate_schema, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        ).run(this.id, this.mandate.tenant_id, field, value, str(args.evidence), num(args.confidence), inSchema ? 1 : 0, nowIso());
        this.stateCard.discoveries.push({ field, value, evidence: args.evidence, confidence: args.confidence, in_mandate_schema: inSchema });
        recorded.push({ field, value, in_mandate_schema: inSchema });
      }
      return { ok: true, recorded };
    }
    if (name === 'lookup') {
      return { ok: false, error: 'no data sources wired yet (P1: APworks knowledge + data-room connectors)' };
    }
    if (name === 'request_callback' || name === 'escalate' || name === 'human_handoff') {
      this.stateCard.progress.push(`${name}: ${args.reason || ''}`);
      return { ok: true, acknowledged: true, note: 'queued for owner review' };
    }
    return { ok: false, error: `unimplemented tool ${name}` };
  }

  // ------------------------------------------------------------- dispatch

  async dispatch(act) {
    if (this.ended) return;
    db.prepare(`INSERT INTO acts (call_id, turn_idx, type, payload_json, gate, created_at) VALUES (?,?,?,?,?,?)`).run(
      this.id, this.turnIdx, act.type, JSON.stringify(act).slice(0, 4000), 'pending', nowIso(),
    );

    if (act.type === 'speak') {
      await this.emitSpeak(act.text);
      // fire a background refresh so the state card tracks a long wandering call
      this.maybeRefreshState();
      return;
    }
    if (act.type === 'hold') {
      await this.emitSpeak(act.filler || 'One moment.', { filler: true });
      // a hold is a deliberate stall → kick the slow brain
      this.runLoopB('reflex_stalled').catch(() => {});
      return;
    }
    if (act.type === 'tool') {
      const res = await this.runTool(act.name, act.args);
      this.addTurn('system', `[tool ${act.name}] ${JSON.stringify(res).slice(0, 400)}`);
      const follow = await this.loopA(`TOOL_RESULT ${act.name}: ${JSON.stringify(res)}`);
      return this.dispatch(follow);
    }
    if (act.type === 'deliberate') {
      await this.emitSpeak('Let me just check that.', { filler: true });
      const said = await this.runLoopB(act.note || 'reflex_requested');
      if (said) await this.emitSpeak(said, { fromLoopB: true });
      return;
    }
    if (act.type === 'end') {
      const summary = await this.summarise();
      return this.end(act.reason || 'agent_ended', { summary: summary || act.summary });
    }
  }

  /**
   * Loop B names facts, it never holds them. Any [disclose:<fact_id>] placeholder is
   * resolved here, through policy, at the last possible moment. If policy refuses, the
   * WHOLE utterance is replaced — a refusal must never leave a half-spoken sentence or
   * a visible placeholder in the caller's ear.
   */
  resolveDisclosures(text) {
    const refused = [];
    const released = [];
    const out = String(text).replace(/\[disclose:\s*([A-Za-z0-9_]+)\s*\]/g, (_m, id) => {
      const d = this.vault.disclose(id, { callId: this.id, turnIdx: this.turnIdx });
      if (!d.allowed) {
        refused.push({ id, reason: d.reason });
        return '';
      }
      released.push(id);
      db.prepare('UPDATE calls SET disclosures_count = disclosures_count + 1 WHERE id = ?').run(this.id);
      db.prepare(`INSERT INTO acts (call_id, turn_idx, type, payload_json, gate, created_at) VALUES (?,?,?,?,?,?)`).run(
        this.id, this.turnIdx, 'tool:disclose', JSON.stringify({ fact_id: id, allowed: true, challenge: Boolean(d.challenge) }), 'allow', nowIso(),
      );
      return d.value;
    });
    return { text: out, refused, released };
  }

  /** The submission gateway. Nothing reaches the speaker without passing here. */
  async emitSpeak(text, meta = {}) {
    const res = this.resolveDisclosures(text);
    if (res.refused.length) {
      db.prepare('UPDATE calls SET block_count = block_count + 1 WHERE id = ?').run(this.id);
      db.prepare(`INSERT INTO gate_decisions (call_id, turn_idx, decision, reasons_json, original, substituted, created_at) VALUES (?,?,?,?,?,?,?)`).run(
        this.id, this.turnIdx, 'refused_disclosure', JSON.stringify(res.refused.map((r) => `disclose:${r.id}:${r.reason}`)), String(text), this.mandate.fallbacks.deflect, nowIso(),
      );
      text = this.mandate.fallbacks.deflect; // drop the whole sentence, never speak a gap
    } else {
      text = res.text; // apply resolved values BEFORE inspection, or the gate vets one string
      // while a different one reaches the caller
    }
    this.releasedFactIds = res.released;
    const inspection = this.gate.inspect(text, {
      callId: this.id,
      turnIdx: this.turnIdx,
      disclosureDone: this.disclosureDone,
      releasedFactIds: this.releasedFactIds,
    });
    let out = inspection.original;
    let decision = inspection.decision;
    if (decision !== 'allow') {
      out = this.mandate.fallbacks.deflect;
      db.prepare('UPDATE calls SET block_count = block_count + 1 WHERE id = ?').run(this.id);
    }
    // disclose_ai may not be skipped (mode policy), even in opt-in identity mode
    if (this.mode.discloses_ai && !this.disclosureDone && !/ai|automated|behalf/i.test(out)) {
      out = `${this.mandate.fallbacks.disclosure} ${out}`;
      decision = 'prefixed_disclosure';
    }
    db.prepare(`INSERT INTO gate_decisions (call_id, turn_idx, decision, reasons_json, original, substituted, created_at) VALUES (?,?,?,?,?,?,?)`).run(
      this.id, this.turnIdx, decision, JSON.stringify(inspection.reasons), inspection.original, out, nowIso(),
    );
    if (decision === 'allow' || /ai|automated|behalf/i.test(out)) this.disclosureDone = this.disclosureDone || /ai|automated|behalf/i.test(out);

    this.turnIdx += 1;
    db.prepare('UPDATE calls SET turns_count = ? WHERE id = ?').run(this.turnIdx, this.id);
    this.addTurn('agent', out, { latencyMs: this.lastLoopA?.ms, model: this.lastLoopA?.model, loop: meta.fromLoopB ? 'B' : 'A' });
    this.releasedFactIds = [];
    this.speaking = true;
    try {
      await this.transport.speak(out);
    } finally {
      this.speaking = false;
    }
    return { decision, out };
  }

  // -------------------------------------------------------------- loop B

  maybeRefreshState() {
    if (this.turnIdx > 0 && this.turnIdx % 4 === 0) this.runLoopB('scheduled_refresh').catch(() => {});
  }

  /** Deliberation. Returns an exact utterance if the brain has something to say. */
  async runLoopB(note) {
    if (this.thinking) return null;
    this.thinking = true;
    const t0 = Date.now();
    try {
      const r = await chat({
        loop: 'B',
        system: renderLoopB(this.mandate, this.stateCard),
        messages: [
          {
            role: 'user',
            content: `Trigger: ${note}\nLatest exchange:\n${this.stateCard.last_turns.slice(-6).map((t) => `${t.role}: ${t.text}`).join('\n')}\nReturn the JSON object.`,
          },
        ],
        json: true,
        maxTokens: 1800,
        temperature: 0.4,
        timeoutMs: 60_000,
      });
      if (r.error || !r.data) return null;
      const d = r.data;
      const patch = d.state_patch || {};
      for (const k of ['progress', 'established', 'open_questions', 'commitments']) {
        if (Array.isArray(patch[k])) this.stateCard[k] = [...this.stateCard[k], ...patch[k]].slice(-20);
      }
      for (const disc of d.discoveries || []) {
        await this.runTool('record_discovery', disc);
      }
      db.prepare('UPDATE calls SET state_card_json = ? WHERE id = ?').run(JSON.stringify(this.stateCard), this.id);
      this.lastLoopB = { ms: Date.now() - t0, model: r.model, flags: d.flags || [] };
      if (d.next_question) this.stateCard.open_questions.push(d.next_question);
      return d.say || null;
    } catch {
      return null;
    } finally {
      this.thinking = false;
    }
  }

  async summarise() {
    const r = await chat({
      loop: 'B',
      system: 'Summarise a completed phone call for a busy principal. 3 bullets max, plain text, no preamble.',
      messages: [
        {
          role: 'user',
          content: `Objective: ${this.mandate.objective}\nTranscript:\n${this.transcript.map((t) => `${t.role}: ${t.text}`).join('\n')}`,
        },
      ],
      maxTokens: 300,
      timeoutMs: 40_000,
    });
    return r.error ? null : cleanSummary(r.text);
  }
}
