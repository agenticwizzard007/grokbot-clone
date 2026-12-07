#!/usr/bin/env node
// Uses the release pipeline's ASC authentication, without signing or uploading an app.
import { appleToken } from './apple-ios-build-number.mjs';
import { AppleAPI } from './apple-signing-bootstrap.mjs';
import { pathToFileURL } from 'node:url';
export async function verifyPushCapability(api) {
  const bundle = 'so.swarms.app';
  const records = await api.all(`/v1/bundleIds?filter[identifier]=${bundle}&limit=200`);
  const exact = records.filter(record => record.attributes.identifier === bundle);
  if (exact.length !== 1) throw new Error('Expected one existing iOS App ID');
  const path = `/v1/bundleIds/${encodeURIComponent(exact[0].id)}/bundleIdCapabilities`;
  const hasPush = async () => (await api.all(path)).some(row => row.attributes.capabilityType === 'PUSH_NOTIFICATIONS');
  if (await hasPush()) return { capability: 'PUSH_NOTIFICATIONS', status: 'verified', changed: false };
  await api.call('/v1/bundleIdCapabilities', 'POST', {
    type: 'bundleIdCapabilities', attributes: { capabilityType: 'PUSH_NOTIFICATIONS' },
    relationships: { bundleId: { data: { type: 'bundleIds', id: exact[0].id } } },
  });
  if (!await hasPush()) throw new Error('Push capability not confirmed after update');
  return { capability: 'PUSH_NOTIFICATIONS', status: 'verified', changed: true };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const names = ['APP_STORE_CONNECT_KEY_P8', 'APP_STORE_CONNECT_KEY_ID', 'APP_STORE_CONNECT_ISSUER_ID'];
  if (names.some(name => !env[name])) {
    console.log(JSON.stringify({ capability: 'PUSH_NOTIFICATIONS', status: 'blocked_external', blocker: 'ASC credentials unavailable' }));
    process.exitCode = env.DRY_RUN === 'true' ? 0 : 1;
  } else {
    try {
      const value = env.APP_STORE_CONNECT_KEY_P8;
      const key = value.includes('-----BEGIN') ? value : Buffer.from(value, 'base64');
      const api = new AppleAPI(() => appleToken(key, env.APP_STORE_CONNECT_KEY_ID, env.APP_STORE_CONNECT_ISSUER_ID));
      console.log(JSON.stringify(await verifyPushCapability(api)));
    } catch {
      // ASC responses can contain private App ID inventory. Return only the exact owner action.
      console.log(JSON.stringify({ capability: 'PUSH_NOTIFICATIONS', status: 'blocked_external', blocker: 'In Apple Developer > Certificates, Identifiers & Profiles > Identifiers > so.swarms.app, enable Push Notifications and save. Then regenerate the distribution profile.' }));
      process.exitCode = 1;
    }
  }
}
