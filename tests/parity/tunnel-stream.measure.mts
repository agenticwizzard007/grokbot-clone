// Measures whether an SSE body crosses the platform tunnel incrementally.
// Real TunnelBroker (platform side) + a runtime loop identical to runtime/tunnel-client.ts execute() L49-66.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { TunnelBroker } from '../../server/src/platform/tunnel.js';
import { FRAME_BYTES } from '../../server/src/runtime/tunnel-protocol.js';

const N = Number(process.env.EVENTS ?? 10), GAP = Number(process.env.GAP_MS ?? 200);
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
// origin: tenant app SSE route with the same headers as routes.ts L287-290
const origin = createServer(async (req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', 'content-encoding': 'identity' });
  for (let i = 0; i < N; i++) { res.write(`data: ${JSON.stringify({ i, t: Date.now() })}\n\n`); await new Promise(r => setTimeout(r, GAP)); }
  res.end();
});
origin.listen(0, '127.0.0.1'); await once(origin, 'listening');
const originPort = (origin.address() as any).port;

const sessions = new Map([['a', { tenant_id: 'a', hash: hash('a'), generation: '1', created_at: new Date(), authenticated_at: new Date(), expires_at: new Date(Date.now() + 60000) }]]);
const query = async (sql: string, args: any[]) => {
  if (sql.includes('SELECT s.*')) { const row = [...sessions.values()].find(s => s.hash === args[0]); return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }; }
  return { rows: [], rowCount: 1 };
};
const directory = { session: async (raw: string) => sessions.get(raw), pool: { query }, transaction: async (fn: any) => fn({ query }) };
const identity = { verify: async (t: string) => ({ tenant: t, generation: '1', machine: t }), sign: async (c: unknown) => JSON.stringify(c) };
const broker = new TunnelBroker(directory as any, identity as any, ['http://127.0.0.1'], 'fixture-shared-platform-session-key-0123456789');
broker.setDirectoryReady(true);
const app = new Hono();
app.all('/api/*', async c => broker.forward(c.req.raw, sessions.get('a')));
const platform = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }) as any;
broker.attach(platform);
await once(platform, 'listening');
const platformPort = platform.address().port;

// runtime side: same loop as tunnel-client.ts
const ws = new WebSocket(`ws://127.0.0.1:${platformPort}/internal/runtime/tunnel`, { headers: { authorization: 'Bearer a' }, maxPayload: FRAME_BYTES });
await once(ws, 'open');
const reqs = new Map<string, any>();
const send = (m: unknown) => ws.send(JSON.stringify(m));
ws.on('message', raw => {
  const m = JSON.parse(raw.toString());
  if (m.type === 'request') reqs.set(m.id, { frame: m, credit: 0 });
  else if (m.type === 'credit') { const r = reqs.get(m.id); r.credit++; r.wake?.(); r.wake = undefined; }
  else if (m.type === 'request-end') void (async () => {
    const r = reqs.get(m.id);
    const response = await fetch(`http://127.0.0.1:${originPort}${r.frame.path}`, { headers: r.frame.headers });
    send({ type: 'head', id: m.id, status: response.status, headers: Object.fromEntries(response.headers) });
    const reader = response.body!.getReader();
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      for (let o = 0; o < value.length; o += 65536) {
        if (r.credit <= 0) await new Promise<void>(res => { r.wake = res; });
        r.credit--; send({ type: 'chunk', id: m.id, data: Buffer.from(value.subarray(o, o + 65536)).toString('base64') });
      }
    }
    send({ type: 'end', id: m.id });
  })();
});

async function measure(url: string) {
  const t0 = Date.now(); const res = await fetch(url, { headers: { accept: 'text/event-stream', cookie: 'swarm_session=a' } });
  const head = Date.now() - t0; const arrivals: number[] = []; const dec = new TextDecoder(); let buf = '';
  const reader = res.body!.getReader();
  while (true) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); const n = buf.split('\n\n').length - 1; while (arrivals.length < n) arrivals.push(Date.now() - t0); }
  return { head_ms: head, headers: Object.fromEntries(res.headers), arrivals_ms: arrivals };
}
const direct = await measure(`http://127.0.0.1:${originPort}/api/events`);
const tunneled = await measure(`http://127.0.0.1:${platformPort}/api/events`);
console.log(JSON.stringify({ N, GAP, direct, tunneled }, null, 1));
ws.terminate(); platform.close(); origin.close(); process.exit(0);
