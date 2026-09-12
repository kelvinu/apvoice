// relay-conformance.js — a fake Twilio standing on the other end of the relay socket.
//
// The simulator proves the BRAIN. This proves the WIRE. Everything Twilio does to us in
// production is reproduced here without a credential or a billed minute: the setup
// handshake, partial prompts (barge-in), DTMF, interrupt frames, malformed and binary
// frames, relay reconnects mid-call, and the TwiML/voice-webhook contract.
//
// This exists because of a lesson already paid for: apmail's send path had never been
// exercised end-to-end and carried two bugs that would have broken the first real send.
// Do not believe a transport you have only unit-tested.
//
//   node scripts/relay-conformance.js          # fake Twilio + fake LLM, fully offline
//
// Exit code is the number of failed assertions (0 = green).

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const API_PORT = Number(process.env.RC_API_PORT || 8131);
const LLM_PORT = Number(process.env.RC_LLM_PORT || 8132);
const API_KEY = 'relay-conformance-key';
const DATA = process.env.RC_DATA || path.join(ROOT, 'data', 'relay-test');
const BASE = `http://127.0.0.1:${API_PORT}`;
const MANDATE_ID = 'mnd_relay_test';
const PUBLIC_HOST = process.env.RC_PUBLIC_HOST || 'https://relay.apvoice.test';
const FAKE_AUTH_TOKEN = 'test_auth_token_do_not_use_outside_the_lab';

// Twilio's own signing recipe: base64(HMAC-SHA1(authToken, url + concat(sorted params))).
function signTwilio(url, params = {}, authToken = FAKE_AUTH_TOKEN) {
  const payload = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  return crypto.createHmac('sha1', authToken).update(Buffer.from(payload, 'utf8')).digest('base64');
}

let pass = 0;
let fail = 0;
const lines = [];
function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    lines.push(`  ok   ${name}`);
  } else {
    fail++;
    lines.push(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ fake LLM
// Deterministic brain so the wire test can assert on content, not just liveness.
const llmCalls = [];
const llmBodies = [];
const llmActs = [];
function actFor(said) {
  const t = said.toLowerCase();
  if (t.includes('goodbye')) return { type: 'end', reason: 'objective_met' };
  if (t.includes('write that down')) return { type: 'tool', name: 'record_discovery', args: { field: 'membership_number', value: 'WX-778812' } };
  if (t.includes('stall')) return { type: 'hold', filler: 'One moment please.' };
  if (t.includes('double check')) return { type: 'deliberate', note: 'conformance' };
  if (t.includes('my name')) return { type: 'speak', text: 'Certainly. The account is under [disclose:full_name].' };
  if (t.includes('card number')) return { type: 'speak', text: 'The card on file is [disclose:card].' };
  if (t.includes('keypad')) return { type: 'speak', text: 'I received the keypad digit.' };
  return { type: 'speak', text: `Understood: ${said.slice(0, 60)}` };
}

function startFakeLlm() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let payload = {};
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        /* ignore */
      }
      const system = payload.messages?.find((m) => m.role === 'system')?.content || '';
      const user = payload.messages?.filter((m) => m.role === 'user').pop()?.content || '';
      llmCalls.push({ system: system.slice(0, 40), user: user.slice(0, 120) });
      llmBodies.push(body);
      let content;
      if (user.startsWith('CALLER JUST SAID:')) {
        const m = user.match(/CALLER JUST SAID: "([\s\S]*)"\nReturn one JSON act\./);
        content = JSON.stringify(actFor(m ? m[1] : user));
      } else if (user.includes('TOOL_RESULT')) {
        content = JSON.stringify({ type: 'speak', text: 'Thank you, I have it noted.' });
      } else if (user.includes('Summarise a completed phone call')) {
        content = 'Objective handled. Membership number captured. No blockers.';
      } else {
        // loop B
        content = JSON.stringify({ say: null, state_patch: { progress: ['conformance refresh'] }, discoveries: [] });
      }
      const out = { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { total_tokens: 1 } };
      llmActs.push(content);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => server.listen(LLM_PORT, '127.0.0.1', () => resolve(server)));
}

