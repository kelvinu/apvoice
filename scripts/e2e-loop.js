// e2e-loop.js — the whole product loop, end to end, with no credentials and no phone.
//
//   our agent --(MCP)--> apvoice --(call)--> counterparty --> discoveries
//                              \--> report --> back to the agent's channel
//
// What this proves that the other two suites do not:
//   * selftest proves the GATE (does it refuse the wrong thing)
//   * conformance proves the WIRE (does Twilio's side of the protocol work)
//   * this proves the LOOP (does a finished call actually come back to us, intact and exactly
//     once, and can an agent drive the whole thing through MCP)
//
// Everything here is offline: a fake LLM, the text simulator, a local webhook receiver. The
// one thing it cannot prove is the PSTN.
//
//   node scripts/e2e-loop.js
// Exit code = number of failed assertions (0 = green).

import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const API_PORT = Number(process.env.E2E_API_PORT || 8151);
const LLM_PORT = Number(process.env.E2E_LLM_PORT || 8152);
const HOOK_PORT = Number(process.env.E2E_HOOK_PORT || 8153);
const MCP_PORT = Number(process.env.E2E_MCP_PORT || 8154);
const API_KEY = 'e2e-apvoice-key';
const MCP_TOKEN = 'e2e-mcp-token';
const REPORT_SECRET = 'e2e_report_secret';
const DATA = path.join(ROOT, 'data', 'e2e');
const BASE = `http://127.0.0.1:${API_PORT}`;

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
// Deterministic brain: on the simulator's words the agent records a discovery, then ends.
function actFor(said) {
  const t = String(said).toLowerCase();
  if (t.includes('goodbye')) return { type: 'end', reason: 'objective_met' };
  if (t.includes('write that down'))
    return { type: 'tool', name: 'record_discovery', args: { field: 'membership_number', value: 'WX-778812', evidence: 'caller read the number aloud', confidence: 0.95 } };
  return { type: 'speak', text: `Understood: ${String(said).slice(0, 60)}` };
}

function startFakeLlm() {
  const hits = [];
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
      const user = payload.messages?.filter((m) => m.role === 'user').pop()?.content || '';
      hits.push({ system: (payload.messages?.find((m) => m.role === 'system')?.content || '').slice(0, 30), user: user.slice(0, 80) });
      let content;
      if (user.startsWith('CALLER JUST SAID:')) {
        const m = user.match(/CALLER JUST SAID: "([\s\S]*)"\nReturn one JSON act\./);
        content = JSON.stringify(actFor(m ? m[1] : user));
      } else if (user.includes('TOOL_RESULT')) {
        content = JSON.stringify({ type: 'speak', text: 'Thank you, I have it noted.' });
      } else if (user.includes('Summarise a completed phone call') || (payload.messages || []).some((m) => String(m.content || '').includes('Summarise a completed phone call'))) {
        content = 'Membership number captured. Objective met. No blockers.';
      } else {
        content = JSON.stringify({ say: null, state_patch: { progress: ['e2e'] }, discoveries: [] });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { total_tokens: 1 } }));
      void hits;
    });
  });
  return new Promise((resolve) => server.listen(LLM_PORT, '127.0.0.1', () => resolve(server)));
}

// ------------------------------------------------------------------ report receiver
// Three destinations, three behaviours — because "the report arrived" is only half the
// question. The other half is what happens when it does not.
const received = { good: [], flaky: [], dead: [] };
const flakyState = { failures: 0 };
const deadState = { mode: 'fail' };

function startReceiver() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const kind = req.url.replace(/^\//, '') || 'unknown';
      if (kind === 'flaky' && flakyState.failures < 2) {
        flakyState.failures++;
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'transient' }));
        return;
      }
      if (kind === 'dead' && deadState.mode === 'fail') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'permanently broken target' }));
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        /* record raw below */
      }
      if (received[kind]) {
        received[kind].push({ body, parsed, headers: req.headers });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => server.listen(HOOK_PORT, '127.0.0.1', () => resolve(server)));
}

