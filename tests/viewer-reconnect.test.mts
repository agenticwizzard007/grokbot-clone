import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { viewerRetryDelay, viewerTerminal, viewerTerminalMessage } from '../web/src/lib/viewerReconnect.ts';
import { keepViewerAlive } from '../server/src/computers/viewer-keepalive.ts';

test('retry delay grows exponentially with jitter, stays capped, and has no attempt limit', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 1000].map(n => viewerRetryDelay(n, 1)), [500, 1000, 2000, 4000, 8000, 10000, 10000, 10000]);
  for (let n = 0; n < 100; n++) {
    assert.equal(viewerRetryDelay(n, 0), viewerRetryDelay(n, 1) * 0.8);
    assert.ok(viewerRetryDelay(n) <= 10000);
  }
});
test('only auth, remote-off and asleep closes are terminal, including clean transient closes', () => {
  for (const code of [1000, 1006, 1011, 1012, 1013]) assert.equal(viewerTerminal(code), null);
  for (const code of [4401, 4403, 4404, 4410] as const) {
    assert.equal(viewerTerminal(code), code);
    assert.doesNotMatch(viewerTerminalMessage(code), /[\u2013\u2014]/);
    assert.doesNotMatch(viewerTerminalMessage(code, 'Quinn'), /[\u2013\u2014]/);
  }
});
test('a closed browser and an asleep computer read differently', () => {
  assert.match(viewerTerminalMessage(4404), /asleep/);
  assert.doesNotMatch(viewerTerminalMessage(4410), /asleep/);
  assert.equal(viewerTerminalMessage(4410, 'Quinn'), "Quinn's browser is closed to save memory. It opens again when Quinn uses it.");
  assert.equal(viewerTerminalMessage(4404, 'Quinn'), 'The computer is asleep. It wakes when Quinn uses it.');
});

for (const autoPong of [true, false]) test(`screen keepalive ${autoPong ? 'keeps an idle viewer open' : 'terminates an unresponsive viewer'}`, async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  server.on('connection', socket => keepViewerAlive(socket, 30));
  const client = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}`, { autoPong });
  let pings = 0;
  client.on('ping', () => pings++);
  try {
    await once(client, 'open');
    if (autoPong) {
      await new Promise(resolve => setTimeout(resolve, 160));
      assert.equal(client.readyState, WebSocket.OPEN);
      assert.ok(pings >= 3);
    } else {
      await once(client, 'close');
      assert.equal(pings, 1);
    }
  } finally {
    client.terminate();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
