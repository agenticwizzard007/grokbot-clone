// IMG: agent image outputs inline in the chat. Local fixtures only, no network.
import assert from 'node:assert/strict';
import { after, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerHooks } from 'node:module';
// Components import their stylesheets; server rendering here needs only the markup.
(globalThis as any).React = React; // tsx compiles test-imported TSX with the classic runtime
registerHooks({ load: (url, context, next) => url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context) });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'inline-images-'));
Object.assign(process.env, { SWARM_ROLE: 'standalone', NODE_ENV: 'test', DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'),
  SESSION_SECRET: 'inline-images-test', COMPUTER_PROVIDER: 'local', APP_URL: 'http://localhost:3000', SERVER_URL: 'http://localhost:3000',
  COMPOSIO_API_KEY: '', OPENROUTER_API_KEY: '', DIRECT_API_KEY: '', INKBOX_TUNNEL: '0' });
mock.method(globalThis, 'fetch', async () => { throw new Error('No external requests allowed'); });
const fixtures = path.resolve('tests/fixtures/inline-images');
const file = (name: string) => fs.readFileSync(path.join(fixtures, name));

const { db } = await import('../server/src/db.js');
const { createBot } = await import('../server/src/bots.js');
const { recordArtifact } = await import('../server/src/deliverables/artifacts.js');
const { imageInfo } = await import('../server/src/deliverables/images.js');
const { savedFileFor } = await import('../server/src/deliverables/saved-files.js');
const { toolMap } = await import('../server/src/agent/tools.js');
const { appendRow, listRows, getRow } = await import('../server/src/store.js');
const { deliverablesApi } = await import('../server/src/routes-deliverables.js');
const { outputImages, savedFileLine, savedFileLinksByMessage, isInlineImage, artifactDownloadUrl, artifactPreviewUrl } = await import('../web/src/lib/savedFiles.js');
const { AgentOutputImages, galleryRatio, GALLERY_LIMIT } = await import('../web/src/components/AgentOutputImages.js');
const { nameTokens, distinguishingToken, captionPieces, fitsLines, ELLIPSIS } = await import('../web/src/lib/captionText.js');
const { Hono } = await import('hono');
const app = new Hono(); app.route('/api/deliverables', deliverablesApi);
type Row = import('../server/src/types.js').Row;

const bots: Record<string, { id: string }> = {};
for (const id of ['owner', 'stranger']) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(id, `${id}@example.test`, 'Test account', Date.now());
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(`session-${id}`, id, Date.now(), Date.now() + 3600_000);
  bots[id] = createBot(id, { name: `${id} Test Bot` });
}
const job = (id: string, user = 'owner') => { db.prepare("INSERT INTO agent_jobs(id,user_id,bot_id,trigger,state,created_at) VALUES(?,?,?,'{}','completed',?)").run(id, user, bots[user].id, Date.now()); return id; };
const preview = (id: string, user: string | null, headers: Record<string, string> = {}) =>
  app.request(`/api/deliverables/artifacts/${id}/preview`, { headers: { ...(user ? { cookie: `swarm_session=session-${user}` } : {}), ...headers } });