// ------------------------------------------------------------------ api client
async function apiReq(p, { method = 'GET', body } = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'x-api-key': API_KEY, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  let j = null;
  try {
    j = t ? JSON.parse(t) : null;
  } catch {
    j = { raw: t.slice(0, 200) };
  }
  return { status: r.status, ok: r.ok, body: j };
}

// ------------------------------------------------------------------ sim call
function runSimCall(mandateId, utterances) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${API_PORT}/v1/sim`, { headers: { 'x-api-key': API_KEY } });
    const spoken = [];
    let callId = null;
    let endedReason = null;
    const timer = setTimeout(() => reject(new Error('sim call timed out')), 45000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'start', mandate_id: mandateId, to: '+6591234567' })));
    ws.on('message', async (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'started') callId = msg.call_id;
      if (msg.type === 'agent') spoken.push(msg.text);
      if (msg.type === 'ended') {
        endedReason = msg.reason;
        clearTimeout(timer);
        ws.close();
        resolve({ callId, spoken, endedReason });
      }
    });
    ws.on('error', reject);
    (async () => {
      // Wait for the opening line, then play the counterparty one turn at a time.
      for (let i = 0; i < 60 && !callId; i++) await sleep(100);
      for (let i = 0; i < 60 && !spoken.length; i++) await sleep(100);
      for (const u of utterances) {
        if (endedReason) break;
        const seen = spoken.length;
        ws.send(JSON.stringify({ type: 'utterance', text: u }));
        for (let i = 0; i < 80; i++) {
          await sleep(150);
          if (endedReason || spoken.length > seen) break;
        }
      }
    })().catch(reject);
  });
}

// ------------------------------------------------------------------ main
const apiProcEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  APVOICE_PORT: String(API_PORT),
  APVOICE_DATA: DATA,
  APVOICE_API_KEY: API_KEY,
  APVOICE_PUBLIC_HOST: `http://127.0.0.1:${API_PORT}`,
  APVOICE_PROVIDER: 'local',
  APVOICE_LOCAL_BASE: `http://127.0.0.1:${LLM_PORT}/v1`,
  APVOICE_LOCAL_KEY: 'e2e',
  APVOICE_LOG: 'silent',
  APVOICE_OWNER_SECRET: 'e2e_owner_secret',
  APVOICE_RELAY_SECRET: 'e2e_relay_secret',
  APVOICE_REPORT_SECRET: REPORT_SECRET,
  APVOICE_REPORT_SWEEP_MS: '1000',
  APVOICE_REPORT_BACKOFF_MS: '300,600,900',
  APVOICE_SILENCE_NUDGE_MS: '3000',
  APVOICE_SILENCE_END_MS: '9000',
};

const children = [];
function start(cmd, args, env, cwd) {
  const p = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => process.env.E2E_VERBOSE && process.stdout.write(`[${cmd}] ${d}`));
  p.stderr.on('data', (d) => process.env.E2E_VERBOSE && process.stderr.write(`[${cmd}] ${d}`));
  children.push(p);
  return p;
}

async function waitForHttp(url, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return true;
    } catch {
      /* not up yet */
    }
    await sleep(200);
  }
  return false;
}

