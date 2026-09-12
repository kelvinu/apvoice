// adapters/twilio.js — Layer 0/1 adapter: Twilio ConversationRelay over WebSocket.
//
// Twilio owns the media (PSTN, STT, TTS, barge-in, endpointing) and speaks a small
// JSON protocol to us. We own the brain, the gate and the record. That split is why
// this stays swappable for SIP + LiveKit/Pipecat later without touching session.js.

import crypto from 'node:crypto';

import { twilioCreds, missingTwilio } from '../creds.js';
import { signRelayToken } from '../policy.js';
import { SimTransport } from './sim.js';

export const RELAY_PATH = '/twilio/relay';
export const VOICE_PATH = '/twilio/voice';

/**
 * Twilio signs every webhook request with X-Twilio-Signature: base64(HMAC-SHA1(authToken,
 * url + concat(sorted params))).
 *
 * Why this matters more than it looks: /twilio/voice MINTS a relay token, and a relay token
 * opens the relay socket and starts a billed model session. Without signature checking anyone
 * who learns the URL and a mandate id can mint their own token and talk to the agent — which
 * is exactly the hole a "token-secured relay" is supposed to close. Twilio cannot sign a
 * WebSocket upgrade, so this webhook is the one place the provider can prove it is Twilio.
 */
export function verifyTwilioSignature({ authToken, url, params = {}, signature }) {
  if (!authToken) return { ok: false, reason: 'no_auth_token' };
  if (!signature) return { ok: false, reason: 'signature_missing' };
  const payload = Object.keys(params)
    .sort()
    .reduce((acc, k) => acc + k + params[k], url);
  const expected = crypto.createHmac('sha1', authToken).update(Buffer.from(payload, 'utf8')).digest('base64');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'signature_mismatch' };
  return { ok: true };
}

/** The WebSocket transport Twilio talks to. Implements the session transport contract. */
export class TwilioRelayTransport {
  constructor(ws, meta = {}) {
    this.ws = ws;
    this.name = 'twilio-relay';
    this.meta = meta;
    this.onUtterance = null;
    this.onInterrupt = null;
    this.closed = false;
    this.speaking = false; // flips false on a Twilio `interrupt` frame (caller talked over us)
    this.superseded = false; // true once a newer socket took this call over (relay reconnect)
    ws.on('close', () => {
      this.closed = true;
      this.speaking = false;
    });
  }

  /**
   * Called for every act the session wants spoken. Streams tokens, marks the last.
   * `preemptible` is a promise to Twilio that we will stop on `interrupt` — and this
   * loop is where that promise is actually kept. A truncated utterance is fine; audio
   * racing the caller is not.
   */
  async speak(text) {
    if (this.closed) return { spoken: false, chunks: 0, interrupted: false };
    const words = String(text).split(/(?<=\s)/);
    const chunks = [];
    for (let i = 0; i < words.length; i += 8) chunks.push(words.slice(i, i + 8).join(''));
    this.speaking = true;
    let sent = 0;
    let interrupted = false;
    try {
      for (let i = 0; i < chunks.length; i++) {
        if (this.closed) break;
        // A barge-in that arrives between chunks ends this utterance here. The chunks sent so
        // far simply never get a `last:true`, so Twilio hears a truncated thought, not ours.
        if (this.interruptRequested) {
          this.interruptRequested = false;
          interrupted = true;
          break;
        }
        const isLast = i === chunks.length - 1;
        this.ws.send(
          JSON.stringify({
            type: 'text',
            token: chunks[i],
            last: isLast,
            interruptible: true,
            preemptible: true,
          }),
        );
        sent++;
      }
    } catch {
      /* socket gone */
    } finally {
      this.speaking = false;
    }
    return { spoken: sent === chunks.length, chunks: sent, interrupted };
  }

  /** Stop mid-utterance. Called on a Twilio interrupt frame. */
  interrupt() {
    this.speaking = false;
    this.interruptRequested = true;
  }

  /** A newer socket owns this call now; this one must stay quiet on close. */
  detach() {
    this.superseded = true;
    this.closed = true;
    this.speaking = false;
  }

  async ended(reason, stateCard) {
    try {
      this.ws.send(JSON.stringify({ type: 'end', handoffData: JSON.stringify({ reason, discoveries: stateCard?.discoveries || [] }) }));
    } catch {
      /* ignore */
    }
  }

