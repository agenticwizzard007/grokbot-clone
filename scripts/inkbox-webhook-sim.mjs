import { createHmac, randomUUID } from 'node:crypto';

const [server = 'http://localhost:8787', channel = 'imessage', text = 'Hello from the signed webhook fixture'] = process.argv.slice(2);
const secret = process.env.INKBOX_SIGNING_KEY?.replace(/^whsec_/, '');
if (!secret || !['imessage', 'sms', 'whatsapp'].includes(channel)) {
  console.error('Set INKBOX_SIGNING_KEY and run node scripts/inkbox-webhook-sim.mjs [server-url] [imessage|sms|whatsapp] [message].');
  process.exit(1);
}

const url = new URL('/api/messaging/inkbox/webhook', server);
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
  console.error('The fixture sender requires a local server.');
  process.exit(1);
}
const requestId = randomUUID();
const timestamp = String(Math.floor(Date.now() / 1000));
const message = { id: `fixture-${requestId}`, remote_number: '+15550100101', conversation_id: 'fixture-conversation', text };
const raw = JSON.stringify({ id: requestId, event_type: channel === 'sms' ? 'text.received' : `${channel}.received`, data: { message } });
const signature = createHmac('sha256', secret).update(`${requestId}.${timestamp}.${raw}`).digest('hex');
const result = await fetch(url, {
  method: 'POST',
  redirect: 'error',
  headers: {
    'content-type': 'application/json',
    'x-inkbox-request-id': requestId,
    'x-inkbox-timestamp': timestamp,
    'x-inkbox-signature': `sha256=${signature}`,
  },
  body: raw,
});
console.log(`Webhook returned ${result.status}`);
if (!result.ok) process.exitCode = 1;
