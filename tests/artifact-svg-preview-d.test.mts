// SVG artifacts: stored type, preview headers and legacy application/octet-stream rows. Local only, no network.
import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-svg-'));
Object.assign(process.env, { SWARM_ROLE: 'standalone', NODE_ENV: 'test', DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'),
  SESSION_SECRET: 'artifact-svg-test', COMPUTER_PROVIDER: 'local', APP_URL: 'http://localhost:3000', SERVER_URL: 'http://localhost:3000',
  COMPOSIO_API_KEY: '', OPENROUTER_API_KEY: '', DIRECT_API_KEY: '', INKBOX_TUNNEL: '0' });
mock.method(globalThis, 'fetch', async () => { throw new Error('No external requests allowed'); });

const { db } = await import('../server/src/db.js');
const { recordArtifact, storedMime } = await import('../server/src/deliverables/artifacts.js');
const { deliverablesApi } = await import('../server/src/routes-deliverables.js');
const { isPreviewableImage } = await import('../web/src/artifacts/presentation.js');
const { Hono } = await import('hono');
const app = new Hono(); app.route('/api/deliverables', deliverablesApi);
for (const id of ['owner', 'teammate', 'stranger']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@example.test`, id, Date.now());
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES(?,?,?,?,?)').run(`bot_${id}`, id, `${id} Bot`, Date.now(), Date.now());
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(`session-${id}`, id, Date.now(), Date.now() + 3600000);
}
after(() => { db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="#2a7"/></svg>';
const MALICIOUS = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" onload="window.top.__pwned=1"><script>window.top.__pwned=1;fetch("/x")</script><circle cx="50" cy="50" r="40"/></svg>';
const get = (user: string | null, url: string) => app.request(`/api/deliverables${url}`, { headers: user ? { cookie: `swarm_session=session-${user}` } : {} });
const post = (user: string, url: string, body: unknown) => app.request(`/api/deliverables${url}`, { method: 'POST', headers: { cookie: `swarm_session=session-${user}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const storedRow = (id: string) => (db.prepare('SELECT mime_type FROM output_artifacts WHERE id=?').get(id) as { mime_type: string }).mime_type;
const CSP = /^default-src 'none'; style-src 'unsafe-inline'(; sandbox)?$/;

function assertSvgPreview(response: Response, body: string, content: string) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/svg+xml');
  assert.match(response.headers.get('content-security-policy')!, CSP);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-disposition')!, /^inline;/);
  assert.equal(body, content);
}

test('SVG mime inference: .svg is image/svg+xml, generic or xml declared types give way to it', () => {
  assert.equal(storedMime('logo.svg'), 'image/svg+xml');
  assert.equal(storedMime('LOGO.SVG', null), 'image/svg+xml');
  for (const declared of ['application/octet-stream', 'binary/octet-stream', 'text/xml', 'application/xml', 'text/plain', 'not a type'])
    assert.equal(storedMime('logo.svg', declared), 'image/svg+xml', declared);
  assert.equal(storedMime('logo.svg', 'image/svg+xml'), 'image/svg+xml');
  // Specific declared types are kept, and unknown names stay generic.
  assert.equal(storedMime('photo.jpg', 'image/png'), 'image/png');
  assert.equal(storedMime('notes.txt', 'text/plain'), 'text/plain');
  assert.equal(storedMime('blob.bin', 'application/octet-stream'), 'application/octet-stream');
  assert.equal(storedMime('blob.bin'), 'application/octet-stream');
  // The client treats svg like the other image types, also for legacy octet-stream rows.
  assert.equal(isPreviewableImage('logo.svg', 'application/octet-stream'), true);
  assert.equal(isPreviewableImage('download', 'image/svg+xml'), true);
  assert.equal(isPreviewableImage('notes.md', 'text/markdown'), false);
});

test('SVG saved with a generic declared type is stored and listed as image/svg+xml', async () => {
  const fetched = recordArtifact({ userId: 'owner', botId: 'bot_owner', filename: 'fetched.svg', content: SVG, mimeType: 'application/octet-stream' });
  const saved = recordArtifact({ userId: 'owner', botId: 'bot_owner', filename: 'saved.svg', content: SVG.replace('#2a7', '#a27') });
  for (const artifact of [fetched, saved]) {
    assert.equal(artifact.mimeType, 'image/svg+xml');
    assert.equal(storedRow(artifact.id), 'image/svg+xml');
  }
  const library = await (await get('owner', '/library')).json();
  assert.equal(library.artifacts.find((a: any) => a.id === fetched.id).mimeType, 'image/svg+xml');
});

