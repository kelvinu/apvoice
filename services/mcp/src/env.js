// env.js — MCP server config.
//
// TWO CREDENTIALS, TWO DIFFERENT TRUST BOUNDARIES. This is the point of the whole surface:
//
//   agent  --(MCP_AUTH_TOKEN)-->  this MCP server  --(APVOICE_API_KEY)-->  apvoice
//   the third party on the phone has NEITHER, and never speaks to either one.
//
// The MCP token authorises an agent of ours to drive calls. The apvoice key is the owner key:
// it can read every transcript and place calls. They are deliberately separate so a leaked
// agent token can be revoked without rotating the platform owner credential, and so the
// telephony surface (which faces the public internet) is not reachable with the agent token.

const env = (...names) => names.map((n) => process.env[n]).find((v) => v !== undefined && v !== '');

export const config = {
  port: Number(process.env.MCP_PORT || 8140),
  // Bearer token our agents present. No token configured ⇒ server refuses to serve (fail closed).
  authToken: env('MCP_AUTH_TOKEN') || '',
  // Where apvoice lives, and the owner key this server uses on the agent's behalf.
  baseUrl: String(env('APVOICE_BASE_URL') || 'http://127.0.0.1:8130').replace(/\/$/, ''),
  apiKey: env('APVOICE_API_KEY') || '',
  timeoutMs: Number(process.env.MCP_UPSTREAM_TIMEOUT_MS || 15000),
};

export function assertConfigured() {
  const missing = [];
  if (!config.authToken) missing.push('MCP_AUTH_TOKEN');
  if (!config.apiKey) missing.push('APVOICE_API_KEY');
  return missing;
}