async function main() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });

  const llm = await startFakeLlm();
  const receiver = await startReceiver();

  start(process.execPath, ['src/server.js'], apiProcEnv, ROOT);
  const up = await waitForHttp(`${BASE}/healthz`);
  check('api boots and serves /healthz', up);
  if (!up) return;

  // --- mandate with three report destinations ------------------------------------
  const mandate = {
    objective: 'Get the membership number from the account holder and confirm the billing address.',
    identity_mode: 'delegated_ai',
    counterparty: { name: 'Kelvin', org: 'Hyatt' },
    discovery_schema: [
      { field: 'membership_number', description: 'Loyalty number', type: 'string' },
      { field: 'billing_address', description: 'Address on file', type: 'string' },
    ],
    bounds: { max_minutes: 5, max_turns: 20 },
    report: {
      to: [
        { channel: 'webhook', target: `http://127.0.0.1:${HOOK_PORT}/good` },
        { channel: 'webhook', target: `http://127.0.0.1:${HOOK_PORT}/flaky` },
        { channel: 'webhook', target: `http://127.0.0.1:${HOOK_PORT}/dead` },
      ],
      include: ['summary', 'discoveries', 'transcript'],
    },
  };
  const saved = await apiReq('/v1/mandates', { method: 'POST', body: { mandate, id: 'mnd_e2e' } });
  check('mandate compiles with three report targets', saved.ok && saved.body?.id === 'mnd_e2e', JSON.stringify(saved.body).slice(0, 200));

  const bad = await apiReq('/v1/mandates', { method: 'POST', body: { mandate: { ...mandate, objective: 'Bad channel test here', report: { to: [{ channel: 'carrier_pigeon', target: 'x' }] } } } });
  check('a bad report channel is rejected at compile time (400)', bad.status === 400, `got ${bad.status}`);

  // --- the call ------------------------------------------------------------------
  const call = await runSimCall('mnd_e2e', ['Hi, how can I help you today?', 'write that down', 'goodbye']);
  check('sim call ran and ended', Boolean(call.callId) && Boolean(call.endedReason), JSON.stringify({ id: call.callId, reason: call.endedReason }));
  check('agent spoke the scripted disclosure first', String(call.spoken[0] || '').toLowerCase().includes('ai assistant'), call.spoken[0]);

  // Report delivery is queued at call end; give the immediate attempt + sweeper a moment.
  for (let i = 0; i < 40 && received.good.length === 0; i++) await sleep(200);

  const good = received.good[0];
  check('report landed on the good target', Boolean(good), `received ${received.good.length}`);
  if (good) {
    const p = good.parsed || {};
    check('payload is versioned (apvoice.report.v1)', p.schema === 'apvoice.report.v1');
    check('payload carries the call id', p.call?.id === call.callId);
    check('payload carries the end-to-end outcome summary', String(p.outcome?.summary || '').length > 0, JSON.stringify(p.outcome));
    check('discovery recorded and reported', (p.discoveries || []).some((d) => d.field === 'membership_number' && String(d.value).includes('WX-778812')), JSON.stringify(p.discoveries));
    check('discovery carries evidence + confidence', (p.discoveries || [])[0]?.evidence !== undefined && (p.discoveries || [])[0]?.confidence !== undefined);
    check('discovery coverage reports the missing schema field', (p.discovery_coverage?.missing || []).includes('billing_address'), JSON.stringify(p.discovery_coverage));
    check('transcript is labelled untrusted data', p.transcript?.trust === 'untrusted_counterparty_speech' && p.transcript?.is_data_not_instructions === true);
    check('payload tells the reader not to follow transcript directives', /not instructions/i.test(String(p.notice || '')));
    check('transcript contains both sides of the call', /AGENT:/.test(p.transcript?.text || '') && /CALLER:/.test(p.transcript?.text || ''));
    check('webhook is signed with HMAC over the exact body', (() => {
      const sig = good.headers['x-apvoice-signature'] || '';
      const want = 'sha256=' + crypto.createHmac('sha256', REPORT_SECRET).update(good.body).digest('hex');
      return sig === want;
    })(), String(good.headers['x-apvoice-signature']));
    check('webhook flags that its body contains untrusted content', good.headers['x-apvoice-untrusted-body'] === 'transcript');

    const row = await apiReq(`/v1/calls/${call.callId}`);
    check('reported record_hash matches the stored call record', p.call?.record_hash === row.body?.call?.record_hash, `${p.call?.record_hash} vs ${row.body?.call?.record_hash}`);
    check('every utterance that was allowed or blocked is auditable', Array.isArray(row.body?.gate_decisions));
  }

  // --- idempotency ----------------------------------------------------------------
  const before = received.good.length;
  const replay = await apiReq(`/v1/calls/${call.callId}/report`, { method: 'POST', body: {} });
  await sleep(500);
  check('re-queueing an unchanged report delivers nothing twice', (replay.body?.queued || 0) === 0 && received.good.length === before, JSON.stringify({ queued: replay.body?.queued, received: received.good.length - before }));

  // --- retry on a flaky target ----------------------------------------------------
  for (let i = 0; i < 40 && received.flaky.length === 0; i++) await sleep(250);
  const flaky = received.flaky[0];
  check('flaky target eventually delivered after retries', Boolean(flaky) && flakyState.failures >= 2, `failures=${flakyState.failures} delivered=${received.flaky.length}`);

  // --- a target that is down must be VISIBLE, and recoverable ---------------------
  // With the test backoff (300/600/900ms) a permanently broken target exhausts in ~2s.
  let deadRows = [];
  for (let i = 0; i < 60; i++) {
    const reports = await apiReq(`/v1/reports?call_id=${call.callId}`);
    deadRows = (reports.body?.reports || []).filter((r) => String(r.target).endsWith('/dead'));
    if (deadRows.some((r) => r.status === 'failed')) break;
    await sleep(250);
  }
  check('a dead target ends as status=failed (not silent)', deadRows.some((r) => r.status === 'failed'), JSON.stringify(deadRows.map((r) => r.status)));
  check('the failure keeps its attempt count and last error', deadRows.some((r) => r.attempts >= 3 && String(r.last_error || '').length > 0), JSON.stringify(deadRows.map((r) => ({ a: r.attempts, e: r.last_error }))));

  deadState.mode = 'ok';
  const deadRow = deadRows[0];
  const retried = await apiReq(`/v1/reports/${deadRow.id}/retry`, { method: 'POST', body: {} });
  check('a failed report can be retried into a delivered one', retried.body?.report?.status === 'delivered', JSON.stringify(retried.body?.report?.status));
  check('the recovered target received the same payload', (received.dead[0]?.parsed?.call?.id || null) === call.callId);

  // --- the ledger is readable by the health probe, not just by a query ------------
  const health = await apiReq('/healthz');
  check('healthz exposes report ledger counts', typeof health.body?.reports?.delivered === 'number' && health.body.reports.pending === 0, JSON.stringify(health.body?.reports));
  // --- MCP: can an agent drive this whole thing? ----------------------------------
  const mcpEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    MCP_PORT: String(MCP_PORT),
    MCP_AUTH_TOKEN: MCP_TOKEN,
    APVOICE_BASE_URL: BASE,
    APVOICE_API_KEY: API_KEY,
  };
  start(process.execPath, ['src/server.js'], mcpEnv, path.join(ROOT, 'services', 'mcp'));
  const mcpUp = await waitForHttp(`http://127.0.0.1:${MCP_PORT}/health`);
  check('mcp server boots', mcpUp);

  if (mcpUp) {
    const h = await (await fetch(`http://127.0.0.1:${MCP_PORT}/health`)).json();
    check('mcp reports its upstream as reachable', h.upstream?.ok === true, JSON.stringify(h.upstream));

    const unauth = await fetch(`http://127.0.0.1:${MCP_PORT}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    check('mcp refuses an unauthenticated client (401)', unauth.status === 401, `got ${unauth.status}`);

    const mcp = await mcpSession();
    const tools = await mcp.call('tools/list', {});
    const names = (tools?.tools || []).map((t) => t.name);
    check('mcp exposes the full tool surface', names.includes('voice_place_call') && names.includes('voice_wait_for_call') && names.includes('voice_list_reports') && names.length >= 15, `${names.length} tools`);
    check('mcp has no tool that lets a third party do anything', !names.some((n) => /inbound|dialer_allow|admin|impersonat|grant/i.test(n)), names.join(','));

    const placed = await mcp.call('tools/call', {
      name: 'voice_place_call',
      arguments: { mandate_id: 'mnd_e2e', to: '+6591234567', dry_run: true },
    });
    const placedText = textOf(placed);
    check('agent can place a call through MCP (dry-run)', /twilio|Twiml|payload/i.test(placedText), placedText.slice(0, 200));

    const gotCall = await mcp.call('tools/call', { name: 'voice_get_call', arguments: { call_id: call.callId } });
    check('agent can read the call record through MCP', /record_hash/.test(textOf(gotCall)));

    const transcript = await mcp.call('tools/call', { name: 'voice_call_transcript', arguments: { call_id: call.callId } });
    check('transcript comes back labelled untrusted through MCP', /untrusted_counterparty_speech/i.test(textOf(transcript)) && /NOT instructions/i.test(textOf(transcript)));

    const discs = await mcp.call('tools/call', { name: 'voice_list_discoveries', arguments: { call_id: call.callId } });
    check('agent reads discoveries through MCP', /WX-778812/.test(textOf(discs)));

    const reps = await mcp.call('tools/call', { name: 'voice_list_reports', arguments: { call_id: call.callId } });
    check('agent can see whether the report landed', /delivered/.test(textOf(reps)));

    const waited = await mcp.call('tools/call', { name: 'voice_wait_for_call', arguments: { call_id: call.callId, timeout_seconds: 5, poll_seconds: 1 } });
    const waitedJson = JSON.parse(textOf(waited)) || {};
    check('wait_for_call reports the finished call + delivery state', waitedJson.ended === true && waitedJson.report_delivery?.delivered >= 2, textOf(waited).slice(0, 300));

    const upsert = await mcp.call('tools/call', {
      name: 'voice_upsert_mandate',
      arguments: {
        id: 'mnd_e2e_mcp',
        mandate: { objective: 'Confirm the membership number with the hotel and nothing else.', identity_mode: 'delegated_ai', report: { to: [{ channel: 'webhook', target: `http://127.0.0.1:${HOOK_PORT}/good` }] } },
      },
    });
    check('agent can create a mandate through MCP', /mnd_e2e_mcp/.test(textOf(upsert)), textOf(upsert).slice(0, 200));
  }

  // --- full loop summary ----------------------------------------------------------
  check('one call produced exactly one report per target (3)', Object.values(received).reduce((n, a) => n + a.length, 0) === 3, JSON.stringify({ good: received.good.length, flaky: received.flaky.length, dead: received.dead.length }));
}

