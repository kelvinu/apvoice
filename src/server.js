// server.js — apvoice control plane + the two transports.
//
//   POST /v1/calls                     place (or dry-run) a call from a mandate
//   WS   /twilio/relay                 Twilio ConversationRelay socket  (real PSTN)
//   WS   /v1/sim                       text simulator socket           (no telephony)
//   GET  /v1/calls/:id                 the immutable call record
//
// One session core behind both sockets. Nothing about the brain is aware of telephony.

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { db, nowIso } from './db.js';
import { compileMandate, saveMandate, loadMandate, listMandates } from './mandate.js';
import { Breaker, signOwnerToken, signRelayToken, verifyRelayToken } from './policy.js';
import { CallSession } from './session.js';
import { routeInfo, setRouting, PROVIDERS } from './llm.js';
import { redacted, missingTwilio, twilioCreds, get as getKey } from './creds.js';
import { SimTransport } from './adapters/sim.js';
import { TwilioRelayTransport, placeCall, previewPayload, relayTwiml, verifyTwilioSignature, RELAY_PATH } from './adapters/twilio.js';
import { queueCallReport, deliverDue, listReports, reportById, retryReport } from './report.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.APVOICE_PORT || 8130);
const API_KEY = process.env.APVOICE_API_KEY || 'dev-apvoice-key';

const app = Fastify({ logger: { level: process.env.APVOICE_LOG || 'info' } });
await app.register(websocket);

// Twilio POSTs application/x-www-form-urlencoded to voice webhooks. Without a parser for
// that type Fastify answers 415 and the call never reaches the relay — a silent, total
// failure that only shows up the first time a real phone rings.
app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
  try {
    done(null, Object.fromEntries(new URLSearchParams(body || '')));
  } catch (e) {
    done(e);
  }
});

// One live session per provider call SID. Twilio re-opens the relay socket mid-call
// (network blip, carrier hop, deploy) and re-sends `setup` for the SAME call. Without
// this registry that reconnect mints a second session, re-speaks the opening greeting
// into a live call, and the closing old socket marks the real call hung up.
const RELAY_SESSIONS = new Map(); // callSid -> { session, transport }
const RELAY_ALLOW_ANON = process.env.APVOICE_ALLOW_ANON_RELAY === '1';

function authed(req) {
  const k = req.headers['x-api-key'] || req.query?.key;
  return k === API_KEY;
}

const isLoopback = (ip) => /^(::1|::ffff:127\.0\.0\.1|127\.)/.test(String(ip || ''));
const isPublicHost = (h) => /^https:\/\//.test(String(h || ''));

// Two rules that only bite once this thing has a public hostname — i.e. the first time it is
// deployed, which is the worst possible moment to discover them:
//
//  1. The console (/ui) is owner-only. On localhost that means "just open it"; on a public
//     hostname it means presenting the key. Otherwise a deployed apvoice serves its mandate
//     editor — and every live call, in real time — to anyone who finds the URL.
//  2. The public surface is exactly /healthz and /twilio/*. Nothing else.
app.addHook('onRequest', async (req, reply) => {
  const url = (req.url || '').split('?')[0];
  if (url === '/healthz' || url.startsWith('/twilio/')) return;
  if (url === '/ui') {
    if (authed(req) || isLoopback(req.ip)) return;
    return reply.code(401).send({ error: 'owner key required', hint: 'open /ui?key=<APVOICE_API_KEY>' });
  }
  if (!authed(req)) reply.code(401).send({ error: 'x-api-key required' });
});

// Fail closed at boot rather than serve a public voice endpoint on development secrets.
// A deployed apvoice holding the dev key would let anyone place calls, read every transcript
// and open the console. Better a dead boot than a live leak.
if (isPublicHost(process.env.APVOICE_PUBLIC_HOST)) {
  const weak = [];
  if (API_KEY === 'dev-apvoice-key') weak.push('APVOICE_API_KEY');
  if (!process.env.APVOICE_OWNER_SECRET) weak.push('APVOICE_OWNER_SECRET');
  if (!process.env.APVOICE_RELAY_SECRET && !process.env.APVOICE_OWNER_SECRET) weak.push('APVOICE_RELAY_SECRET');
  if (!process.env.TWILIO_AUTH_TOKEN) weak.push('TWILIO_AUTH_TOKEN');
  if (weak.length) {
    throw new Error(
      `refusing to serve ${process.env.APVOICE_PUBLIC_HOST} on development defaults: set ${weak.join(', ')}`,
    );
  }
}

