import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Hono } from 'hono';
import { macDownloadRoutes } from '../server/src/downloads.js';
import { spaFallback } from '../server/src/lib/spa-fallback.js';
import { macReleaseKind } from '../web/src/lib/macRelease.js';
import { MAC_RELEASE_API } from '../web/src/lib/macRelease.js';
process.env.SESSION_SECRET = 'mac-download-test';
const { connectSources, requestBoundary, securityHeaders, withHeadSupport } = await import('../server/src/security/request.js');

it('public Mac GET and HEAD redirects precede protected routes and SPA fallback', async () => {
  const app = new Hono();
  app.use('*', securityHeaders);
  app.route('/download', macDownloadRoutes());
  // The platform origin boundary and protected API apply after public downloads.
  app.use('*', requestBoundary);
  app.get('/api/*', c => c.json({ error: 'Unauthenticated.' }, 401));
  app.get('*', spaFallback(() => '<title>App shell</title>'));
  for (const method of ['GET', 'HEAD']) for (const [path, asset] of [
    ['/download/mac', 'Swarm-macOS.dmg'], ['/download/mac/checksums', 'SHA256SUMS'],
  ]) {
    const response = await withHeadSupport(app.fetch)(new Request(`http://localhost${path}`, {
      method, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    }));
    assert.equal(response.status, 302, `${method} ${path}`);
    assert.equal(response.headers.get('location'), `https://github.com/agenticwizzard007/grokbot-clone/releases/download/mac-latest/${asset}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-length'), '0');
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(await response.text(), '');
    const direct = await app.request(path, { method });
    assert.equal(direct.status, 302, 'platform Hono handler also supports HEAD without the node wrapper');
    assert.equal(direct.headers.get('location'), response.headers.get('location'));
    assert.equal(await direct.text(), '');
  }
  assert.equal((await app.request('/api/bots')).status, 401, 'protected APIs remain protected');
  assert.equal((await app.request('/download/unknown')).status, 404);
  const query = await app.request('/download/mac?repo=other/repo&tag=other&token=ignored');
  assert.equal(query.headers.get('location'), 'https://github.com/agenticwizzard007/grokbot-clone/releases/download/mac-latest/Swarm-macOS.dmg');
});

it('Mac redirects support a configured public repository and release tag', async t => {
  const previousRepo = process.env.SWARM_MAC_RELEASE_REPO, previousTag = process.env.SWARM_MAC_RELEASE_TAG;
  t.after(() => {
    if (previousRepo === undefined) delete process.env.SWARM_MAC_RELEASE_REPO; else process.env.SWARM_MAC_RELEASE_REPO = previousRepo;
    if (previousTag === undefined) delete process.env.SWARM_MAC_RELEASE_TAG; else process.env.SWARM_MAC_RELEASE_TAG = previousTag;
  });
  process.env.SWARM_MAC_RELEASE_REPO = 'swarm-public/desktop';
  process.env.SWARM_MAC_RELEASE_TAG = 'mac/v2.0.0';
  const routes = macDownloadRoutes();
  for (const [path, asset] of [['/mac', 'Swarm-macOS.dmg'], ['/mac/checksums', 'SHA256SUMS']]) {
    const response = await routes.request(path);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), `https://github.com/swarm-public/desktop/releases/download/mac%2Fv2.0.0/${asset}`);
  }
  process.env.SWARM_MAC_RELEASE_REPO = 'https://other.example/repo';
  assert.throws(macDownloadRoutes, /owner\/repository/);
  process.env.SWARM_MAC_RELEASE_REPO = 'swarm-public/desktop';
  process.env.SWARM_MAC_RELEASE_TAG = '..';
  assert.throws(macDownloadRoutes, /release tag/);
});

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
