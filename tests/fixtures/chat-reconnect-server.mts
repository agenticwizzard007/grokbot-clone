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
console.log('[chat-reconnect fixture] ready');