test('SVG preview responds image/svg+xml with a restrictive CSP and nosniff; the download stays an attachment', async () => {
  const artifact = recordArtifact({ userId: 'owner', botId: 'bot_owner', filename: 'chart.svg', content: SVG });
  const response = await get('owner', `/artifacts/${artifact.id}/preview`);
  assertSvgPreview(response, await response.text(), SVG);
  // A script carrying svg is still only ever an image with scripts blocked by policy.
  const malicious = recordArtifact({ userId: 'owner', botId: 'bot_owner', filename: 'malicious.svg', content: MALICIOUS });
  const bad = await get('owner', `/artifacts/${malicious.id}/preview`);
  assertSvgPreview(bad, await bad.text(), MALICIOUS);
  assert.doesNotMatch(bad.headers.get('content-security-policy')!, /script-src|unsafe-eval/);
  const download = await get('owner', `/artifacts/${artifact.id}/download`);
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.match(download.headers.get('content-disposition')!, /^attachment;/);
  // Svg text under a non image name, or html under an svg name, is never served inline.
  const renamed = recordArtifact({ userId: 'owner', botId: 'bot_owner', filename: 'chart.txt', content: SVG });
  assert.equal((await get('owner', `/artifacts/${renamed.id}/preview`)).status, 404);
  const fake = recordArtifact({ userId: 'owner', botId: 'bot_owner', filename: 'fake.svg', content: '<html><body><script>1</script></body></html>' });
  assert.equal((await get('owner', `/artifacts/${fake.id}/preview`)).status, 404);
});

test('SVG legacy rows stored as application/octet-stream read and preview as svg', async () => {
  const artifact = recordArtifact({ userId: 'owner', botId: 'bot_owner', filename: 'legacy.svg', content: SVG.replace('120', '121') });
  db.prepare("UPDATE output_artifacts SET mime_type='application/octet-stream' WHERE id=?").run(artifact.id);
  assert.equal(storedRow(artifact.id), 'application/octet-stream', 'history is not rewritten');
  const detail = await (await get('owner', `/artifacts/${artifact.id}`)).json();
  assert.equal(detail.artifact.mimeType, 'image/svg+xml');
  const library = await (await get('owner', '/library')).json();
  assert.equal(library.artifacts.find((a: any) => a.id === artifact.id).mimeType, 'image/svg+xml');
  const response = await get('owner', `/artifacts/${artifact.id}/preview`);
  assertSvgPreview(response, await response.text(), SVG.replace('120', '121'));
  // A legacy octet-stream row without an image name stays a download.
  const other = recordArtifact({ userId: 'owner', botId: 'bot_owner', filename: 'legacy.bin', content: SVG });
  assert.equal(other.mimeType, 'application/octet-stream');
  assert.equal((await get('owner', `/artifacts/${other.id}/preview`)).status, 404);
});

test('SVG preview follows artifact access: shared teammate 200, stranger 404, no session 401, removed access 404', async () => {
  const artifact = recordArtifact({ userId: 'owner', botId: 'bot_owner', filename: 'team.svg', content: SVG.replace('#2a7', '#27a') });
  const url = `/artifacts/${artifact.id}/preview`;
  assert.equal((await get('teammate', url)).status, 404);
  assert.equal((await post('owner', `/artifacts/${artifact.id}/members`, { email: 'teammate@example.test', role: 'viewer' })).status, 200);
  const shared = await get('teammate', url);
  assertSvgPreview(shared, await shared.text(), SVG.replace('#2a7', '#27a'));
  const stranger = await get('stranger', url);
  assert.equal(stranger.status, 404); assert.doesNotMatch(await stranger.text(), /<svg/);
  assert.equal((await get(null, url)).status, 401);
  assert.equal((await post('owner', `/artifacts/${artifact.id}/members`, { email: 'teammate@example.test', role: 'remove' })).status, 200);
  assert.equal((await get('teammate', url)).status, 404);
});
