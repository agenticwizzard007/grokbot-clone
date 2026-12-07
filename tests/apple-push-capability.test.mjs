import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyPushCapability } from '../scripts/apple-push-capability.mjs';
for (const enabled of [true, false]) test(`existing capability ${enabled}: read back without creating an App ID`, async () => {
  let present = enabled, mutations = 0;
  const api = {
    async all(path) { return path.includes('?') ? [{ id: 'test-bundle', attributes: { identifier: 'so.swarms.app' } }] : present ? [{ attributes: { capabilityType: 'PUSH_NOTIFICATIONS' } }] : []; },
    async call(path, method, body) { assert.equal(path, '/v1/bundleIdCapabilities'); assert.equal(method, 'POST'); assert.equal(body.attributes.capabilityType, 'PUSH_NOTIFICATIONS'); present = true; mutations++; },
  };
  assert.deepEqual(await verifyPushCapability(api), { capability: 'PUSH_NOTIFICATIONS', status: 'verified', changed: !enabled });
  assert.equal(mutations, enabled ? 0 : 1);
});
test('no invented App ID', async () => assert.rejects(verifyPushCapability({ all: async () => [] }), /existing iOS App ID/));
