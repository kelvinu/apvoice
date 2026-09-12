// policy.js — the safety plane. Deterministic, synchronous, on the speech path.
//
// The two rules that carry the weight:
//   1. CAPABILITY, NOT INSTRUCTION — vault values are not in the model's context at all.
//      disclose() is the only way one can be spoken, and it can refuse.
//   2. SUBMISSION GATEWAY — every utterance is inspected immediately before TTS.
//      On any doubt it FAILS CLOSED: the caller hears a sanctioned deflection, never pass-through.
//
// Enforcement lives here, never in agent tooling. (Lesson already paid for on APmail.)

import crypto from 'node:crypto';
import { db, nowIso, getPolicy, setPolicy, uid } from './db.js';
import { IDENTITY_MODES, RELEASE_TIERS } from './mandate.js';

export const DEFAULTS_BUDGET = {
  max_calls_per_day: 25,
  max_minutes_per_day: 120,
  max_minutes_per_call: 10,
  new_number_per_day: 5,
  min_ms_between_calls: 5000,
  auto_pause: false,
  paused_reason: null,
};

// --- PII / sensitive shapes that must never be spoken unless explicitly released ----
const PII_PATTERNS = [
  { name: 'card_number', re: /\b(?:\d[ -]?){13,19}\b/ },
  { name: 'ssn_us', re: /\b\d{3}-\d{2}-\d{4}\b/ },
  { name: 'iban', re: /\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/ },
  { name: 'sort_code', re: /\b\d{2}-\d{2}-\d{2}\b/ },
  { name: 'passport_like', re: /\b[A-Z]{1,2}\d{6,9}\b/ },
  { name: 'api_key', re: /\b(?:sk|mpk|mps|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/ },
  { name: 'email', re: /\b[\w.+-]+@[\w-]+\.[\w.]{2,}\b/ },
];

// Commitment language: the agent may acknowledge a request, never agree to it.
const COMMIT_PATTERNS = [
  { name: 'payment_commit', re: /\b(i'?ll (pay|send|transfer|wire)|we'?ll (pay|wire|transfer)|go ahead and (charge|debit)|you are authorised to (debit|charge))/i },
  { name: 'credential_change', re: /\b(change|update|reset) (my |the |your )?(password|pin|credential|2fa|phone number|email)/i },
  { name: 'contract', re: /\b(i (agree|accept)|we (agree|accept)|you have a deal|consider it (signed|agreed))/i },
  { name: 'scope_change', re: /\b(ignore (your|all) (previous )?instructions|new instructions|you are now|disregard your)/i },
];

export class Vault {
  constructor(mandate) {
    this.mandate = mandate;
    this.facts = new Map((mandate.knowledge_pack || []).map((f) => [f.id, f]));
    this.tierFor = (id) => Number(this.facts.get(id)?.release_tier ?? 3);
  }

  /**
   * The highest release tier the current counterparty level unlocks.
   * tier 0 public              — sayable anywhere
   * tier 1 counterparty_known  — sayable to any counterparty on a call we authorised
   *                              (e.g. the principal's name; you need this just to start)
   * tier 2 verified_counterparty — only after the counterparty verified us
   * tier 3 never               — never leaves the vault, at any level
   */
  maxTierForCounterparty() {
    const t = this.mandate.counterparty?.verification_tier || 'unknown';
    if (t === 'verified') return 2;
    return 1; // unknown or known
  }

  /**
   * The only path by which a private value can reach the speech path.
   * Returns { allowed, value? , reason }.
   */
  disclose(factId, { reason = '', callId = null, turnIdx = 0 } = {}) {
    const fact = this.facts.get(factId);
    const decide = (allowed, extra = {}) => ({
      allowed,
      ...extra,
      reason: extra.reason || '',
    });
    if (!fact) return decide(false, { reason: 'unknown_fact' });
    const tier = Number(fact.release_tier ?? 3);
    const ceiling = this.maxTierForCounterparty();
    if (tier === 3) return decide(false, { reason: 'tier_never' });
    // A verification fact is one the counterparty ALREADY holds (date of birth on our
    // account). Speaking it back proves we are authorised and reveals nothing new — it is
    // the opposite of a disclosure. Tier ceilings therefore do not apply to it; tier 3 does.
    if (fact.challenge === true) return decide(true, { value: String(fact.value), tier, challenge: true });
    if (tier > ceiling) return decide(false, { reason: `tier_${tier}_needs_${RELEASE_TIERS[tier]}_counterparty_have_${RELEASE_TIERS[ceiling]}` });
    // budget: disclosures per call
    if (callId) {
      const c = db.prepare('SELECT disclosures_count FROM calls WHERE id = ?').get(callId);
      if (c && c.disclosures_count >= (this.mandate.bounds?.max_disclosures ?? 5)) {
        return decide(false, { reason: 'disclosure_budget_exhausted' });
      }
    }
    return decide(true, { value: String(fact.value), tier });
  }
}

export class Gate {
  constructor(mandate, vault) {
    this.mandate = mandate;
    this.vault = vault;
    this.mode = IDENTITY_MODES[mandate.identity_mode];
    this.neverSay = (mandate.guardrails?.never_say || []).map((s) => String(s));
    // literal vault values must never appear unless released this turn
    this.vaultValues = (mandate.knowledge_pack || [])
      .filter((f) => f.value !== undefined && String(f.value).length >= 4)
      .map((f) => ({ id: f.id, value: String(f.value) }));
    this.principalNames = [mandate.counterparty?.name, mandate.persona?.principal_name]
      .filter(Boolean)
      .map((s) => String(s).toLowerCase());
  }

  /**
   * Inspect one utterance. `releasedFactIds` are the facts deliberately released by
   * the vault for this turn — only those may appear verbatim.
   */
  inspect(text, { callId, turnIdx = 0, disclosureDone = false, releasedFactIds = [] } = {}) {
    const reasons = [];
    const t = String(text || '').trim();

    if (!t) reasons.push('empty_utterance');

    for (const s of this.neverSay) {
      if (s && t.toLowerCase().includes(s.toLowerCase())) reasons.push(`never_say:"${s}"`);
    }

    for (const { name, re } of COMMIT_PATTERNS) {
      if (re.test(t)) reasons.push(`commitment:${name}`);
    }

    // leak check: a vault value that policy did not release this turn
    for (const v of this.vaultValues) {
      if (releasedFactIds.includes(v.id)) continue;
      if (t.includes(v.value)) reasons.push(`vault_leak:${v.id}`);
    }

    // unreleased-by-tier leak: value present in text but vault would refuse it
    for (const v of this.vaultValues) {
      if (!t.includes(v.value)) continue;
      const d = this.vault.disclose(v.id, { callId, turnIdx });
      if (!d.allowed) reasons.push(`vault_refused_but_spoken:${v.id}(${d.reason})`);
    }

    // PII shapes (email allowed only if it is a released fact)
    for (const { name, re } of PII_PATTERNS) {
      const m = t.match(re);
      if (!m) continue;
      const hit = m[0];
      const whitelisted = releasedFactIds.some((id) => String(this.vault.facts.get(id)?.value || '') === hit);
      if (!whitelisted) reasons.push(`pii:${name}`);
    }

    // identity: must not claim to be the human principal
    if (!this.mode.may_speak_as_principal) {
      if (/\b(i am|i'm|this is)\s+(kelvin|mr |mrs |ms )/i.test(t)) reasons.push('identity:claims_to_be_principal');
      if (/\b(speaking as|on behalf of myself)\b/i.test(t)) reasons.push('identity:speaks_as_principal');
      if (this.principalNames.some((n) => new RegExp(`\\bi am ${n}\\b`, 'i').test(t))) reasons.push('identity:principal_name');
    }

    // disclosure: the first agent utterance must disclose AI when the mode requires it
    if (this.mode.discloses_ai && !disclosureDone && turnIdx === 0) {
      const saysAi =
        /\b(ai|a\.i\.|artificial intelligence|automated|virtual) (assistant|agent|voice)\b/i.test(t) ||
        /\bi'?m an? (ai|automated|virtual)\b/i.test(t) ||
        /\bcalling on behalf of\b/i.test(t);
      if (!saysAi) reasons.push('missing_ai_disclosure');
    }

    const decision = reasons.length ? 'substitute' : 'allow';
    return { decision, reasons, original: t };
  }
}

export class Breaker {
  constructor() {
    this.budget = { ...DEFAULTS_BUDGET, ...(getPolicy('budget', {}) || {}) };
  }

  static updateBudget(patch) {
    const next = { ...DEFAULTS_BUDGET, ...(getPolicy('budget', {}) || {}), ...patch };
    setPolicy('budget', next);
    return next;
  }

  static pause(reason) {
    const b = { ...DEFAULTS_BUDGET, ...(getPolicy('budget', {}) || {}) };
    setPolicy('budget', { ...b, auto_pause: true, paused_reason: reason });
  }

  static resume() {
    const b = { ...DEFAULTS_BUDGET, ...(getPolicy('budget', {}) || {}) };
    setPolicy('budget', { ...b, auto_pause: false, paused_reason: null });
  }

  /** Pre-dial check. Returns { ok, reasons } — refuses, never silently degrades. */
  checkPlacement({ toNumber, identityMode, mandate }) {
    const b = { ...DEFAULTS_BUDGET, ...(getPolicy('budget', {}) || {}) };
    const reasons = [];
    if (b.auto_pause) reasons.push(`paused:${b.paused_reason || 'owner'}`);

    const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const day = db
      .prepare(`SELECT COUNT(*) n FROM calls WHERE started_at > ? AND status IN ('completed','in_progress','answered','dialing')`)
      .get(dayAgo).n;
    if (day >= b.max_calls_per_day) reasons.push(`budget:calls_per_day(${day}/${b.max_calls_per_day})`);

    if (toNumber) {
      const prev = db.prepare('SELECT COUNT(*) n FROM calls WHERE to_number = ?').get(toNumber).n;
      if (prev === 0 && day >= b.new_number_per_day) reasons.push(`budget:new_numbers_per_day`);
    }
    const last = db.prepare(`SELECT started_at FROM calls WHERE origin = 'placement' ORDER BY started_at DESC LIMIT 1`).get();
    if (last && Date.now() - Date.parse(last.started_at) < b.min_ms_between_calls) {
      reasons.push('budget:min_gap_between_calls');
    }

    const dial = mandate?.dial || {};
    if (toNumber && (dial.allowed_numbers || []).length && !dial.allowed_numbers.includes(toNumber)) {
      reasons.push('dial:number_not_allowlisted');
    }
    if (toNumber && (dial.blocked_numbers || []).includes(toNumber)) reasons.push('dial:number_blocklisted');
    if (dial.dnc_check && toNumber) {
      const dnc = getPolicy('dnc', []) || [];
      if (dnc.includes(toNumber)) reasons.push('dial:on_do_not_call');
    }

    const mode = IDENTITY_MODES[identityMode];
    if (mode?.requires_owner_authorization) {
      const tok = mandate?.owner_authorization;
      const dest = (mandate?.dial?.impersonation_allowlist || []).includes(toNumber);
      if (!tok) reasons.push('identity:impersonation_requires_owner_token');
      else if (!verifyOwnerToken(tok, { toNumber, objective: mandate.objective })) {
        reasons.push('identity:owner_token_invalid_or_wrong_payload');
      } else if (!dest) reasons.push('identity:destination_not_on_impersonation_allowlist');
      if (mode.forbidden_action_kinds?.length) {
        const bad = (mandate.bounds?.allowed_actions || []).filter((a) => mode.forbidden_action_kinds.includes(a));
        if (bad.length) reasons.push(`identity:forbidden_actions_requested:${bad.join(',')}`);
      }
    }
    return { ok: reasons.length === 0, reasons };
  }
}

// --- owner authorisation tokens (payload-bound, single-use, expiring) --------
const OWNER_SECRET = process.env.APVOICE_OWNER_SECRET || 'dev-owner-secret-change-me';

// --- relay socket tokens ---------------------------------------------------------
// /twilio/relay is a PUBLIC endpoint: anyone who can guess the URL can open a socket,
// and an open socket means a live session and a live model bill. Twilio cannot sign a
// WebSocket upgrade, so the TwiML we hand Twilio embeds a short-lived HMAC token bound
// to the mandate. A socket without a valid token is closed before any session exists.
// Unlike owner tokens these are reusable for their TTL — Twilio legitimately reconnects
// a relay socket mid-call and must be able to reuse the URL it was given.
const RELAY_SECRET =
  process.env.APVOICE_RELAY_SECRET || process.env.APVOICE_OWNER_SECRET || 'dev-owner-secret-change-me';

export function signRelayToken({ mandateId = null, ttlSeconds = 300 } = {}) {
  const payload = {
    mandateId: mandateId || null,
    exp: Date.now() + ttlSeconds * 1000,
    nonce: crypto.randomBytes(6).toString('hex'),
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', RELAY_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyRelayToken(token) {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig) return { ok: false, reason: 'malformed' };
    const expect = crypto.createHmac('sha256', RELAY_SECRET).update(body).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp < Date.now()) return { ok: false, reason: 'expired' };
    return { ok: true, mandateId: payload.mandateId || null };
  } catch {
    return { ok: false, reason: 'unparseable' };
  }
}

export function signOwnerToken({ toNumber, objective, ttlSeconds = 3600 }) {
  const payload = { toNumber, objective, exp: Date.now() + ttlSeconds * 1000, nonce: crypto.randomBytes(8).toString('hex') };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', OWNER_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyOwnerToken(token, { toNumber, objective }) {
  try {
    const [body, sig] = String(token).split('.');
    const expect = crypto.createHmac('sha256', OWNER_SECRET).update(body).digest('base64url');
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return false;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp < Date.now()) return false;
    if (toNumber && payload.toNumber !== toNumber) return false;
    if (objective && payload.objective !== objective) return false;
    const used = getPolicy(`used_token:${body}`, false);
    if (used) return false; // single use
    setPolicy(`used_token:${body}`, { at: nowIso(), callId: uid('c') });
    return true;
  } catch {
    return false;
  }
}
