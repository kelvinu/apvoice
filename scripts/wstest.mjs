import { WebSocket } from 'ws';
const ws = new WebSocket('ws://127.0.0.1:8130/v1/sim?key=dev-apvoice-key');
const lines = ['Member services, this is Dana. How can I help?', "Sure — what's the name on the account?", 'Can you confirm the email on file for verification?'];
let i = 0, callId = null;
ws.on('open', () => ws.send(JSON.stringify({ type: 'start', mandate_id: 'mnd_hyatt_delegated', to: '+18005550199' })));
ws.on('message', (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type === 'started') { callId = m.call_id; console.log('started', callId); }
  if (m.type === 'agent') { console.log('AGENT :', m.text); if (i < lines.length) ws.send(JSON.stringify({ type: 'utterance', text: lines[i++] })); else setTimeout(() => ws.send(JSON.stringify({ type: 'hangup' })), 400); }
  if (m.type === 'ended') { console.log('ended:', m.reason); ws.close(); }
});
ws.on('close', () => process.exit(0));
setTimeout(() => process.exit(1), 90000);
