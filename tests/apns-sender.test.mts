import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { APNsSender, installAPNsSender } from '../server/src/push/apns.js';
import { activePushSender, pushMessageFor } from '../server/src/push/sender.js';
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const credentials = { key, keyId: 'TESTKEY001', teamId: 'TESTTEAM01', topic: 'example.test' };
const device = { id: 'test-device', userId: 'test-user', token: 'ab'.repeat(32), platform: 'ios' as const, environment: 'production' as const, createdAt: 0 };
const message = pushMessageFor({ id: 'question:bot_test:1', botId: 'bot_test', botName: 'Test', type: 'question', title: 'Test only', createdAt: 1 });
function transport(status: number, reason = '', failure?: 'connect' | 'stream' | 'timeout') {
  const calls: { endpoint: string; options: any; headers?: any; payload?: string }[] = [];
  const connect = (endpoint: string, options: any) => {
    const call = { endpoint, options } as typeof calls[number]; calls.push(call);
    const client = new EventEmitter() as any;
    client.destroy = () => {};
    client.request = (headers: any) => {
      call.headers = headers;
      const request = new EventEmitter() as any;
      request.setEncoding = () => {};
      request.end = (payload: string) => {
        call.payload = payload;
        queueMicrotask(() => {
          if (failure === 'stream') { request.emit('error', new Error('lost response')); return; }
          if (failure === 'timeout') return;
          request.emit('response', { ':status': status });
          request.emit('data', JSON.stringify({ reason }));
          request.emit('end');
        });
      };
      return request;
    };
    queueMicrotask(() => failure === 'connect' ? client.emit('error', new Error('unreachable')) : client.emit('connect'));
    return client;
  };
  return { connect: connect as any, calls };
}
test('real ES256 signature, endpoint isolation, alert headers, raw/base64 key and 50 minute refresh', async () => {
  const wire = transport(200); let now = 1_000_000;
  const sender = new APNsSender({ ...credentials, key: Buffer.from(key).toString('base64') }, { ...wire, now: () => now });
  assert.equal(await sender.send(device, message), 'sent');
  const first = wire.calls[0];
  assert.equal(first.endpoint, 'https://api.push.apple.com');
  assert.equal(first.options.rejectUnauthorized, true);
  assert.equal(first.headers['apns-topic'], credentials.topic);
  assert.equal(first.headers['apns-collapse-id'], message.collapseId);
  assert.equal(first.headers['apns-expiration'], '0');
  assert.equal(first.headers['apns-push-type'], 'alert');
  assert.deepEqual(JSON.parse(first.payload!), message.payload);
  const token = first.headers.authorization.slice(7), parts = token.split('.');
  assert(verify('sha256', Buffer.from(parts.slice(0, 2).join('.')), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url')));
  assert.deepEqual(JSON.parse(Buffer.from(parts[1], 'base64url').toString()), { iss: 'TESTTEAM01', iat: 1000 });
  now += 49 * 60_000;
  await sender.send({ ...device, environment: 'sandbox' }, message);
  assert.equal(wire.calls[1].endpoint, 'https://api.sandbox.push.apple.com');
  assert.equal(wire.calls[1].headers.authorization, first.headers.authorization);
  now += 60_000; await sender.send(device, message);
  assert.notEqual(wire.calls[2].headers.authorization, first.headers.authorization);
});
for (const [status, reason, expected] of [[410, '', 'gone'], [400, 'BadDeviceToken', 'gone'], [400, 'Unregistered', 'gone'], [429, '', 'retry'], [503, '', 'retry'], [403, 'InvalidProviderToken', 'rejected'], [400, 'BadTopic', 'rejected']] as const) {
  test(`APNs ${status} ${reason} maps to ${expected}`, async () => {
    const wire = transport(status, reason);
    assert.equal(await new APNsSender(credentials, wire).send(device, message), expected);
    assert.equal(wire.calls.length, 1, 'transport never retries an uncertain request');
  });
}
for (const [failure, expected] of [['connect', 'retry'], ['stream', 'uncertain'], ['timeout', 'uncertain']] as const) {
  test(`${failure} is ${expected}`, async () => assert.equal(await new APNsSender(credentials, { ...transport(0, '', failure), timeoutMs: 15 }).send(device, message), expected));
}
test('startup validates all credentials and never leaves a fake sender installed', () => {
  assert.equal(installAPNsSender({}).ready, false); assert.equal(activePushSender(), null);
  assert.equal(installAPNsSender({ APNS_KEY_P8: 'invalid', APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T', APNS_TOPIC: 'test' }).blocker, 'invalid_apns_configuration');
  assert.equal(installAPNsSender({ APNS_KEY_P8: key, APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T', APNS_TOPIC: 'test' }).ready, true);
  assert.equal(activePushSender()?.name, 'apns');
  installAPNsSender({});
});
