// llm.js — one OpenAI-compatible chat client used by both loops.
// Loop A (reflex) and Loop B (deliberation) differ only by model + token budget,
// which is the whole point: routing is config, not architecture.

import fs from 'node:fs';
import path from 'node:path';
import { get } from './creds.js';

// Every provider here is OpenAI-compatible (`POST {base}/chat/completions`), which is the
// only integration contract. Adding a provider is a table entry, not a code path.
//   thinkingParam:    only DeepSeek/Kimi accept the `thinking` body field; sending it to
//                     OpenAI or Anthropic is a 400 on every turn (i.e. a dead call). Opt-in.
//   tokenParam:       the newest OpenAI models reject `max_tokens` outright and want
//                     `max_completion_tokens`.
//   supportsTemperature: Kimi rejects anything but temperature=1 (`invalid temperature:
//                     only 1 is allowed for this model`), as do the gpt-6/5.x family. For a
//                     voice agent the default is fine, so we just do not send it.
// A 400 that names one of those three still triggers one automatic compatibility retry in
// chat(), so a model swap cannot turn into silence on a live call.
export const PROVIDERS = {
  deepseek: {
    base: 'https://api.deepseek.com/v1',
    keyEnv: 'DEEPSEEK_API_KEY',
    models: { fast: 'deepseek-flash', reason: 'deepseek-v4-pro' },
    thinkingParam: true,
  },
  kimi: {
    base: process.env.KIMI_BASE_URL || 'https://api.moonshot.ai/v1',
    keyEnv: 'KIMI_API_KEY',
    models: { fast: 'kimi-k2.7-code-highspeed', reason: 'kimi-k3' },
    thinkingParam: true,
    supportsTemperature: false,
  },
  openai: {
    base: 'https://api.openai.com/v1',
    keyEnv: 'OPENAI_API_KEY',
    models: { fast: 'gpt-5.4-nano', reason: 'gpt-6-astra' },
    tokenParam: 'max_completion_tokens',
    supportsTemperature: false,
  },
  anthropic: {
    // Anthropic's OpenAI-compatibility layer, so the same client works unchanged.
    base: 'https://api.anthropic.com/v1',
    keyEnv: 'ANTHROPIC_API_KEY',
    models: { fast: 'claude-haiku-4-5-20251001', reason: 'claude-opus-5', frontier: 'claude-fable-5-1' },
    extraHeaders: { 'anthropic-version': '2023-06-01' },
  },
  xai: {
    base: 'https://api.x.ai/v1',
    keyEnv: 'XAI_API_KEY',
    models: { fast: 'grok-4.20-0309-non-reasoning', reason: 'grok-4.6' },
  },
  // local: drop-in for LM Studio / llama.cpp. Set APVOICE_LOCAL_BASE.
  local: {
    base: process.env.APVOICE_LOCAL_BASE || 'http://127.0.0.1:1234/v1',
    keyEnv: 'APVOICE_LOCAL_KEY',
    models: { fast: 'local-fast', reason: 'local-reason' },
  },
};

// ---------------------------------------------------------------- runtime routing
// Switching the brain cannot mean restarting the machine: on Fly, changing a secret or an
// env var rolls the machine, and a roll drops every live call. So routing also lives in a
// small JSON file on the data volume that the owner can rewrite while calls are in flight.
// Precedence per loop: routing.json override > APVOICE_LOOP<X>_* env > APVOICE_* env > table
// default. The file is re-read at most every 2s, so a switch lands on the next turn.
const OVERRIDE_TTL_MS = 2_000;
let overrideCache = { at: 0, value: null };

const routingFile = () => path.join(process.env.APVOICE_DATA || './data', 'routing.json');

function readOverride() {
  if (Date.now() - overrideCache.at < OVERRIDE_TTL_MS) return overrideCache.value;
  let value = null;
  try {
    value = JSON.parse(fs.readFileSync(routingFile(), 'utf8'));
  } catch {
    value = null; // absent or mid-write — fall back to env rather than fail the turn
  }
  overrideCache = { at: Date.now(), value };
  return value;
}