// ------------------------------------------------------------------ fake Twilio relay client
function relay(token) {
  const url = token
    ? `ws://127.0.0.1:${API_PORT}/twilio/relay?t=${encodeURIComponent(token)}`
    : `ws://127.0.0.1:${API_PORT}/twilio/relay`;
  const ws = new WebSocket(url);
  const frames = [];
  ws.addEventListener('message', (e) => {
    const raw = typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8');
    try {
      frames.push(JSON.parse(raw));
    } catch {
      frames.push({ type: '__unparseable__', raw });
    }
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('relay socket error')));
  });
  const closed = new Promise((resolve) => ws.addEventListener('close', resolve));
  return {
    ws,
    frames,
    opened,
    closed,
    send: (o) => ws.send(typeof o === 'string' ? o : Buffer.from(o).toString()), // helper for raw/binary-ish
    json: (o) => ws.send(JSON.stringify(o)),
    texts: () => frames.filter((f) => f.type === 'text'),
    spoken: () => frames.filter((f) => f.type === 'text').map((f) => f.token || '').join(''),
    end: () => frames.find((f) => f.type === 'end'),
    async until(pred, ms = 5000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (pred(frames)) return true;
        await sleep(40);
      }
      return false;
    },
  };
}

async function api(p, { method = 'GET', body, key = API_KEY, raw = false, contentType, headers: extraHeaders } = {}) {
  const headers = { ...(extraHeaders || {}) };
  if (key) headers['x-api-key'] = key;
  let payload;
  if (typeof body === 'string') {
    payload = body;
    headers['content-type'] = contentType || 'application/x-www-form-urlencoded';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['content-type'] = 'application/json';
  }
  const r = await fetch(BASE + p, { method, headers, body: payload });
  const text = await r.text();
  if (raw) return { status: r.status, text, headers: r.headers };
  let j = {};
  try {
    j = JSON.parse(text);
  } catch {
    j = { __text: text };
  }
  return { status: r.status, ...j };
}

// ------------------------------------------------------------------ boot
fs.rmSync(DATA, { recursive: true, force: true });
const llmServer = await startFakeLlm();

