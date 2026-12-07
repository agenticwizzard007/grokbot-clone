// Installability: a real web manifest, linked icons, and no SPA HTML for missing static files.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'web-manifest-'));
Object.assign(process.env, { DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 'web-manifest-fixture', COMPUTER_PROVIDER: 'local' });
const { Hono } = await import('hono');
const { serveStatic } = await import('@hono/node-server/serve-static');
const { spaFallback, isMissingStaticFile } = await import('../server/src/lib/spa-fallback.ts');
const { contentSecurityPolicy, securityHeaders } = await import('../server/src/security/request.ts');

const pngSize = (file: string) => { const data = fs.readFileSync(file); assert.equal(data.subarray(1, 4).toString(), 'PNG'); return [data.readUInt32BE(16), data.readUInt32BE(20)]; };
const publicFile = (src: string) => path.join(root, 'web/public', src.replace(/^\//, ''));

test('the manifest names the app, opens standalone at the root, and lists 192 and 512 icons that exist', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'web/public/manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.name, 'Swarm');
  assert.equal(manifest.short_name, 'Swarm');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.match(manifest.theme_color, /^#[0-9A-F]{6}$/i);
  assert.match(manifest.background_color, /^#[0-9A-F]{6}$/i);
  for (const size of [192, 512]) {
    const icon = manifest.icons.find((item: { sizes: string; purpose?: string }) => item.sizes === `${size}x${size}` && item.purpose !== 'maskable');
    assert.ok(icon, `${size} icon is listed`);
    assert.equal(icon.type, 'image/png');
    assert.deepEqual(pngSize(publicFile(icon.src)), [size, size]);
  }
});

test('index.html links the manifest, the apple touch icon and the home screen meta tags', () => {
  const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
  assert.match(html, /<link rel="manifest" href="\/manifest.webmanifest" \/>/);
  const touch = html.match(/<link rel="apple-touch-icon" href="([^"]+)" \/>/);
  assert.ok(touch, 'apple-touch-icon is linked');
  assert.deepEqual(pngSize(publicFile(touch[1])), [180, 180]);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes" \/>/);
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="Swarm" \/>/);
  assert.doesNotMatch(html, /serviceWorker/);
});

test('the server serves the manifest with its content type and the page CSP allows it', async () => {
  const dist = fs.mkdtempSync(path.join(temp, 'dist-'));
  fs.copyFileSync(path.join(root, 'web/public/manifest.webmanifest'), path.join(dist, 'manifest.webmanifest'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>Swarm</title>');
  const app = new Hono();
  app.use('*', securityHeaders);
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), dist) }));
  app.get('*', spaFallback(() => fs.readFileSync(path.join(dist, 'index.html'), 'utf8')));
  const manifest = await app.request('/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get('content-type'), 'application/manifest+json');
  assert.equal(JSON.parse(await manifest.text()).name, 'Swarm');
  const page = await app.request('/');
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(page.headers.get('content-security-policy') ?? '', /manifest-src 'self'/);
  assert.match(contentSecurityPolicy(), /manifest-src 'self'/);
  for (const route of ['/settings', '/join/FIXTURE', '/artifacts/fixture_1']) {
    const response = await app.request(route);
    assert.equal(response.status, 200, route);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/, route);
  }
  for (const missing of ['/missing.webmanifest', '/assets/missing-abc12345.js', '/icon-missing.png', '/fonts/missing.woff2']) {
    const response = await app.request(missing);
    assert.equal(response.status, 404, missing);
    assert.doesNotMatch(response.headers.get('content-type') ?? '', /text\/html/, missing);
  }
  assert.equal(isMissingStaticFile('/settings'), false);
});

test('web-8: unknown documents return a useful 404 without breaking recognized deep links', async () => {
  const app = new Hono();
  app.get('*', spaFallback(() => '<title>App shell</title>'));
  for (const route of ['/', '/?signed_in=1', '/signin', '/signin/', '/settings?section=keys', '/link?code=ABC', '/join/FIXTURE', '/join/encoded%20invite', '/artifacts/artifact_ABC-123/']) {
    const response = await app.request(route);
    assert.equal(response.status, 200, route);
    assert.match(await response.text(), /App shell/);
  }
  for (const route of ['/unknown', '/settings/unknown', '/artifacts', '/artifacts/a/extra', '/link/extra', '/join/', '/private-internal-path']) {
    const response = await app.request(route);
    assert.equal(response.status, 404, route);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const html = await response.text();
    assert.match(html, /<h1>Page not found<\/h1>/);
    assert.match(html, /href="\/"/);
    assert.doesNotMatch(html, /App shell|private-internal-path/);
  }
});
