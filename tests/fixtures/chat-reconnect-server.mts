// The full app server for tests/chat-reconnect-ui.mjs. The scripted model runs in the test
// process, so killing and restarting this process is a real server restart mid run.
// Only local hosts are reachable; everything else is refused.
import { mock } from 'node:test';

const realFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', async (input: any, init?: any) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
  if (url.hostname.endsWith('composio.dev')) return Response.json({ items: [], next_cursor: null });
  throw new Error(`External requests are disabled in the chat reconnect fixture: ${url.origin}`);
});
await import('../../server/src/index.js');
// Parent-process-only controls for replay/catch-up tests. No HTTP test endpoint.
const { appendRow, getBotRow } = await import('../../server/src/store.js');
const { hub } = await import('../../server/src/lib/hub.js');
process.on('message', (message: any) => {
  if (message.command !== 'routine-event') return;
  const bot = getBotRow(message.botId);
  const row = appendRow(bot.id, 'event', { type: 'event', event: 'routine-run', text: 'Running routine: Fixture check', ref: 'fixture-routine' });
  // The same durable row is intentionally delivered more than once, just like a replay.
  hub.emit(bot.user_id, { type: 'rows', botId: bot.id, generation: row.generation, rows: [row, row] });
  process.send?.({ id: message.id, row });
});
console.log('[chat-reconnect fixture] ready');
