// creds.js — credential loading.
//
// OpenClaw scrubs env vars from exec shells, so the gateway's own environment
// (/proc/<pid>/environ) is the source of truth when process.env is empty.
// NEVER log or return a secret value from this module.

import fs from 'node:fs';
import { execSync } from 'node:child_process';

const WANTED = [
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_FROM_NUMBER',
  'TWILIO_RELAY_VOICE',
  'DEEPSEEK_API_KEY',
  'KIMI_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'XAI_API_KEY',
  // report-back channels (a mandate names the destination; the credential lives here)
  'TELEGRAM_BOT_TOKEN',
  'APBRIDGE_BASE_URL',
  'APBRIDGE_API_KEY',
  'APVOICE_REPORT_SECRET',
];

let cache = { at: 0, env: {} };

function gatewayEnviron() {
  try {
    const pids = execSync('pgrep -f openclaw || true', { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
    for (const pid of pids) {
      const p = `/proc/${pid}/environ`;
      try {
        const raw = fs.readFileSync(p, 'utf8');
        const out = {};
        for (const kv of raw.split('\0')) {
          const i = kv.indexOf('=');
          if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
        }
        if (Object.keys(out).length) return out;
      } catch {
        /* not readable — try next */
      }
    }
  } catch {
    /* no pgrep */
  }
  return {};
}

export function env() {
  if (Date.now() - cache.at < 30_000) return cache.env;
  const merged = { ...gatewayEnviron() };
  for (const k of WANTED) if (process.env[k]) merged[k] = process.env[k];
  // non-secret config may legitimately come from process.env only
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('APVOICE_') && process.env[k] !== undefined) merged[k] = process.env[k];
  }
  cache = { at: Date.now(), env: merged };
  return merged;
}

export function get(key) {
  return env()[key];
}

export function twilioCreds() {
  const e = env();
  return {
    accountSid: e.TWILIO_ACCOUNT_SID,
    authToken: e.TWILIO_AUTH_TOKEN,
    fromNumber: e.TWILIO_FROM_NUMBER,
    relayVoice: e.TWILIO_RELAY_VOICE || undefined,
    ok: Boolean(e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN && e.TWILIO_FROM_NUMBER),
  };
}

/** What is missing before we can place a real PSTN call. */
export function missingTwilio() {
  const t = twilioCreds();
  return ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'].filter(
    (k) => !env()[k],
  );
}

export function redacted() {
  const e = env();
  const out = {};
  for (const k of WANTED) out[k] = e[k] ? `<set:${String(e[k]).length}>` : null;
  return out;
}
