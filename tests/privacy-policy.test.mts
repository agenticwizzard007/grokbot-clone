import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { publicConfig, publicVersion } from '../server/src/public-config.js';

test('public metadata omits an unset policy and accepts an owner-supplied HTTPS URL', () => {
  assert.deepEqual(publicConfig(''), {});
  assert.deepEqual(publicConfig('  '), {});
  assert.deepEqual(publicConfig(' https://example.test/privacy '), { privacyPolicyUrl: 'https://example.test/privacy' });
});
test('unsafe and credential-bearing policy URLs are never exposed', () => {
  for (const value of ['javascript:alert(1)', 'data:text/html,policy', 'file:///policy', '/privacy', 'http://example.test/privacy', 'https://user:password@example.test/privacy', 'not a URL']) {
    assert.deepEqual(publicConfig(value), {}, value);
  }
});

test('public version endpoint exposes only the approved URL without authentication and is not cached', async () => {
  const before = process.env.PRIVACY_POLICY_URL;
  const app = new Hono().get('/api/version', publicVersion);
  try {
    process.env.PRIVACY_POLICY_URL = 'https://example.test/privacy';
    const response = await app.request('/api/version');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json() as any).privacyPolicyUrl, 'https://example.test/privacy');
    delete process.env.PRIVACY_POLICY_URL;
    assert.equal((await (await app.request('/api/version')).json() as any).privacyPolicyUrl, undefined);
  } finally {
    if (before === undefined) delete process.env.PRIVACY_POLICY_URL; else process.env.PRIVACY_POLICY_URL = before;
  }
});