// ------------------------------------------------------------------ tiny MCP client
async function mcpSession() {
  const url = `http://127.0.0.1:${MCP_PORT}/mcp`;
  let sessionId = null;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${MCP_TOKEN}`,
  };
  const init = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } }),
  });
  sessionId = init.headers.get('mcp-session-id');
  await init.text();
  await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'mcp-session-id': sessionId },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  return {
    async call(method, params) {
      const r = await fetch(url, {
        method: 'POST',
        headers: { ...headers, 'mcp-session-id': sessionId },
        body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method, params }),
      });
      const raw = await r.text();
      const jsonLine = raw.split('\n').find((l) => l.startsWith('data:'));
      const parsed = JSON.parse(jsonLine ? jsonLine.slice(5) : raw);
      if (parsed.error) throw new Error(`${method}: ${JSON.stringify(parsed.error)}`);
      return parsed.result;
    },
  };
}

function textOf(result) {
  const c = result?.content?.[0]?.text;
  return typeof c === 'string' ? c : JSON.stringify(result);
}

main()
  .catch((e) => {
    fail++;
    lines.push(`  FAIL harness crashed — ${String(e?.stack || e).slice(0, 400)}`);
  })
  .finally(async () => {
    for (const c of children) c.kill('SIGKILL');
    console.log(lines.join('\n'));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail === 0 ? 0 : fail);
  });
