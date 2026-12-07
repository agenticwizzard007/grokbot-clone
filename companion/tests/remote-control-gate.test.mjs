import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RemoteControlGate, nativeControlMessage } from '../swarm-companion.mjs';

test('phone control off aborts accepted work and rejects every phone RPC while allowing cleanup and agent tools', () => {
  const reports = [], gate = new RemoteControlGate(true, value => reports.push(value));
  const before = gate.commands.signal;
  gate.set(false);
  assert.equal(before.aborted, true);
  for (const method of ['input', 'click', 'type', 'key', 'open', 'open_app', 'shell', 'screenshot', 'screencast.start', 'cli.login']) {
    assert.equal(gate.permits({ method, params: { botId: '__desktop' } }), false, method);
  }
  assert.equal(gate.permits({ method: 'input', params: { botId: 'bot-viewer' } }), false);
  assert.equal(gate.permits({ method: 'shell', params: { botId: 'agent', remoteControl: true } }), false);
  assert.equal(gate.permits({ method: 'shell', params: { botId: 'agent' } }), true);
  assert.equal(gate.permits({ method: 'close', params: { botId: '__desktop' } }), true);
  assert.equal(gate.permits({ method: 'screencast.stop', params: { botId: '__desktop' } }), true);
  gate.set(false); gate.set('true');
  assert.deepEqual(reports, [false]);
  gate.set(true); assert.equal(gate.commands.signal.aborted, false);
  assert.equal(gate.permits({ method: 'click', params: { botId: '__desktop' } }), true);
});

test('the inherited native channel accepts only bounded boolean policy messages and Quit', () => {
  assert.deepEqual(nativeControlMessage('{"type":"remote-control","allowed":false}'), { type: 'remote-control', allowed: false });
  assert.deepEqual(nativeControlMessage('{"type":"prepare-quit"}'), { type: 'prepare-quit' });
  for (const message of ['{"type":"shell","command":"id"}', '{"type":"remote-control","allowed":"false"}', 'null', 'bad json', ' '.repeat(1025)]) {
    assert.equal(nativeControlMessage(message), null);
  }
});
