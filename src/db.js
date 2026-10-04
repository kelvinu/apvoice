// db.js — node:sqlite persistence. Portable SQL (Postgres later).
// One row per call is a compliance artifact: audio url, transcript, every act,
// every tool call, every gate decision, hash-chained.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DIR = process.env.APVOICE_DATA || path.join(process.cwd(), 'data');
fs.mkdirSync(DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DIR, 'apvoice.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS mandates (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 't_default',
  objective TEXT NOT NULL,
  identity_mode TEXT NOT NULL DEFAULT 'delegated_ai',
  privacy_tier TEXT NOT NULL DEFAULT 'standard',
  spec_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 't_default',
  mandate_id TEXT NOT NULL,
  mandate_version INTEGER NOT NULL,
  direction TEXT NOT NULL DEFAULT 'outbound',
  transport TEXT NOT NULL,
  to_number TEXT,
  from_number TEXT,
  status TEXT NOT NULL,
  provider_call_sid TEXT,
  disclosure_done INTEGER NOT NULL DEFAULT 0,
  turns_count INTEGER NOT NULL DEFAULT 0,
  disclosures_count INTEGER NOT NULL DEFAULT 0,
  block_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  answered_at TEXT,
  ended_at TEXT,
  end_reason TEXT,
  audio_url TEXT,
  transcript TEXT,
  state_card_json TEXT,
  summary TEXT,
  prev_hash TEXT,
  record_hash TEXT
);

CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  loop TEXT,
  model TEXT,
  latency_ms INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS acts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  turn_idx INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT,
  gate TEXT NOT NULL DEFAULT 'n/a',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gate_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  turn_idx INTEGER NOT NULL,
  decision TEXT NOT NULL,
  reasons_json TEXT,
  original TEXT,
  substituted TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS discoveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL DEFAULT 't_default',
  field TEXT NOT NULL,
  value TEXT,
  evidence TEXT,
  confidence REAL,
  in_mandate_schema INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS policy_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Report-back is a ledger, not a send. One row per (call, channel, target, payload) so a
-- retry, a restart or an explicit replay cannot deliver the same report twice, and a payload
-- that legitimately changed (more discoveries landed) is a new row rather than a silent
-- overwrite of one that already went out.
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL DEFAULT 't_default',
  channel TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_attempt_at TEXT,
  last_error TEXT,
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  response_status INTEGER,
  response_excerpt TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS reports_idem
  ON reports(call_id, channel, target, payload_hash);
CREATE INDEX IF NOT EXISTS reports_due ON reports(status, next_attempt_at);
`);

// --- migrations -----------------------------------------------------------------
// `origin` answers a question the record could not: was this call a real placement, a
// carrier-side relay session, or a lab run? Pacing and budget rules must only count
// real dials, and one dial must never produce two call rows.
const callColumns = db.prepare('PRAGMA table_info(calls)').all().map((c) => c.name);
if (!callColumns.includes('origin')) {
  db.exec(`ALTER TABLE calls ADD COLUMN origin TEXT NOT NULL DEFAULT 'unknown'`);
}

export const nowIso = () => new Date().toISOString();
export const uid = (p) => `${p}_${crypto.randomBytes(9).toString('base64url')}`;
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

export function chainHash(prevHash, payload) {
  return crypto
    .createHash('sha256')
    .update(String(prevHash || '') + JSON.stringify(payload))
    .digest('hex');
}

export function setPolicy(key, value) {
  db.prepare(
    `INSERT INTO policy_state (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), nowIso());
}

export function getPolicy(key, fallback = null) {
  const r = db.prepare('SELECT value FROM policy_state WHERE key = ?').get(key);
  if (!r) return fallback;
  try {
    return JSON.parse(r.value);
  } catch {
    return fallback;
  }
}