  /** Wire the raw relay protocol to a session. Idempotent: a resumed socket rebinds. */
  bind(session) {
    this.session = session;
    this.onUtterance = (text) => session.handleUtterance(text, { final: true });
    if (this.bound) return;
    this.bound = true;
    this.ws.on('message', async (raw, isBinary) => {
      if (isBinary) return; // raw audio is not used in relay mode
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return; // malformed frame from the carrier is never a reason to drop a call
      }
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'setup':
          this.meta.sessionId = msg.sessionId;
          this.meta.callSid = msg.callSid;
          this.meta.customParameters = msg.customParameters || {};
          break;
        case 'prompt':
          if (msg.last === false) {
            // A partial is barge-in signal only. Reasoning on a half-sentence is how
            // agents end up answering things nobody said.
            this.onInterrupt?.(msg);
            break;
          }
          this.onUtterance?.(msg.voicePrompt || '');
          break;
        case 'dtmf':
          this.onUtterance?.(`[keypad] ${msg.digit}`);
          break;
        case 'interrupt':
          this.interrupt();
          this.onInterrupt?.(msg);
          break;
        case 'error':
          this.onError?.(msg);
          break;
        default:
          break;
      }
    });
  }
}

/** TwiML that Twilio fetches on answer, pointing the call at our relay socket. */
export function relayTwiml({ wssUrl, voice, language = 'en-US', custom = {}, token }) {
  if (token) wssUrl = `${wssUrl}${wssUrl.includes('?') ? '&' : '?'}t=${encodeURIComponent(token)}`;
  const params = Object.entries(custom)
    .map(([k, v]) => `\n    <Parameter name="${escapeAttr(k)}" value="${escapeAttr(v)}"/>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="${escapeAttr(wssUrl)}"${voice ? ` voice="${escapeAttr(voice)}"` : ''} language="${language}"${params ? '>' : '/>'}${params}
    ${params ? '</ConversationRelay>' : ''}
  </Connect>
</Response>`;
}

function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Place a real outbound call. Requires TWILIO_ACCOUNT_SID / AUTH_TOKEN / FROM_NUMBER
 * and a publicly reachable APVOICE_PUBLIC_HOST (the relay socket Twilio must open).
 */
export async function placeCall({ to, publicHost, voice, custom = {}, statusCallback, mandateId = null }) {
  const missing = missingTwilio();
  const t = twilioCreds();
  if (missing.length) {
    return { ok: false, error: `missing credentials: ${missing.join(', ')}`, needs: missing };
  }
  if (!publicHost) {
    return { ok: false, error: 'APVOICE_PUBLIC_HOST not set — Twilio needs a public wss:// endpoint to open the relay' };
  }
  const wssUrl = `${publicHost.replace(/^http/, 'ws')}${RELAY_PATH}`;
  const token = signRelayToken({ mandateId });
  const twiml = relayTwiml({ wssUrl, voice: voice || t.relayVoice, custom, token });
  const body = new URLSearchParams({
    To: to,
    From: t.fromNumber,
    Twiml: twiml,
  });
  if (statusCallback) {
    body.set('StatusCallback', statusCallback);
    for (const e of ['initiated', 'ringing', 'answered', 'completed']) body.append('StatusCallbackEvent', e);
  }
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${t.accountSid}/Calls.json`, {
    method: 'POST',
    headers: {
      authorization: 'Basic ' + Buffer.from(`${t.accountSid}:${t.authToken}`).toString('base64'),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, error: `twilio ${r.status}: ${j.message || JSON.stringify(j).slice(0, 300)}`, request: { to, from: t.fromNumber, twiml } };
  return { ok: true, callSid: j.sid, status: j.status, twiml };
}

/** What the exact Twilio payload would be, without dialling. Used by dry-run. */
export function previewPayload({ to, publicHost, voice, custom = {}, mandateId = null }) {
  const t = twilioCreds();
  const wssUrl = publicHost ? `${publicHost.replace(/^http/, 'ws')}${RELAY_PATH}` : 'wss://<APVOICE_PUBLIC_HOST>' + RELAY_PATH;
  return {
    endpoint: `POST https://api.twilio.com/2010-04-01/Accounts/${t.accountSid || '<TWILIO_ACCOUNT_SID>'}/Calls.json`,
    form: { To: to || '<to>', From: t.fromNumber || '<TWILIO_FROM_NUMBER>', Twiml: relayTwiml({ wssUrl, voice: voice || t.relayVoice, custom, token: signRelayToken({ mandateId }) }) },
    missing: missingTwilio(),
  };
}

export { SimTransport };
