// llm.js — one OpenAI-compatible chat client used by both loops.
// Loop A (reflex) and Loop B (deliberation) differ only by model + token budget,
// which is the whole point: routing is config, not architecture.

import { get } from './creds.js';

const PROVIDERS = {
  deepseek: {
    base: 'https://api.deepseek.com/v1',
    keyEnv: 'DEEPSEEK_API_KEY',
    models: { fast: 'deepseek-flash', reason: 'deepseek-v4-pro' },
  },
  openai: {
    base: 'https://api.openai.com/v1',
    keyEnv: 'OPENAI_API_KEY',
    models: { fast: 'gpt-4o-mini', reason: 'gpt-4o' },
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

function pick(loop) {
  const p = get(`APVOICE_LOOP${loop}_PROVIDER`) || get('APVOICE_PROVIDER') || 'deepseek';
  const prov = PROVIDERS[p];
  if (!prov) throw new Error(`unknown provider "${p}"`);
  const model =
    get(`APVOICE_LOOP${loop}_MODEL`) || get('APVOICE_MODEL') || prov.models[loop === 'A' ? 'fast' : 'reason'];
  return { name: p, ...prov, model };
}

export function routeInfo() {
  return { loopA: pick('A'), loopB: pick('B') };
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

  const body = {
    model: prov.model,
    messages: system ? [{ role: 'system', content: system }, ...messages] : messages,
    max_tokens: maxTokens,
    temperature,
  };
  if (json) body.response_format = { type: 'json_object' };
  // Reflex loop must not spend its latency budget thinking. Measured: with thinking on,
  // deepseek can burn the entire max_tokens budget on reasoning_content and return EMPTY
  // content (finish_reason=length) — which reaches the caller as a silent dead-air turn or
  // a useless filler. Both loops default to no-think; opt back in per loop with
  // APVOICE_LOOPA_THINK=1 / APVOICE_LOOPB_THINK=1 and a much larger token budget.
  const thinkPref = get(`APVOICE_LOOP${loop}_THINK`);
  const wantThink = thinkPref === '1';
  if (!wantThink) body.thinking = { type: 'disabled' };

  const started = Date.now();
  try {
    const r = await fetch(`${prov.base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const ms = Date.now() - started;
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      return { text: '', ms, model: prov.model, error: `http ${r.status} ${JSON.stringify(j).slice(0, 300)}` };
    }
    const text = j?.choices?.[0]?.message?.content ?? '';
    const out = {
      text: String(text),
      ms,
      model: prov.model,
      usage: j.usage,
      finish: j?.choices?.[0]?.finish_reason,
      reasoned: Boolean(j?.choices?.[0]?.message?.reasoning_content),
    };
    if (out.finish === 'length' && !out.text) out.error = 'empty_content_budget_exhausted_by_reasoning';
    if (json) out.data = extractJson(out.text);
    return out;
  } catch (e) {
    return {
      text: '',
      ms: Date.now() - started,
      model: prov.model,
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