after(() => { db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

test('IMG every inline format is recognised by its bytes, with its pixel size', () => {
  assert.deepEqual(imageInfo(file('hero.png'), 'hero.png'), { mimeType: 'image/png', width: 1200, height: 627 });
  assert.deepEqual(imageInfo(file('square.jpg'), 'square.jpeg'), { mimeType: 'image/jpeg', width: 1080, height: 1080 });
  assert.deepEqual(imageInfo(file('banner-03.webp'), 'banner-03.webp'), { mimeType: 'image/webp', width: 1200, height: 627 });
  assert.deepEqual(imageInfo(file('tall.webp'), 'tall.webp'), { mimeType: 'image/webp', width: 600, height: 2400 });
  assert.deepEqual(imageInfo(file('pulse.gif'), 'pulse.gif'), { mimeType: 'image/gif', width: 160, height: 160 });
  assert.deepEqual(imageInfo(file('logo.svg'), 'logo.svg'), { mimeType: 'image/svg+xml', width: 400, height: 400 });
  assert.deepEqual(imageInfo(file('banner-04-motion.svg'), 'banner.svg'), { mimeType: 'image/svg+xml', width: 1200, height: 627 });
  assert.deepEqual(imageInfo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" viewBox="0 0 600 200"/>'), 'a.svg'), { mimeType: 'image/svg+xml', width: 300, height: 100 });
  assert.deepEqual(imageInfo(Buffer.from('<svg width="100%" height="100%"></svg>'), 'a.svg'), { mimeType: 'image/svg+xml' }, 'no intrinsic size: the client reserves a fallback shape');
  // A mislabelled image is served with its real type; the stored type may also declare it.
  assert.equal(imageInfo(file('hero.png'), 'hero.jpg')?.mimeType, 'image/png');
  assert.equal(imageInfo(file('hero.png'), 'download', 'image/png')?.mimeType, 'image/png');
});

test('IMG files that only claim to be images, and other types, stay downloads', () => {
  assert.equal(imageInfo(Buffer.from('<html><script>alert(1)</script></html>'), 'fake.png'), null);
  assert.equal(imageInfo(Buffer.from('<html><svg></svg></html>'), 'page.svg'), null, 'svg must be the root element');
  assert.equal(imageInfo(file('logo.svg'), 'logo.txt'), null, 'svg text under a non image name is not an image');
  assert.equal(imageInfo(file('hero.png'), 'report.md', 'text/markdown'), null);
  assert.equal(imageInfo(Buffer.from('%PDF-1.7'), 'brief.pdf', 'application/pdf'), null);
  assert.equal(imageInfo(Buffer.alloc(0), 'empty.png'), null);
});

test('IMG save_file records the artifact id, type and size on the transcript row', async () => {
  const save = toolMap.get('save_file')!;
  const ctx = { userId: 'owner', botId: bots.owner.id, jobId: job('job-save'), depth: 0 } as any;
  const svg = await save.impl({ filename: 'logo.svg', content: file('logo.svg').toString('utf8') }, ctx);
  assert.equal(svg.output.split(' [')[0], 'Saved logo.svg to Artifacts.', 'the model still reads the same confirmation');
  assert.match(svg.savedFile!.artifactId!, /^artifact/);
  assert.deepEqual({ ...svg.savedFile, artifactId: undefined }, { filename: 'logo.svg', href: svg.savedFile!.href, artifactId: undefined, mimeType: 'image/svg+xml', width: 400, height: 400 });
  const notes = await save.impl({ filename: 'notes.md', content: '# Notes' }, ctx);
  assert.equal(notes.savedFile!.mimeType, 'text/markdown');
  assert.equal(notes.savedFile!.width, undefined);
  assert.equal(isInlineImage(notes.savedFile), false);
  // download_file builds its record with the same helper from the fetched bytes.
  const gif = recordArtifact({ userId: 'owner', botId: bots.owner.id, jobId: 'job-save', filename: 'pulse.gif', content: file('pulse.gif'), mimeType: 'image/gif' });
  assert.deepEqual(savedFileFor(gif, file('pulse.gif'), '#x'), { filename: 'pulse.gif', href: '#x', artifactId: gif.id, mimeType: 'image/gif', width: 160, height: 160 });
});

test('IMG rows saved before artifact ids resolve on read only when the match is unique', () => {
  const botId = bots.owner.id, jobId = job('job-legacy');
  const art = recordArtifact({ userId: 'owner', botId, jobId, filename: 'old.png', content: file('hero.png') });
  const legacy = (filename: string, j = jobId) => appendRow(botId, 'tool-call', { type: 'tool-call', callId: `c-${filename}-${j}`, name: 'save_file', label: 'Saving', status: 'done', savedFile: { filename, href: '#bot/x/reports' }, jobId: j });
  const old = legacy('old.png');
  const stored = JSON.parse((db.prepare('SELECT body FROM rows WHERE bot_id=? AND seq=?').get(botId, old.seq) as any).body);
  assert.equal(stored.savedFile.artifactId, undefined, 'history is not rewritten');
  assert.deepEqual(getRow(botId, old.seq)!.body.type === 'tool-call' && (getRow(botId, old.seq)!.body as any).savedFile,
    { filename: 'old.png', href: '#bot/x/reports', artifactId: art.id, mimeType: 'image/png', width: 1200, height: 627 });
  // Two artifacts with one name in one job are ambiguous: keep the line, guess nothing.
  recordArtifact({ userId: 'owner', botId, jobId, filename: 'twice.png', content: file('hero.png') });
  recordArtifact({ userId: 'owner', botId, jobId, filename: 'twice.png', content: file('banner-01.png') });
  const twice = legacy('twice.png');
  assert.equal((listRows(botId).find(r => r.seq === twice.seq)!.body as any).savedFile.artifactId, undefined);
  // No artifact for that job: nothing resolved, and another owner's files are never matched.
  recordArtifact({ userId: 'stranger', botId: bots.stranger.id, filename: 'theirs.png', content: file('hero.png') });
  const missing = legacy('theirs.png', job('job-empty'));
  assert.equal((getRow(botId, missing.seq)!.body as any).savedFile.artifactId, undefined);
});

test('IMG preview is owner only: owner 200 with the image type, another account 404, no session 401', async () => {
  const cases: [string, string, string][] = [['hero.png', 'image/png', 'hero.png'], ['square.jpg', 'image/jpeg', 'square.jpg'], ['banner-03.webp', 'image/webp', 'banner-03.webp'],
    ['pulse.gif', 'image/gif', 'pulse.gif'], ['logo.svg', 'image/svg+xml', 'access-logo.svg']];
  for (const [fixture, type, name] of cases) {
    const art = recordArtifact({ userId: 'owner', botId: bots.owner.id, filename: name, content: file(fixture) });
    const owner = await preview(art.id, 'owner');
    assert.equal(owner.status, 200, fixture);
    assert.equal(owner.headers.get('content-type'), type);
    assert.match(owner.headers.get('content-disposition')!, /^inline;/);
    assert.equal(owner.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(owner.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    assert.equal(owner.headers.get('cache-control'), 'private, no-cache');
    assert.ok(Buffer.from(await owner.arrayBuffer()).equals(file(fixture)));
    const other = await preview(art.id, 'stranger');
    assert.equal(other.status, 404); assert.doesNotMatch(await other.text(), /PNG|svg|GIF|JFIF|WEBP/);
    assert.equal((await preview(art.id, null)).status, 401);
    // A conditional request is still checked: another account cannot learn the file from a 304.
    const etag = owner.headers.get('etag')!;
    assert.equal((await preview(art.id, 'owner', { 'If-None-Match': etag })).status, 304);
    assert.equal((await preview(art.id, 'stranger', { 'If-None-Match': etag })).status, 404);
    assert.equal((await preview(art.id, null, { 'If-None-Match': etag })).status, 401);
  }
  assert.equal((await preview('artifact_guessed', 'owner')).status, 404);
  // The download route is unchanged: always an attachment.
  const art = recordArtifact({ userId: 'owner', botId: bots.owner.id, filename: 'dl.png', content: file('hero.png') });
  const download = await app.request(`/api/deliverables/artifacts/${art.id}/download`, { headers: { cookie: 'swarm_session=session-owner' } });
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.match(download.headers.get('content-disposition')!, /^attachment;/);
});

test('IMG non-image artifacts and fake images are never served inline', async () => {
  for (const [name, content] of [['notes.md', '# Notes'], ['page.html', '<script>alert(1)</script>'], ['fake.png', '<html><script>alert(1)</script></html>'], ['fake.svg', '<html><body>x</body></html>']]) {
    const art = recordArtifact({ userId: 'owner', botId: bots.owner.id, filename: name, content });
    assert.equal((await preview(art.id, 'owner')).status, 404, name);
  }
});

test('IMG an svg with script and onload is served sandboxed and only ever drawn through img', async () => {
  const art = recordArtifact({ userId: 'owner', botId: bots.owner.id, filename: 'unsafe.svg', content: file('unsafe.svg') });
  const response = await preview(art.id, 'owner');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/svg+xml');
  assert.match(response.headers.get('content-security-policy')!, /\bsandbox\b/);
  assert.match(response.headers.get('content-security-policy')!, /default-src 'none'/);
  assert.doesNotMatch(response.headers.get('content-security-policy')!, /script-src|allow-scripts/);
  const html = renderToStaticMarkup(React.createElement(AgentOutputImages, { images: [{ seq: 1, artifactId: art.id, filename: 'unsafe.svg', mimeType: 'image/svg+xml', width: 320, height: 200 }] }));
  assert.match(html, new RegExp(`<img src="/api/deliverables/artifacts/${art.id}/preview"`));
  assert.doesNotMatch(html, /onload|<script|<object|<iframe|<embed|Script and onload/);
});

const rowOf = (seq: number, body: Row['body']): Row => ({ botId: 'b', generation: 1, seq, updatedSeq: seq, createdAt: seq, kind: body.type as Row['kind'], body });
const saved = (seq: number, filename: string, extra: Record<string, unknown> = {}, name = 'save_file') =>
  rowOf(seq, { type: 'tool-call', callId: `c${seq}`, name, label: 'Saving', status: 'done', jobId: 'j', savedFile: { filename, href: '#bot/qa-temp-1~0123456789abc/reports', ...extra } });

test('IMG client: images become inline outputs, other files keep their line, and repeated links stay scoped', () => {
  const rows = [
    saved(1, 'hero.png', { artifactId: 'artifact_a', mimeType: 'image/png', width: 1200, height: 627 }, 'download_file'),
    saved(2, 'notes.md', { artifactId: 'artifact_b', mimeType: 'text/markdown' }),
    saved(3, 'logo.svg', { artifactId: 'artifact_c', mimeType: 'image/svg+xml' }),
    saved(4, 'hero.png', { artifactId: 'artifact_a', mimeType: 'image/png', width: 1200, height: 627 }, 'download_file'),
    saved(5, 'legacy.png'),
    saved(6, 'evil.svg', { artifactId: '../../etc', mimeType: 'image/svg+xml' }),
    saved(7, 'page.html', { artifactId: 'artifact_d', mimeType: 'text/html' }),
    rowOf(8, { type: 'message', role: 'assistant', text: 'Done', jobId: 'j' }),
  ];
  assert.deepEqual(outputImages(rows).map(i => i.filename), ['hero.png', 'logo.svg'], 'deduplicated, run order, only safe ids');
  assert.deepEqual(outputImages(rows)[1], { seq: 3, artifactId: 'artifact_c', filename: 'logo.svg', mimeType: 'image/svg+xml' });
  assert.deepEqual(rows.map(r => savedFileLine(r.body)?.filename).filter(Boolean), ['notes.md', 'legacy.png', 'evil.svg', 'page.html']);
  assert.equal(savedFileLine(saved(9, 'x.png', { artifactId: 'artifact_x', mimeType: 'image/png' }).body), undefined, 'no redundant line for an inline image');
  assert.equal(outputImages([{ ...rows[0], body: { ...rows[0].body, status: 'running' } as Row['body'] }]).length, 0);
  // Only a shown line suppresses the reply's repeated link.
  assert.deepEqual([...savedFileLinksByMessage([rows[0], rows[7]])], []);
  assert.deepEqual([...savedFileLinksByMessage([rows[1], rows[7]])], [[8, ['#bot/qa-temp-1~0123456789abc/reports']]]);
  assert.equal(artifactPreviewUrl('a b'), '/api/deliverables/artifacts/a%20b/preview');
  assert.equal(artifactDownloadUrl('artifact_a'), '/api/deliverables/artifacts/artifact_a/download');
});

test('IMG client: each format renders through img with lazy loading, a reserved shape and a download link', () => {
  const formats = [['a.png', 'image/png'], ['b.jpg', 'image/jpeg'], ['c.webp', 'image/webp'], ['d.gif', 'image/gif'], ['e.svg', 'image/svg+xml']];
  for (const [filename, mimeType] of formats) {
    const html = renderToStaticMarkup(React.createElement(AgentOutputImages, { images: [{ seq: 1, artifactId: `artifact_${filename[0]}`, filename, mimeType, width: 800, height: 400 }] }));
    assert.match(html, new RegExp(`<img src="/api/deliverables/artifacts/artifact_${filename[0]}/preview" alt="${filename}" width="800" height="400" loading="lazy" decoding="async"`));
    assert.match(html, /class="output-image__frame" style="aspect-ratio:800 \/ 400"/);
    assert.match(html, new RegExp(`<a class="output-image__download" href="/api/deliverables/artifacts/artifact_${filename[0]}/download" download="${filename.replace('.', '\\.')}" aria-label="Download ${filename.replace('.', '\\.')}"`));
    assert.match(html, new RegExp(`aria-label="Open image ${filename.replace('.', '\\.')}"`));
    assert.doesNotMatch(html, /is-gallery/);
  }
  const unsized = renderToStaticMarkup(React.createElement(AgentOutputImages, { images: [{ seq: 1, artifactId: 'artifact_u', filename: 'u.svg', mimeType: 'image/svg+xml' }] }));
  assert.match(unsized, /style="aspect-ratio:1.3333333333333333"/, 'unknown size reserves a 4:3 frame');
});

test('IMG client: several images form a tidy gallery with one frame shape and a bounded first view', () => {
  const banner = (n: number, w = 1200, h = 627) => ({ seq: n, artifactId: `artifact_${n}`, filename: `banner-${n}.png`, mimeType: 'image/png', width: w, height: h });
  assert.equal(galleryRatio([banner(1), banner(2), banner(3)]), 1200 / 627, 'shared shape is kept');
  assert.equal(galleryRatio([banner(1), banner(2, 600, 2400)]), 4 / 3, 'mixed shapes use 4:3');
  assert.equal(galleryRatio([banner(1, 3000, 300), banner(2, 3000, 300)]), 2.4, 'very wide is bounded');
  assert.equal(galleryRatio([banner(1, 300, 3000), banner(2, 300, 3000)]), 0.75, 'very tall is bounded');
  const html = renderToStaticMarkup(React.createElement(AgentOutputImages, { images: [banner(1), banner(2), banner(3)] }));
  assert.match(html, /class="output-images is-gallery" data-count="3"/);
  assert.equal(html.match(/<figure/g)!.length, 3);
  assert.equal(html.match(/aspect-ratio:1.9138755980861244/g)!.length, 3);
  const many = renderToStaticMarkup(React.createElement(AgentOutputImages, { images: Array.from({ length: 9 }, (_, i) => banner(i + 1)) }));
  assert.equal(many.match(/<figure/g)!.length, GALLERY_LIMIT);
  assert.match(many, /Show all 9 images/);
  assert.equal(renderToStaticMarkup(React.createElement(AgentOutputImages, { images: [] })), '');
});

test('IMG captions break only after separators and keep the start, the distinguishing part and the extension', () => {
  const measure = (text: string) => text.length * 7;
  const names = [1, 2, 3].map(n => `2026-12-04_banner-0${n}_launch_1200x627_v2.png`);
  assert.deepEqual(nameTokens(names[0]), ['2026-', '12-', '04_', 'banner-', '01_', 'launch_', '1200x627_', 'v2.png']);
  assert.deepEqual(nameTokens('report.final.webp'), ['report.', 'final.webp'], 'the extension stays with its word');
  assert.equal(distinguishingToken(names[0], names), 4);
  assert.equal(distinguishingToken('logo.svg', ['logo.svg']), undefined);
  // Wide enough: the whole name, in two lines, no word split.
  const whole = captionPieces(names[0], names, 210, measure)!;
  assert.deepEqual(whole, nameTokens(names[0]));
  // 390 gallery cell (about 16 characters a line): shortened in the middle, banner-01 and the extension kept.
  for (const name of names) {
    const pieces = captionPieces(name, names, 115, measure)!;
    const text = pieces.join('');
    assert.ok(fitsLines(pieces, 115, measure), text);
    assert.ok(text.startsWith('2026-'), text);
    assert.ok(text.includes(`banner-0${name[19]}_`), `${text} keeps the distinguishing part`);
    assert.ok(text.endsWith('v2.png'), text);
    assert.ok(pieces.includes(ELLIPSIS), text);
    assert.ok(pieces.every(piece => piece === ELLIPSIS || nameTokens(name).includes(piece)), 'only whole pieces');
  }
  // A single image keeps its start and end.
  const single = captionPieces('a-very-long-generated-file-name-for-the-hero-image.png', [], 100, measure)!;
  assert.ok(single.join('').startsWith('a-') && single.join('').endsWith('image.png'));
  // Nothing fits: the stylesheet clamps the full name.
  assert.equal(captionPieces('averyveryverylongsinglewordname.png', [], 60, measure), undefined);
  // Server rendering shows the full name with break points after separators only.
  const html = renderToStaticMarkup(React.createElement(AgentOutputImages, { images: [{ seq: 1, artifactId: 'artifact_w', filename: names[1], mimeType: 'image/png', width: 1200, height: 627 }] }));
  assert.match(html, /title="2026-12-04_banner-02_launch_1200x627_v2.png">2026-<wbr\/>12-<wbr\/>04_<wbr\/>banner-<wbr\/>02_<wbr\/>launch_<wbr\/>1200x627_<wbr\/>v2.png<\/span>/);
});
