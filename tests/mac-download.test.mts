import assert from 'node:assert/strict';
import { it } from 'node:test';
import { macReleaseKind } from '../web/src/lib/macRelease.js';
import { MAC_RELEASE_API } from '../web/src/lib/macRelease.js';
process.env.SESSION_SECRET = 'mac-download-test';
const { connectSources } = await import('../server/src/security/request.js');

const release = (name: string, assets: string[]) => ({
  tag_name: 'mac-latest', draft: false, name,
  assets: assets.map(name => ({ name, state: 'uploaded' })),
});
const unsigned = release('Swarm for Mac 1.0.0 (88), unsigned fallback', ['Swarm-macOS.dmg', 'release-manifest.json']);
const signed = release('Swarm for Mac 1.0.0 (89)', ['Swarm-macOS.dmg', 'release-manifest.json', 'appcast.xml']);

it('production CSP permits only the public Mac release path on GitHub', () => {
  assert.ok(connectSources().includes(MAC_RELEASE_API));
  assert.ok(!connectSources().includes('https://api.github.com'));
  assert.ok(!connectSources().includes('https:'));
});

it('mac-3: identifies both current and legacy unsigned public releases', () => {
  assert.equal(macReleaseKind(unsigned), 'unsigned');
  assert.equal(macReleaseKind({ ...unsigned, name: 'Swarm for Mac 1.0.0 (87), unsigned test build' }), 'unsigned');
});
it('mac-4: changes installation guidance when the public release becomes signed', () => {
  assert.equal(macReleaseKind(unsigned), 'unsigned');
  assert.equal(macReleaseKind(signed), 'signed');
});
it('never guesses unsigned or signed during publication, missing assets or metadata failure', () => {
  for (const value of [null, {}, { message: 'API rate limit exceeded' }, { ...signed, draft: true },
    { ...signed, tag_name: 'mac-v1.0.0-89' }, { ...signed, assets: unsigned.assets },
    { ...unsigned, assets: signed.assets }, { ...signed, assets: signed.assets.map(asset => ({ ...asset, state: 'new' })) }]) {
    assert.equal(macReleaseKind(value), 'unknown');
  }
});