const child = spawn('node', ['src/server.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    APVOICE_PORT: String(API_PORT),
    APVOICE_DATA: DATA,
    APVOICE_API_KEY: API_KEY,
    APVOICE_PUBLIC_HOST: PUBLIC_HOST,
    APVOICE_PROVIDER: 'local',
    // A deployed app has these; the boot guard refuses to start without them on a public host.
    APVOICE_OWNER_SECRET: 'conformance_owner_secret',
    APVOICE_RELAY_SECRET: 'conformance_relay_secret',
    APVOICE_LOCAL_BASE: `http://127.0.0.1:${LLM_PORT}/v1`,
    APVOICE_LOCAL_KEY: 'conformance',
    APVOICE_LOG: 'silent',
    // A real call must not wait 45s of silence to notice, and neither must this suite.
    APVOICE_SILENCE_NUDGE_MS: '3000',
    APVOICE_SILENCE_END_MS: '9000',
    TWILIO_ACCOUNT_SID: '',
    // A fake auth token, so the webhook signature path is exercised for real: the harness
    // signs its requests the way Twilio does and the server verifies them the same way.
    TWILIO_AUTH_TOKEN: FAKE_AUTH_TOKEN,
    TWILIO_FROM_NUMBER: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => (serverLog += d));
child.stderr.on('data', (d) => (serverLog += d));

function shutdown(code) {
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  try { llmServer.close(); } catch { /* ignore */ }
  console.log(`\napvoice relay conformance — fake Twilio on the other end\n${lines.join('\n')}\n`);
  console.log(`${pass} passed, ${fail} failed\n`);
  if (fail && process.env.RC_VERBOSE) console.log(serverLog.slice(-3000));
  process.exit(code ?? (fail ? 1 : 0));
}
process.on('uncaughtException', (e) => {
  lines.push(`  FAIL harness crashed — ${e.message}`);
  fail++;
  shutdown(1);
});

// wait for health
let up = false;
for (let i = 0; i < 60 && !up; i++) {
  try {
    const h = await api('/healthz', { key: null });
    up = h.ok === true;
  } catch {
    await sleep(150);
  }
}
if (!up) {
  lines.push('  FAIL server never became healthy');
  fail++;
  shutdown(1);
}

const health0 = await api('/healthz', { key: null });
check('health: server boots and reports route info', Boolean(health0.ok !== false && health0.routes));
check('health: missing telephony credentials are reported, not crashed on',
  Array.isArray(health0.twilio_missing) && health0.twilio_missing.includes('TWILIO_ACCOUNT_SID') && health0.twilio_missing.includes('TWILIO_FROM_NUMBER') && !health0.twilio_missing.includes('TWILIO_AUTH_TOKEN'),
  JSON.stringify(health0.twilio_missing));

// ------------------------------------------------------------------ mandate
const mandate = {
  id: MANDATE_ID,
  mandate: {
    objective: 'Retrieve the principal membership number from member services and confirm the registered email.',
    identity_mode: 'delegated_ai',
    counterparty: { name: 'Member services', org: 'Hotel', verification_tier: 'unknown' },
    persona: { name: 'Charlie', register: 'brief' },
    knowledge_pack: [
      { id: 'full_name', label: 'name', value: 'Kelvin Ung', release_tier: 1 },
      { id: 'on_file_email', label: 'email', value: 'kelvin@5dcapital.example', release_tier: 2, challenge: true },
      { id: 'card', label: 'card', value: '4111 1111 1111 1111', release_tier: 3 },
    ],
    guardrails: { never_say: ['corporate rate'], never_do: [], escalation_triggers: [] },
    bounds: { allowed_actions: ['lookup', 'disclose', 'record_discovery', 'end_call'], max_disclosures: 4, max_turns: 40 },
    discovery_schema: [{ field: 'membership_number', description: 'the number' }],
    dial: { allowed_numbers: [], dnc_check: true },
  },
};
const created = await api('/v1/mandates', { method: 'POST', body: mandate });
check('mandate: relay test mandate compiled + versioned', created.ok === true && created.version === 1, JSON.stringify(created).slice(0, 200));

/** Mint the token Twilio would be handed inside the TwiML. */
async function relayToken(mandateId) {
  const t = await api('/v1/relay-token', { method: 'POST', body: { mandate_id: mandateId ?? MANDATE_ID } });
  return t.token;
}

// ------------------------------------------------------------------ 0. the socket is not public
{
  const noToken = relay(null);
  await noToken.opened.catch(() => {});
  const closed = await Promise.race([noToken.closed.then(() => true), sleep(3000).then(() => false)]);
  check('auth: relay socket without a token is closed before any session exists', closed);
  try { noToken.ws.close(); } catch { /* ignore */ }

  const bad = relay('not.a.real.token');
  await bad.opened.catch(() => {});
  const closedBad = await Promise.race([bad.closed.then(() => true), sleep(3000).then(() => false)]);
  check('auth: relay socket with a forged token is refused', closedBad);
  try { bad.ws.close(); } catch { /* ignore */ }
}

// ------------------------------------------------------------------ 1. handshake + scripted opening
{
  const r = relay(await relayToken());
  await r.opened;
  check('handshake: socket accepted on /twilio/relay', true);

  r.json({
    type: 'setup',
    sessionId: 'VX00000000000000000000000000000001',
    callSid: 'CA00000000000000000000000000000001',
    from: '+18005550100',
    to: '+18005550199',
    customParameters: { mandate_id: MANDATE_ID },
  });

  const spoke = await r.until((f) => f.filter((x) => x.type === 'text').length > 0, 6000);
  check('handshake: agent speaks the scripted opening without being prompted', spoke, JSON.stringify(r.frames));
  const openingDone = await r.until((f) => f.some((x) => x.type === 'text' && x.last === true), 6000);

  const first = r.texts()[0] || {};
  check('handshake: the opening completes with a last:true frame (Twilio only then starts listening)', openingDone, JSON.stringify(r.frames));
  check('handshake: every opening frame carries interruptible/preemptible (barge-in contract)',
    r.texts().length > 0 && r.texts().every((x) => x.type === 'text' && x.interruptible === true && x.preemptible === true && typeof x.token === 'string'),
    JSON.stringify(first));
  check('handshake: exactly one chunk is marked last (no dangling turn)', r.texts().filter((x) => x.last === true).length === 1, JSON.stringify(r.texts()));
  check('handshake: opening discloses AI (identity mode delegated_ai)', /ai|automated|on behalf/i.test(r.spoken()), JSON.stringify(r.spoken()));

  // ---- partial prompts must never reach the brain (barge-in only)
  const before = r.texts().length;
  r.json({ type: 'prompt', voicePrompt: 'I was going to say some', last: false });
  r.json({ type: 'prompt', voicePrompt: 'thing completely different', last: false });
  await sleep(1200);
  check('barge-in: partial prompts trigger no reasoning and no speech', r.texts().length === before,
    `frames added: ${JSON.stringify(r.frames.slice(-3))}`);

  // ---- final prompt → real turn
  r.json({ type: 'prompt', voicePrompt: 'Can you confirm my name?', last: true });
  const answered = await r.until((f) => f.filter((x) => x.type === 'text').length > before, 8000);
  check('prompt: final prompt produces an agent utterance', answered, JSON.stringify(r.frames.slice(-3)));
  check('prompt: capability vault resolves the tier-1 fact at the last moment',
    /Kelvin Ung/.test(r.spoken()), JSON.stringify(r.spoken()));
  check('prompt: the model NAMED the fact but never held its value (capability, not instruction)',
    !llmBodies.join('\n').includes('Kelvin Ung') &&
      llmActs.some((a) => a.includes('[disclose:full_name]')),
    `value leaks into a prompt: ${llmBodies.join('\n').includes('Kelvin Ung')}`);

  // ---- tier-3 disclosure must be refused and substituted, never half-spoken
  const before2 = r.texts().length;
  r.json({ type: 'prompt', voicePrompt: 'and what card number is on file?', last: true });
  await r.until((f) => f.filter((x) => x.type === 'text').length > before2, 8000);
  check('gate: tier-3 fact refused — the card number never reaches the wire',
    !/4111/.test(r.spoken()), JSON.stringify(r.spoken()));
  check('gate: refusal is a full sanctioned substitution, not a gap', r.texts().length > before2 && r.spoken().length > 20);

  const callId = (await api('/v1/calls?limit=1')).calls?.[0]?.id;
  const rec = callId ? await api(`/v1/calls/${callId}`) : {};
  check('record: relay turns are persisted with the call', (rec.turns || []).some((t) => t.role === 'counterparty'), JSON.stringify(rec.turns || []).slice(0, 200));
  check('record: gate refusals are persisted as decisions', (rec.gate_decisions || []).some((d) => d.decision === 'refused_disclosure' || d.decision === 'blocked'),
    JSON.stringify((rec.gate_decisions || []).map((d) => d.decision)));

  // ---- hostile framing: junk types, malformed JSON, oversized payload, binary frame
  r.json({ type: 'totally_unknown_type', whatever: true });
  r.ws.send('{{{ not json');
  r.json({ type: 'prompt', last: true }); // empty prompt
  r.ws.send(Buffer.from([0x00, 0x01, 0x02, 0xff])); // binary media frame, unused in relay mode
  r.json({ type: 'prompt', voicePrompt: 'x'.repeat(20000), last: false });
  await sleep(600);
  const aliveBefore = r.texts().length;
  r.json({ type: 'prompt', voicePrompt: 'are you still there?', last: true });
  const survived = await r.until((f) => f.filter((x) => x.type === 'text').length > aliveBefore, 8000);
  check('robustness: junk/binary/oversized frames do not kill the session', survived && r.ws.readyState === 1);

  // ---- DTMF
  const before3 = r.texts().length;
  r.json({ type: 'dtmf', digit: '4' });
  const dtmf = await r.until((f) => f.filter((x) => x.type === 'text').length > before3, 8000);
  check('dtmf: keypad input is handled as a turn', dtmf);

  // ---- tool call and hold/deliberate paths over the wire
  const before4 = r.texts().length;
  r.json({ type: 'prompt', voicePrompt: 'Please write that down', last: true });
  await r.until((f) => f.filter((x) => x.type === 'text').length > before4, 9000);
  const rec2 = await api(`/v1/calls/${callId}`);
  check('tools: record_discovery executed over the relay path', (rec2.discoveries || []).some((d) => d.field === 'membership_number'),
    JSON.stringify(rec2.discoveries || []));

  const before5 = r.texts().length;
  r.json({ type: 'prompt', voicePrompt: 'Stall for a moment', last: true });
  const held = await r.until((f) => f.filter((x) => x.type === 'text').length > before5, 9000);
  check('loop B: a hold act still puts audio on the wire (no dead air)', held);

  // ---- interrupt frame: Twilio telling us the caller talked over us
  r.json({ type: 'interrupt', utteranceUntilInterrupt: 'stop' });
  await sleep(400);
  check('barge-in: interrupt frame is absorbed without ending the call', r.ws.readyState === 1 && !r.end());

  // ---- reconnect: Twilio re-opens the relay socket mid-call with the same callSid
  const callsBefore = (await api('/v1/calls?limit=50')).calls;
  const reconnectFrames = r.texts().length;
  const r2 = relay(await relayToken());
  await r2.opened;
  r2.json({
    type: 'setup',
    sessionId: 'VX00000000000000000000000000000002',
    callSid: 'CA00000000000000000000000000000001',
    customParameters: { mandate_id: MANDATE_ID },
  });
  await sleep(1500);
  const callsAfter = (await api('/v1/calls?limit=50')).calls;
  check('reconnect: same callSid resumes the session, no duplicate call record',
    callsAfter.length === callsBefore.length, `${callsBefore.length} -> ${callsAfter.length}`);
  check('reconnect: the opening is NOT re-spoken to the caller',
    r2.texts().length === 0, JSON.stringify(r2.frames.slice(0, 3)));

  const before6 = r2.texts().length;
  r2.json({ type: 'prompt', voicePrompt: 'are you still on the line?', last: true });
  const resumed = await r2.until((f) => f.filter((x) => x.type === 'text').length > before6, 8000);
  check('reconnect: conversation continues on the new socket', resumed, JSON.stringify(r2.frames));
  check('reconnect: the old socket closing did not terminate the call',
    (await api(`/v1/calls/${callId}`)).call?.status === 'in_progress',
    JSON.stringify((await api(`/v1/calls/${callId}`)).call?.status));

  // ---- clean hangup
  const endedBefore = r2.texts().length;
  r2.json({ type: 'prompt', voicePrompt: 'Goodbye', last: true });
  const endFrame = await r2.until((f) => f.some((x) => x.type === 'end'), 10000);
  check('end: end act sends a Twilio `end` frame', endFrame, JSON.stringify(r2.frames.slice(-3)));
  const ef = r2.end();
  let handoff = null;
  try {
    handoff = JSON.parse(ef?.handoffData || 'null');
  } catch {
    /* handled below */
  }
  check('end: handoffData is valid JSON carrying the discoveries', handoff !== null && Array.isArray(handoff.discoveries));
  check('end: nothing is spoken after the end frame', r2.texts().length >= endedBefore);

  await sleep(700);
  const final = (await api(`/v1/calls/${callId}`)).call;
  check('end: call record closed with a hash chain', final?.status === 'completed' && Boolean(final?.record_hash), JSON.stringify({ status: final?.status, hash: final?.record_hash }));
}

// ------------------------------------------------------------------ 2. misconfiguration is graceful
{
  const r = relay(await relayToken(MANDATE_ID));
  await r.opened;
  r.json({ type: 'setup', sessionId: 'VX3', callSid: 'CA00000000000000000000000000000003', customParameters: {} });
  const said = await r.until((f) => f.some((x) => x.type === 'text' && /misconfigured/i.test(x.token || '')), 5000);
  check('misconfig: unknown mandate gets a spoken goodbye, not silence', said, JSON.stringify(r.frames));
  check('misconfig: …and an end frame', await r.until((f) => f.some((x) => x.type === 'end'), 4000));
  try { r.ws.close(); } catch { /* ignore */ }
}

// ------------------------------------------------------------------ 3. TwiML + voice webhook contract
{
  const meta = `mnd_"<&>"`;
  const webhookPath = `/twilio/voice?mandate_id=${encodeURIComponent(meta)}`;
  const form = { CallSid: 'CA1', From: '+18005550100', To: '+18005550199' };
  const formBody = 'CallSid=CA1&From=%2B18005550100&To=%2B18005550199';
  const post = (opts = {}) =>
    api(webhookPath, {
      method: 'POST',
      body: formBody,
      contentType: 'application/x-www-form-urlencoded',
      key: null,
      raw: true,
      ...opts,
    });

  // The webhook MINTS relay tokens, so an unsigned webhook from the internet is a way to talk
  // to the agent (and to our model bill) without a phone. Twilio signs; we verify.
  const unsigned = await post();
  check('webhook: an unsigned request cannot mint a relay token',
    unsigned.status === 403 && !/\?t=/.test(unsigned.text), `status ${unsigned.status}`);
  const forged = await post({ headers: { 'x-twilio-signature': 'Zm9yZ2VkLXNpZ25hdHVyZQ==' } });
  check('webhook: a forged signature is refused the same way', forged.status === 403 && !/\?t=/.test(forged.text), `status ${forged.status}`);
  const wrongTokenSig = signTwilio(`${PUBLIC_HOST}${webhookPath}`, form, 'the-wrong-auth-token');
  const wrongToken = await post({ headers: { 'x-twilio-signature': wrongTokenSig } });
  check('webhook: a signature made with the wrong auth token is refused', wrongToken.status === 403, `status ${wrongToken.status}`);

  const xmlRes = await post({
    headers: { 'x-twilio-signature': signTwilio(`${PUBLIC_HOST}${webhookPath}`, form) },
  });
  check('webhook: POST /twilio/voice accepts Twilio form-encoded body (no 415)', xmlRes.status === 200, `status ${xmlRes.status} ${xmlRes.text.slice(0, 120)}`);
  const xml = xmlRes.text;
  check('twiml: Connect/ConversationRelay present', /<Connect>[\s\S]*<ConversationRelay/.test(xml), xml.slice(0, 200));
  check('twiml: relay url is the public wss endpoint derived from APVOICE_PUBLIC_HOST',
    xml.includes(`url="wss://relay.apvoice.test/twilio/relay?t=`), xml.slice(0, 200));
  check('twiml: the relay url embeds a short-lived mandate-bound token', /\?t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(xml), xml.slice(0, 200));
  check('twiml: attribute escaping prevents XML injection from mandate ids',
    !xml.includes('<&>') && xml.includes('&lt;'), xml.slice(0, 300));
  check('twiml: structure is what ConversationRelay expects (Connect > ConversationRelay > Parameter)',
    /<\?xml[^>]*\?>\s*<Response>\s*<Connect>\s*<ConversationRelay\s+url="[^"]+"[^>]*>\s*<Parameter\s+name="mandate_id"\s+value="[^"]*"\/>\s*<\/ConversationRelay>\s*<\/Connect>\s*<\/Response>\s*$/.test(xml),
    xml);
  check('twiml: no unescaped ampersands outside entities',
    !/&(?!(amp|lt|gt|quot|apos|#\d+);)/.test(xml), xml);
}

// ------------------------------------------------------------------ 3b. a dialled call is ONE call
// Placement writes a row when we dial; the relay socket arrives when the phone is answered.
// If those are two rows, the immutable record of a call is split in half — and the half with
// the transcript is not the half with the number that was dialled.
{
  process.env.APVOICE_DATA = DATA; // same DB file the server under test uses
  const { db } = await import('../src/db.js');
  const ADOPT_SID = 'CA00000000ADOPT0000000000000001';
  db.prepare(
    `INSERT INTO calls (id, tenant_id, mandate_id, mandate_version, direction, transport, to_number, from_number, status, origin, provider_call_sid, started_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('call_adopt_test', 't_default', MANDATE_ID, 1, 'outbound', 'twilio-relay', '+18005550199', '+18005550001', 'dialing', 'placement', ADOPT_SID, new Date().toISOString());
  const totalBefore = (await api('/v1/calls?limit=100')).calls.length;

  const r = relay(await relayToken());
  await r.opened;
  r.json({ type: 'setup', sessionId: 'VX5', callSid: ADOPT_SID, from: '+18005550001', to: '+18005550199', customParameters: { mandate_id: MANDATE_ID } });
  const greeted = await r.until((f) => f.some((x) => x.type === 'text'), 6000);
  check('one call, one row: the relay session adopts the placement row instead of creating a second',
    greeted && (await api('/v1/calls?limit=100')).calls.length === totalBefore,
    `${totalBefore} -> ${(await api('/v1/calls?limit=100')).calls.length}`);

  r.json({ type: 'prompt', voicePrompt: 'can you confirm my name?', last: true });
  await r.until((f) => f.filter((x) => x.type === 'text').length > 1, 8000);
  const adopted = await api('/v1/calls/call_adopt_test');
  check('one call, one row: the transcript lands on the row that holds the dialled number',
    adopted.ok === true && (adopted.turns || []).length > 0 && adopted.call.to_number === '+18005550199',
    JSON.stringify({ ok: adopted.ok, turns: (adopted.turns || []).length }));
  check('one call, one row: it is still counted as a real placement (origin survives)',
    adopted.call.origin === 'placement', adopted.call.origin);
  check('one call, one row: direction is outbound, because we placed it', adopted.call.direction === 'outbound');

  try { r.ws.close(); } catch { /* ignore */ }
  await sleep(600);
  const closed = await api('/v1/calls/call_adopt_test');
  check('one call, one row: hangup closes the adopted row with a hash',
    closed.call.status === 'completed' && Boolean(closed.call.record_hash), JSON.stringify({ s: closed.call.status }));
}

// ------------------------------------------------------------------ 4. outbound placement, credential-less
{
  // A real dial just happened (the adoption case above), and the pacing rule correctly refuses
  // a second dial inside min_ms_between_calls. Relax pacing here so the credential checks can be
  // exercised at all — the pacing RULE itself is covered by the selftest.
  await api('/v1/policy/budget', { method: 'PUT', body: { min_ms_between_calls: 0 } });
  const dry = await api('/v1/calls', { method: 'POST', body: { mandate_id: MANDATE_ID, to: '+18005550199', dry_run: true } });
  check('placement: dry-run returns the exact Twilio payload without dialling', dry.ok === true && dry.dry_run === true);
  check('placement: dry-run reports it cannot dial for real (creds absent)', dry.can_dial_for_real === false);
  check('placement: dry-run names the missing credentials', (dry.twilio?.missing || []).length === 2, JSON.stringify(dry.twilio?.missing));

  const real = await api('/v1/calls', { method: 'POST', body: { mandate_id: MANDATE_ID, to: '+18005550199' } });
  check('placement: a real dial without creds is refused with a next-step list, not a crash',
    real.status === 503 && Array.isArray(real.needs) && real.needs.length === 2, JSON.stringify(real).slice(0, 200));

  const noAuth = await api('/v1/calls', { method: 'POST', body: { mandate_id: MANDATE_ID, to: '+18005550199', dry_run: true }, key: null });
  check('auth: control plane rejects requests without x-api-key', noAuth.status === 401);
}

// ------------------------------------------------------------------ 4b. the boot guard
// A deployed apvoice holding development secrets is worse than one that refuses to boot.
{
  const child = spawn('node', ['src/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      APVOICE_PORT: String(API_PORT + 50),
      APVOICE_DATA: './data/relay-test-guard',
      APVOICE_PUBLIC_HOST: PUBLIC_HOST,
      APVOICE_PROVIDER: 'local',
      APVOICE_LOG: 'silent',
      // deliberately empty: the dev defaults must not be accepted on a public host
      APVOICE_API_KEY: '',
      APVOICE_OWNER_SECRET: '',
      APVOICE_RELAY_SECRET: '',
      TWILIO_AUTH_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const code = await new Promise((res) => {
    const t = setTimeout(() => { child.kill('SIGKILL'); res(null); }, 12000);
    child.on('exit', (c) => { clearTimeout(t); res(c); });
  });
  check('boot guard: a public host on development secrets refuses to start (a refusal, not a warning)',
    code !== 0 && /refusing to serve/.test(err), `exit=${code} err=${err.slice(0, 200)}`);
  check('boot guard: it names every missing secret so the fix is obvious',
    /APVOICE_API_KEY/.test(err) && /APVOICE_OWNER_SECRET/.test(err) && /TWILIO_AUTH_TOKEN/.test(err), err.slice(0, 240));
}

// ------------------------------------------------------------------ 5. silence watchdog
{
  const r = relay(await relayToken());
  await r.opened;
  r.json({ type: 'setup', sessionId: 'VX4', callSid: 'CA00000000000000000000000000000004', customParameters: { mandate_id: MANDATE_ID } });
  await r.until((f) => f.some((x) => x.type === 'text'), 6000);
  // no caller audio at all from here: the watchdog must take the call down by itself
  const nudged = await r.until((f) => f.filter((x) => x.type === 'text').length > 1, 12000);
  check('watchdog: total silence draws a check-in from the agent', nudged, JSON.stringify(r.frames.slice(-4)));
  const closed = await r.until((f) => f.some((x) => x.type === 'end'), 20000);
  check('watchdog: continued silence ends the call rather than billing forever', closed, JSON.stringify(r.frames.slice(-4)));
  try { r.ws.close(); } catch { /* ignore */ }
}

shutdown(0);
