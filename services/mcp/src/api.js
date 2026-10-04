// api.js — the apvoice HTTP client used by the MCP tools.
//
// Thin on purpose: one place that knows the owner key, one place that knows the shape of an
// error, so no tool has to think about either. Every call is timeboxed — an MCP tool that
// hangs holds an agent's whole turn.

import { config } from './env.js';

export class ApvoiceError extends Error {
  constructor(message, { status = 0, body = null } = {}) {
    super(message);
    this.name = 'ApvoiceError';
    this.status = status;
    this.body = body;
  }
}

async function request(path, { method = 'GET', body, query } = {}) {
  const url = new URL(config.baseUrl + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), config.timeoutMs);
  try {
    const r = await fetch(url, {
      method,
      headers: {
        'x-api-key': config.apiKey,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
    });
    const text = await r.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text.slice(0, 400) };
    }
    if (!r.ok) {
      throw new ApvoiceError(parsed?.error || `apvoice ${r.status}`, { status: r.status, body: parsed });
    }
    return parsed;
  } catch (e) {
    if (e instanceof ApvoiceError) throw e;
    if (e?.name === 'AbortError') throw new ApvoiceError(`apvoice timed out after ${config.timeoutMs}ms`, { status: 0 });
    throw new ApvoiceError(`apvoice unreachable: ${String(e?.message || e)}`, { status: 0 });
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  health: () => request('/healthz'),
  baseUrl: () => config.baseUrl,

  listMandates: () => request('/v1/mandates'),
  getMandate: (id) => request(`/v1/mandates/${encodeURIComponent(id)}`),
  upsertMandate: (mandate, id) => request('/v1/mandates', { method: 'POST', body: { mandate, id } }),

  /**
   * Place (or dry-run) a call. Returns as soon as the placement is accepted: a real call runs
   * for minutes and an MCP tool call must never block on a conversation.
   */
  placeCall: ({ mandate_id, mandate, to, dry_run = false, voice } = {}) =>
    request('/v1/calls', { method: 'POST', body: { mandate_id, mandate, to, dry_run, voice } }),

  listCalls: ({ status, limit } = {}) => request('/v1/calls', { query: { status, limit } }),
  getCall: (id) => request(`/v1/calls/${encodeURIComponent(id)}`),
  listDiscoveries: ({ call_id, field, limit } = {}) => request('/v1/discoveries', { query: { call_id, field, limit } }),

  listReports: ({ call_id, status, limit } = {}) => request('/v1/reports', { query: { call_id, status, limit } }),
  getReport: (id) => request(`/v1/reports/${encodeURIComponent(id)}`),
  retryReport: (id) => request(`/v1/reports/${encodeURIComponent(id)}/retry`, { method: 'POST', body: {} }),
  resendCallReport: (callId, force = false) =>
    request(`/v1/calls/${encodeURIComponent(callId)}/report`, { method: 'POST', body: { force } }),
  flushReports: () => request('/v1/reports/flush', { method: 'POST', body: {} }),

  getPolicy: () => request('/v1/policy'),
  setBudget: (patch) => request('/v1/policy/budget', { method: 'PUT', body: patch }),
  pause: (reason) => request('/v1/policy/pause', { method: 'POST', body: { reason } }),
  resume: () => request('/v1/policy/resume', { method: 'POST', body: {} }),
  dnc: ({ add, remove } = {}) => request('/v1/policy/dnc', { method: 'POST', body: { add, remove } }),

  getRouting: () => request('/v1/routing'),
};