// ------------------------------------------------------------------ health/routes
app.get('/healthz', async () => ({
  ok: true,
  at: nowIso(),
  routes: (() => {
    const r = routeInfo();
    return { loopA: `${r.loopA.name}:${r.loopA.model}`, loopB: `${r.loopB.name}:${r.loopB.model}` };
  })(),
  credentials: redacted(),
  twilio_missing: missingTwilio(),
  reports: (() => {
    const q = (s) => db.prepare('SELECT COUNT(*) n FROM reports WHERE status = ?').get(s).n;
    return { pending: q('pending'), delivered: q('delivered'), failed: q('failed') };
  })(),
  ui: '/ui',
}));

// ------------------------------------------------------------------ mandates
app.post('/v1/mandates', async (req, reply) => {
  try {
    const spec = compileMandate(req.body?.mandate || req.body || {});
    const saved = saveMandate(spec, { id: req.body?.id });
    return { ok: true, ...saved };
  } catch (e) {
    return reply.code(400).send({ ok: false, error: String(e.message || e) });
  }
});

app.get('/v1/mandates', async () => ({ ok: true, mandates: listMandates() }));

app.get('/v1/mandates/:id', async (req, reply) => {
  const m = loadMandate(req.params.id);
  if (!m) return reply.code(404).send({ ok: false, error: 'not found' });
  return { ok: true, id: m.id, version: m.version, spec: m.spec };
});