function writeOverride(next) {
  fs.mkdirSync(path.dirname(routingFile()), { recursive: true });
  const tmp = `${routingFile()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, routingFile());
  overrideCache.at = 0; // next pick() re-reads
}

/**
 * Set/clear the live routing override. Shape (all keys optional):
 *   { loopA: {provider, model}, loopB: {provider, model}, provider, model, clear: true }
 * A null/'' field clears it; `clear: true` drops the whole override (back to env/default).
 * Unknown provider names are rejected here rather than at turn time, where the failure would
 * be dead air on a live call.
 */
export function setRouting(patch = {}) {
  let next = { ...(readOverride() || {}) };
  const clean = (spec) => {
    if (spec === null || spec === '' || spec === undefined) return null;
    const out = {};
    if (spec.provider) out.provider = String(spec.provider);
    if (spec.model) out.model = String(spec.model);
    return Object.keys(out).length ? out : null;
  };
  const applyLoop = (loop) => {
    if (!(`loop${loop}` in patch)) return;
    const spec = patch[`loop${loop}`];
    if (spec === null || spec === '') {
      delete next[`loop${loop}`];
      return;
    }
    const merged = { ...(next[`loop${loop}`] || {}), ...(clean(spec) || {}) };
    for (const f of ['provider', 'model']) {
      if (spec && (spec[f] === null || spec[f] === '')) delete merged[f];
    }
    if (Object.keys(merged).length) next[`loop${loop}`] = merged;
    else delete next[`loop${loop}`];
  };
  applyLoop('A');
  applyLoop('B');
  for (const f of ['provider', 'model']) {
    if (f in patch) {
      if (patch[f]) next[f] = String(patch[f]);
      else delete next[f];
    }
  }
  if (patch.clear === true) next = {};

  const named = [next.provider, next.loopA?.provider, next.loopB?.provider].filter(Boolean);
  for (const p of named) {
    if (!PROVIDERS[p]) throw new Error(`unknown provider "${p}" (known: ${Object.keys(PROVIDERS).join(', ')})`);
  }

  if (!Object.keys(next).length) {
    try {
      fs.unlinkSync(routingFile());
    } catch {
      /* already gone */
    }
  } else {
    writeOverride(next);
  }
  overrideCache.at = 0;
  return routeInfo();
}

function pick(loop) {
  const ov = readOverride() || {};
  const perLoop = ov[`loop${loop}`] || {};
  const p =
    perLoop.provider || get(`APVOICE_LOOP${loop}_PROVIDER`) || ov.provider || get('APVOICE_PROVIDER') || 'deepseek';
  const prov = PROVIDERS[p];
  if (!prov) throw new Error(`unknown provider "${p}"`);
  const model =
    perLoop.model ||
    get(`APVOICE_LOOP${loop}_MODEL`) ||
    // an override that changed provider must not inherit the other provider's model name
    (perLoop.provider ? undefined : ov.model || get('APVOICE_MODEL')) ||
    prov.models[loop === 'A' ? 'fast' : 'reason'];
  const fromEnv = Boolean(
    get(`APVOICE_LOOP${loop}_PROVIDER`) || get(`APVOICE_LOOP${loop}_MODEL`) || get('APVOICE_PROVIDER') || get('APVOICE_MODEL'),
  );
  const source = perLoop.provider || perLoop.model ? 'override' : fromEnv ? 'env' : 'default';
  return { name: p, ...prov, model, source };
}

/** Routes in flight, plus what is overriding them — the answer to "which brain is live?". */
export function routeInfo() {
  const loopA = pick('A');
  const loopB = pick('B');
  return { loopA, loopB, override: readOverride() };
}

/**
 * Single chat call. Returns { text, ms, model, usage, error }.
 * `json: true` requests a JSON object and parses it, falling back to a
 * brace-scan extraction when the model wraps it in prose.
 */
export async function chat({
  loop = 'A',
  system,
  messages,
  json = false,
  maxTokens = 400,
  temperature = 0.3,
  timeoutMs = 30_000,
  signal,
}) {
  const prov = pick(loop);
  const key = get(prov.keyEnv) || (prov.keyEnv === 'APVOICE_LOCAL_KEY' ? 'local' : undefined);
  if (!key) return { text: '', ms: 0, error: `missing ${prov.keyEnv}`, model: prov.model };

  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });

  const tokenParam = prov.tokenParam || 'max_tokens';
  const body = {
    model: prov.model,
    messages: system ? [{ role: 'system', content: system }, ...messages] : messages,
    [tokenParam]: maxTokens,
  };
  if (prov.supportsTemperature !== false) body.temperature = temperature;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(prov.extraHeaders || {}) };
  if (json) body.response_format = { type: 'json_object' };
  // Reflex loop must not spend its latency budget thinking. Measured: with thinking on,
  // deepseek can burn the entire max_tokens budget on reasoning_content and return EMPTY
  // content (finish_reason=length) — which reaches the caller as a silent dead-air turn or
  // a useless filler. Both loops default to no-think; opt back in per loop with
  // APVOICE_LOOPA_THINK=1 / APVOICE_LOOPB_THINK=1 and a much larger token budget.
  const thinkPref = get(`APVOICE_LOOP${loop}_THINK`);
  const wantThink = thinkPref === '1';
  const thinkAllowed = Boolean(prov.thinkingParam) || wantThink;
  if (!wantThink && thinkAllowed) body.thinking = { type: 'disabled' };

  const started = Date.now();
  try {
    let compat = null;
    const post = () =>
      fetch(`${prov.base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ac.signal,
      });

    let r = await post();
    let j = await r.json().catch(() => ({}));

    // One compatibility retry. Providers disagree on parameter names (`max_tokens` vs
    // `max_completion_tokens`) and on whether `temperature`/`thinking` may be sent at all,
    // and the disagreement is per-MODEL, so a table entry can go stale the day a new model
    // ships. On a voice call a 400 is not an error message, it is dead air, so the client
    // repairs itself once before giving up. compat records what had to change.
    if (!r.ok && r.status === 400) {
      const msg = JSON.stringify(j);
      const drop = [];
      if (/max_tokens/.test(msg) && !/max_completion_tokens/.test(String(body.max_completion_tokens))) {
        if (body.max_tokens !== undefined) {
          body.max_completion_tokens = body.max_tokens;
          delete body.max_tokens;
          drop.push('max_tokens->max_completion_tokens');
        }
      }
      if (/temperature/.test(msg) && 'temperature' in body) {
        delete body.temperature;
        drop.push('drop temperature');
      }
      if (/thinking/.test(msg) && body.thinking) {
        delete body.thinking;
        drop.push('drop thinking');
      }
      // DeepSeek/OpenAI reject `response_format: json_object` unless the prompt literally
      // contains the word "json". Our loop prompts do, but a mandate author can change that
      // text — so fall back to plain text and let extractJson() brace-scan the reply.
      if (/response_format|json_object/.test(msg) && body.response_format) {
        delete body.response_format;
        drop.push('drop response_format');
      }
      if (drop.length) {
        compat = drop.join(', ');
        r = await post();
        j = await r.json().catch(() => ({}));
      }
    }

    const ms = Date.now() - started;
    if (!r.ok) {
      return {
        text: '',
        ms,
        model: prov.model,
        compat,
        error: `http ${r.status} ${JSON.stringify(j).slice(0, 300)}`,
      };
    }

    // Reasoning models (measured: deepseek-flash, deepseek-v4-pro, kimi-k3, kimi-k2.7) IGNORE
    // `thinking:{type:'disabled'}` and will happily spend the entire budget on reasoning tokens,
    // returning finish_reason=length with EMPTY content. On a voice call that is silence.
    // One bump-and-retry costs ~1s and only fires on a turn that would otherwise have produced
    // nothing at all — strictly better than the fail-closed filler.
    const finish0 = j?.choices?.[0]?.finish_reason;
    const text0 = String(j?.choices?.[0]?.message?.content ?? '');
    if (finish0 === 'length' && !text0.trim()) {
      const bump = Math.min(Math.max(maxTokens * 4, 1024), 4096);
      const keyInUse = body.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens';
      body[keyInUse] = bump;
      const r2 = await post();
      const j2 = await r2.json().catch(() => ({}));
      if (r2.ok) {
        r = r2;
        j = j2;
        compat = [compat, `token bump ${maxTokens}->${bump}`].filter(Boolean).join('; ');
      }
    }

    const text = j?.choices?.[0]?.message?.content ?? '';
    const out = {
      text: String(text),
      ms: Date.now() - started,
      model: prov.model,
      usage: j.usage,
      finish: j?.choices?.[0]?.finish_reason,
      reasoned: Boolean(j?.choices?.[0]?.message?.reasoning_content),
      compat,
    };
    if (out.finish === 'length' && !out.text) out.error = 'empty_content_budget_exhausted_by_reasoning';
    if (json) out.data = extractJson(out.text);
    return out;
  } catch (e) {
    return {
      text: '',
      ms: Date.now() - started,
      model: prov.model,
      compat: null,
      error: e.name === 'AbortError' ? 'timeout' : String(e.message || e),
    };
  } finally {
    clearTimeout(t);
  }
}

export function extractJson(s) {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    /* fall through */
  }
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}
