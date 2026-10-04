// server.js — MCP over Streamable HTTP.
//
// Mirrors the apmail MCP shape (one transport per session) so both surfaces behave the same
// way for the agents that drive them.
//
// Auth is fail-closed: no MCP_AUTH_TOKEN configured ⇒ the server refuses to serve at all,
// rather than exposing a tool surface that can place phone calls.

import crypto from 'node:crypto';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config, assertConfigured } from './env.js';
import { registerTools, TOOL_NAMES } from './tools.js';
import { api } from './api.js';

const missing = assertConfigured();
if (missing.length) {
  console.error(`apvoice-mcp refusing to start: set ${missing.join(', ')}`);
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: '2mb' }));

app.use((req, res, next) => {
  if (req.path === '/health') return next();
  const header = req.headers.authorization || '';
  if (header !== `Bearer ${config.authToken}`) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
});

const server = new McpServer({ name: 'apvoice-mcp', version: '0.1.0' });
registerTools(server);

const transports = new Map();

app.post('/mcp', async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  const existing = sessionId ? transports.get(sessionId) : undefined;
  if (existing) {
    try {
      await existing.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('mcp request failed:', e);
      if (!res.headersSent) res.status(500).json({ error: String(e?.message || e) });
    }
    return;
  }
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    onsessioninitialized: (id) => transports.set(id, transport),
  });
  await server.connect(transport);
  try {
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('mcp request failed:', e);
    if (!res.headersSent) res.status(500).json({ error: String(e?.message || e) });
  }
});

app.get('/mcp', async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  const transport = sessionId ? transports.get(sessionId) : undefined;
  if (sessionId && !transport) return res.status(404).json({ error: 'session not found' });
  if (!transport) return res.status(400).json({ error: 'no session; POST /mcp to initialize' });
  try {
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: String(e?.message || e) });
  }
});

app.delete('/mcp', async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  const transport = sessionId ? transports.get(sessionId) : undefined;
  if (!transport) return res.status(404).json({ error: 'session not found' });
  try {
    await transport.handleRequest(req, res, req.body);
  } catch {
    /* closing anyway */
  } finally {
    transports.delete(sessionId);
    await transport.close().catch(() => undefined);
  }
});

app.get('/health', async (_req, res) => {
  let upstream = null;
  try {
    const h = await api.health();
    upstream = { ok: true, routes: h.routes, twilio_missing: h.twilio_missing, reports: h.reports };
  } catch (e) {
    upstream = { ok: false, error: String(e?.message || e) };
  }
  res.json({ ok: true, service: 'apvoice-mcp', base_url: api.baseUrl(), tools: TOOL_NAMES, upstream });
});

app.listen(config.port, () => {
  console.log(`apvoice-mcp listening on :${config.port}  upstream ${api.baseUrl()}  tools ${TOOL_NAMES.length}`);
});