// ------------------------------------------------------------------ calls
app.post('/v1/calls', async (req, reply) => {
  const { mandate_id, mandate: inline, to, dry_run, custom = {}, voice } = req.body || {};
  let row = mandate_id ? loadMandate(mandate_id) : null;
  if (!row && inline) {
    const spec = compileMandate(inline);
    const saved = saveMandate(spec);
    row = loadMandate(saved.id);
  }
  if (!row) return reply.code(400).send({ ok: false, error: 'mandate_id or mandate required' });

  const breaker = new Breaker();
  const check = breaker.checkPlacement({ toNumber: to, identityMode: row.spec.identity_mode, mandate: row.spec });
  if (!check.ok) {
    return reply.code(403).send({ ok: false, error: 'placement refused', reasons: check.reasons });
  }

  if (dry_run) {
    return {
      ok: true,
      dry_run: true,
      would_dial: to,
      transport: 'twilio-relay',
      mandate: { id: row.id, version: row.version, objective: row.spec.objective },
      twilio: previewPayload({ to, publicHost: process.env.APVOICE_PUBLIC_HOST, voice, custom, mandateId: row.id }),
      can_dial_for_real: missingTwilio().length === 0 && Boolean(process.env.APVOICE_PUBLIC_HOST),
    };
  }

  const publicHost = process.env.APVOICE_PUBLIC_HOST;
  const res = await placeCall({
    to,
    publicHost,
    voice,
    custom: { mandate_id: row.id, ...custom },
    statusCallback: process.env.APVOICE_STATUS_CB,
    mandateId: row.id,
  });
  if (!res.ok) return reply.code(503).send({ ok: false, ...res });

  db.prepare(
    `INSERT INTO calls (id, tenant_id, mandate_id, mandate_version, direction, transport, to_number, from_number, status, origin, provider_call_sid, started_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    `call_${Math.random().toString(36).slice(2, 12)}`,
    row.spec.tenant_id,
    row.id,
    row.version,
    'outbound',
    'twilio-relay',
    to,
    twilioCreds().fromNumber,
    'dialing',
    'placement',
    res.callSid,
    nowIso(),
  );
  return { ok: true, provider: 'twilio', call_sid: res.callSid, status: res.status, relay_ready: true };
});

app.get('/v1/calls', async (req) => {
  const rows = db
    .prepare(
      `SELECT id, mandate_id, transport, origin, direction, to_number, status, turns_count, block_count, disclosures_count, started_at, ended_at, end_reason
       FROM calls ORDER BY started_at DESC LIMIT ?`,
    )
    .all(Number(req.query?.limit || 50));
  return { ok: true, calls: rows };
});

app.get('/v1/calls/:id', async (req, reply) => {
  const c = db.prepare('SELECT * FROM calls WHERE id = ?').get(req.params.id);
  if (!c) return reply.code(404).send({ ok: false, error: 'not found' });
  return {
    ok: true,
    call: c,
    turns: db.prepare('SELECT idx, role, text, loop, model, latency_ms, created_at FROM turns WHERE call_id = ? ORDER BY idx').all(c.id),
    acts: db.prepare('SELECT turn_idx, type, payload_json, gate FROM acts WHERE call_id = ? ORDER BY id').all(c.id),
    gate_decisions: db.prepare('SELECT turn_idx, decision, reasons_json, original, substituted FROM gate_decisions WHERE call_id = ? ORDER BY id').all(c.id),
    discoveries: db.prepare('SELECT field, value, evidence, confidence, in_mandate_schema FROM discoveries WHERE call_id = ?').all(c.id),
  };
});

app.get('/v1/discoveries', async (req) => {
  const where = ['tenant_id = ?'];
  const args = [req.query?.tenant_id || 't_default'];
  if (req.query?.call_id) {
    where.push('call_id = ?');
    args.push(req.query.call_id);
  }
  if (req.query?.field) {
    where.push('field = ?');
    args.push(req.query.field);
  }
  const rows = db
    .prepare(`SELECT * FROM discoveries WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
    .all(...args, Number(req.query?.limit || 100));
  return { ok: true, count: rows.length, discoveries: rows };
});

// ------------------------------------------------------------------ report-back
// Where did the outcome of this call actually land? The ledger is the answer, and it is
// readable so "the call happened and nobody heard about it" is a visible state, not silence.
app.get('/v1/reports', async (req) => ({
  ok: true,
  reports: listReports({
    callId: req.query?.call_id || null,
    status: req.query?.status || null,
    limit: Number(req.query?.limit || 50),
  }),
}));

app.get('/v1/reports/:id', async (req, reply) => {
  const r = reportById(req.params.id);
  if (!r) return reply.code(404).send({ ok: false, error: 'not found' });
  return { ok: true, ...r };
});

/** Re-queue a call's report (e.g. targets were added after the call, or a target was down). */
app.post('/v1/calls/:id/report', async (req, reply) => {
  const q = queueCallReport(req.params.id, { force: Boolean(req.body?.force) });
  if (!q.ok) return reply.code(404).send(q);
  await deliverDue({ limit: 20 });
  return { ...q, reports: listReports({ callId: req.params.id }) };
});

app.post('/v1/reports/:id/retry', async (req, reply) => {
  const r = retryReport(req.params.id);
  if (!r.ok) return reply.code(404).send(r);
  await deliverDue({ limit: 20 });
  return { ok: true, report: reportById(req.params.id) };
});

/** Flush anything pending — the same sweep the timer runs, available on demand. */
app.post('/v1/reports/flush', async () => ({ ok: true, results: await deliverDue({ limit: 50 }) }));

// ------------------------------------------------------------------ policy
app.get('/v1/policy', async () => ({
  ok: true,
  budget: { ...Breaker.DEFAULTS_BUDGET, ...(db.prepare(`SELECT value FROM policy_state WHERE key='budget'`).get() ? JSON.parse(db.prepare(`SELECT value FROM policy_state WHERE key='budget'`).get().value) : {}) },
  dnc: (db.prepare(`SELECT value FROM policy_state WHERE key='dnc'`).get()?.value ? JSON.parse(db.prepare(`SELECT value FROM policy_state WHERE key='dnc'`).get().value) : []),
}));

app.put('/v1/policy/budget', async (req) => ({ ok: true, budget: Breaker.updateBudget(req.body || {}) }));
app.post('/v1/policy/pause', async (req) => {
  Breaker.pause(req.body?.reason || 'owner');
  return { ok: true, paused: true };
});
app.post('/v1/policy/resume', async () => {
  Breaker.resume();
  return { ok: true, paused: false };
});
app.post('/v1/policy/dnc', async (req) => {
  const list = new Set(JSON.parse(db.prepare(`SELECT value FROM policy_state WHERE key='dnc'`).get()?.value || '[]'));
  if (req.body?.add) list.add(req.body.add);
  if (req.body?.remove) list.delete(req.body.remove);
  db.prepare(
    `INSERT INTO policy_state (key,value,updated_at) VALUES ('dnc',?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
  ).run(JSON.stringify([...list]), nowIso());
  return { ok: true, dnc: [...list] };
});

// ------------------------------------------------------------------ brain routing
// Which model answers is the one thing that has to be changeable while calls are in flight.
// No restart, no redeploy: this writes a tiny override file on the data volume that llm.js
// re-reads within ~2s, so a switch lands on the next turn. Env vars stay the baseline.
app.get('/v1/routing', async () => ({
  ok: true,
  providers: Object.entries(PROVIDERS).map(([name, p]) => ({
    name,
    base: p.base,
    key_env: p.keyEnv,
    key_present: Boolean(getKey(p.keyEnv)),
    models: p.models,
  })),
  routing: routeInfo(),
}));

const setRoutingHandler = async (req, reply) => {
  try {
    const routing = setRouting(req.body || {});
    return { ok: true, routing };
  } catch (e) {
    return reply.code(400).send({ ok: false, error: String(e.message || e) });
  }
};
app.put('/v1/routing', setRoutingHandler);
app.post('/v1/routing', setRoutingHandler);

app.post('/v1/owner-token', async (req) => {
  const { to, objective, ttl_seconds } = req.body || {};
  if (!to || !objective) return { ok: false, error: 'to and objective required' };
  return { ok: true, token: signOwnerToken({ toNumber: to, objective, ttlSeconds: ttl_seconds || 3600 }) };
});

// Short-lived, mandate-bound token for the public relay socket. Owners can mint one for a
// console/paging test without waiting for a real Twilio call.
app.post('/v1/relay-token', async (req) => {
  const { mandate_id, ttl_seconds } = req.body || {};
  const token = signRelayToken({ mandateId: mandate_id || null, ttlSeconds: ttl_seconds || 300 });
  return { ok: true, token, ttl_seconds: ttl_seconds || 300, path: RELAY_PATH };
});

// ------------------------------------------------------------------ Twilio side
// Twilio fetches this on answer and we hand back the relay socket URL, token embedded.
const voiceWebhook = async (req, reply) => {
  const mandateId = req.query?.mandate_id || req.body?.mandate_id || req.body?.MandateId;
  const host = process.env.APVOICE_PUBLIC_HOST;

  // This route MINTS relay tokens, so it must be sure it is talking to Twilio. Twilio signs
  // each webhook request; the signature covers the full URL (query string included) and every
  // form parameter. With no auth token configured we cannot verify anything, so the route is
  // restricted to loopback — a lab convenience that cannot be reached from the internet.
  const authToken = twilioCreds().authToken;
  if (authToken) {
    const v = verifyTwilioSignature({
      authToken,
      url: `${String(host || '').replace(/\/+$/, '')}${req.url}`,
      params: req.body && typeof req.body === 'object' ? req.body : {},
      signature: req.headers['x-twilio-signature'],
    });
    if (!v.ok) {
      app.log.warn({ reason: v.reason, ip: req.ip }, 'voice webhook refused: bad Twilio signature');
      return reply.code(403).send({ error: 'invalid Twilio signature', reason: v.reason });
    }
  } else if (!isLoopback(req.ip)) {
    app.log.warn({ ip: req.ip }, 'voice webhook refused: no auth token to verify against');
    return reply.code(403).send({ error: 'cannot verify caller: TWILIO_AUTH_TOKEN not configured' });
  }

  const wssUrl = `${String(host || 'wss://localhost').replace(/^http/, 'ws')}/twilio/relay`;
  const token = signRelayToken({ mandateId: mandateId || null, ttlSeconds: Number(process.env.APVOICE_RELAY_TOKEN_TTL || 900) });
  reply.header('content-type', 'text/xml');
  return relayTwiml({ wssUrl, voice: process.env.TWILIO_RELAY_VOICE, custom: { mandate_id: mandateId || '' }, token });
};
app.post('/twilio/voice', voiceWebhook);
app.get('/twilio/voice', voiceWebhook);

app.get('/twilio/relay', { websocket: true }, (socket, req) => {
  if (!RELAY_ALLOW_ANON) {
    const v = verifyRelayToken(req.query?.t);
    if (!v.ok) {
      app.log.warn({ reason: v.reason, ip: req.ip }, 'relay socket refused: bad relay token');
      try {
        socket.close(1008, 'relay token required');
      } catch {
        /* ignore */
      }
      return;
    }
  }
  const t = new TwilioRelayTransport(socket, { ip: req.ip, tokenMandate: verifyRelayToken(req.query?.t).mandateId || null });

  const attach = (session) => {
    t.session = session;
    // The session speaks through whatever wire currently carries the call. On a resume this
    // is the ONLY thing that moves the audio: forgetting it means the brain keeps working,
    // the turns keep recording, and the caller hears silence.
    session.transport = t;
    t.onInterrupt = (msg) => {
      session.noteCallerActivity();
      session.interruptedByCaller = (session.interruptedByCaller || 0) + 1;
    };
    t.onError = (msg) =>
      db.prepare(`INSERT INTO acts (call_id, turn_idx, type, payload_json, gate, created_at) VALUES (?,?,?,?,?,?)`).run(
        session.id, session.turnIdx, 'relay:error', JSON.stringify(msg).slice(0, 500), 'allow', nowIso(),
      );
    t.bind(session);
  };

  socket.on('message', async (raw, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg?.type !== 'setup') return;

    const callSid = msg.callSid;
    const existing = callSid ? RELAY_SESSIONS.get(callSid) : null;
    if (existing && !existing.session.ended) {
      // Resume: swap the wire under the same session. No second greeting, no second row.
      existing.transport.detach();
      existing.transport = t;
      t.meta.resumed = true;
      attach(existing.session);
      app.log.info({ callSid, callId: existing.session.id, turn: existing.session.turnIdx }, 'relay socket resumed');
      return;
    }

    const mandateId = msg.customParameters?.mandate_id || req.query?.mandate_id;
    const row = mandateId ? loadMandate(mandateId) : null;
    if (!row) {
      socket.send(JSON.stringify({ type: 'text', token: 'Sorry, this call is misconfigured. Goodbye.', last: true }));
      socket.send(JSON.stringify({ type: 'end' }));
      return;
    }
    const placed = callSid
      ? db.prepare(`SELECT id FROM calls WHERE provider_call_sid = ? AND origin = 'placement'`).get(callSid)
      : null;
    const session = new CallSession({
      mandateRow: row,
      transport: t,
      transportName: 'twilio-relay',
      toNumber: msg.to,
      fromNumber: msg.from,
      // If we dialled this call, adopt the row placement already created. If the caller
      // dialled us, this is a genuinely inbound call and deserves its own row.
      adoptCallId: placed?.id || null,
      direction: placed ? 'outbound' : 'inbound',
    });
    if (!placed) db.prepare('UPDATE calls SET provider_call_sid = ? WHERE id = ?').run(msg.callSid, session.id);
    if (callSid) RELAY_SESSIONS.set(callSid, { session, transport: t });
    session.onEnded = () => RELAY_SESSIONS.delete(callSid);
    attach(session);
    await session.start();
  });

  socket.on('close', async () => {
    if (t.superseded) return; // a newer socket owns this call; this close means nothing
    const session = t.session;
    if (session && !session.ended) await session.end('hangup');
  });
});

// ------------------------------------------------------------------ simulator socket
app.get('/v1/sim', { websocket: true }, (socket, req) => {
  let session = null;
  const transport = new SimTransport('sim');
  transport.onSpeak((text, reason) => {
    try {
      socket.send(JSON.stringify(text === null ? { type: 'ended', reason } : { type: 'agent', text, at: Date.now() }));
    } catch {
      /* ignore */
    }
  });

  socket.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.type === 'start') {
      const row = msg.mandate_id ? loadMandate(msg.mandate_id) : null;
      if (!row) return socket.send(JSON.stringify({ type: 'error', error: 'mandate_id required' }));
      const breaker = new Breaker();
      const check = breaker.checkPlacement({ toNumber: msg.to, identityMode: row.spec.identity_mode, mandate: row.spec });
      if (!check.ok) return socket.send(JSON.stringify({ type: 'error', error: 'placement refused', reasons: check.reasons }));
      session = new CallSession({ mandateRow: row, transport, transportName: 'sim', toNumber: msg.to || null, origin: 'sim' });
      socket.send(JSON.stringify({ type: 'started', call_id: session.id, mandate: { id: row.id, objective: row.spec.objective, identity_mode: row.spec.identity_mode } }));
      await session.start();
      return;
    }
    if (msg.type === 'utterance') {
      if (!session) return socket.send(JSON.stringify({ type: 'error', error: 'not started' }));
      await session.handleUtterance(msg.text || '');
      return;
    }
    if (msg.type === 'hangup') {
      if (session && !session.ended) await session.end('hangup');
      return;
    }
  });
});

// ------------------------------------------------------------------ UI
app.get('/ui', async (req, reply) => {
  const f = path.join(__dirname, '..', 'ui', 'index.html');
  reply.header('content-type', 'text/html; charset=utf-8');
  return fs.readFileSync(f, 'utf8');
});

await app.listen({ port: PORT, host: '0.0.0.0' });
app.log.info(`apvoice listening on :${PORT}  (ui: /ui)`);

// Report-back sweeper. A call ending is the only moment we know a report exists, so anything
// that failed there (a target down, a slow endpoint) has to be retried by something that is
// not the call path. Silent by design: the ledger and /healthz hold the truth.
const SWEEP_MS = Number(process.env.APVOICE_REPORT_SWEEP_MS || 15000);
if (SWEEP_MS > 0) {
  const timer = setInterval(() => {
    deliverDue({ limit: 20 }).catch((e) => app.log.warn({ err: String(e) }, 'report sweep failed'));
  }, SWEEP_MS);
  timer.unref?.();
}

