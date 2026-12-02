import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import { seedDashboard } from '../fixtures/dashboard.seed.mts';
import type { GalleryPage, OutputGalleryRequest } from '../../server/src/ui-config/gallery.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-output-gallery-'));
const files = path.join(temp, 'files');
Object.assign(process.env, {
  NODE_ENV: 'test', DB_PATH: path.join(temp, 'gallery.db'), FILES_DIR: files,
  CLI_PROFILES_DIR: path.join(temp, 'profiles'), SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  SESSION_SECRET: 'test-gallery', COMPUTER_PROVIDER: 'local', UI_CUSTOMIZATION: 'on', HANDOFFS_DISABLED: '0',
});
const { users: [owner, other], at } = await seedDashboard();
const { db } = await import('../../server/src/db.js');
const { initUiPreferences } = await import('../../server/src/ui/db.js');
const { saveOutput } = await import('../../server/src/handoffs/outputs.js');
const { recordArtifact } = await import('../../server/src/deliverables/artifacts.js');
const { createOutputGalleryApi } = await import('../../server/src/ui/output-gallery-routes.js');
const { galleryOptionsSchema } = await import('../../server/src/ui-config/gallery.js');
initUiPreferences(db);
after(() => { db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const api = new Hono().route('/api/ui/gallery', createOutputGalleryApi());
const cookie = (user: typeof owner | typeof other) => ({ cookie: `swarm_session=${user.token}` });
const base = 'http://localhost/api/ui/gallery';
const post = (body: unknown, user?: typeof owner | typeof other) => api.request(base, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(user ? cookie(user) : {}) }, body: JSON.stringify(body),
});
const read = async (body: OutputGalleryRequest) => {
  const res = await post(body, owner);
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as GalleryPage;
};
const get = (url: string, user?: typeof owner | typeof other) => api.request(`http://localhost${url}`, { headers: user ? cookie(user) : {} });
const bot = (index: number) => `${owner.id}-bot-${index}`;
const foreignBot = `${other.id}-bot-0`;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZkAAAAASUVORK5CYII=', 'base64');
function file(botId: string, filename: string, options: { jobId?: string; content?: string | Buffer; userId?: string } = {}) {
  return recordArtifact({ userId: options.userId ?? owner.id, botId, filename, jobId: options.jobId, content: options.content ?? png });
}
const dateArtifact = (id: string, date: number) => db.prepare('UPDATE output_artifacts SET created_at=? WHERE id=?').run(date, id);

test('scope, date and real strategy text filter before paging, including tied timestamps', async () => {
  const oldest = file(bot(0), 'old-launch-banner.png');
  dateArtifact(oldest.id, at - 32 * 86_400_000);
  for (let index = 0; index < 18; index++) {
    const image = file(bot(index % 2), `linkedin-launch-banner-${index}.png`);
    dateArtifact(image.id, at - 1000);
  }
  const art = file(bot(0), 'background.png', { jobId: `${owner.id}-job-0` });
  const output = saveOutput({
    userId: owner.id, botId: bot(0), jobId: `${owner.id}-job-0`, final: true,
    body: 'Design review complete.', declared: { title: 'Launch campaign', summary: 'Brand identity review',
      dataParts: [{ name: 'Content Strategy', json: { strategy: 'LinkedIn launch for subscribers' } }] },
  });
  db.prepare('UPDATE run_outputs SET task_id=? WHERE id=?').run(`${owner.id}-task-0`, output.id);
  for (let index = 0; index < 16; index++) {
    file(bot(2), `linkedin-launch-unselected-${index}.png`);
    file(bot(0), `linkedin-community-${index}.png`);
  }
  file(foreignBot, 'linkedin-launch-foreign.png', { userId: other.id });

  const filters = { botIds: [bot(0), bot(1)], query: 'LinkedIn launch', range: '30d', limit: 4 } as const;
  const items: GalleryPage['items'] = [];
  let next: string | undefined;
  do {
    const page = await read({ ...filters, botIds: [...filters.botIds], after: next });
    items.push(...page.items);
    next = page.next ?? undefined;
    assert.ok(items.length <= 19, 'Each cursor advances with tied timestamps.');
  } while (next);
  assert.equal(items.length, 19);
  assert.equal(new Set(items.map(item => item.id)).size, 19);
  assert.ok(items.every(item => /Fixture A Bot [01]$/.test(item.botName)));
  const withContext = items.find(item => item.id === `a.${art.id}`);
  assert.equal(withContext?.title, 'background');
  assert.equal(withContext?.sourceTitle, 'Launch campaign');
  assert.match(withContext?.context ?? '', /Fixture A Routine 0/);
  assert.match(withContext?.context ?? '', /Fixture A Task 0/);
  assert.equal(withContext?.sourceHref, `#output/${output.id}`);
  assert.deepEqual((await read({ botId: bot(0), query: 'subscribers' })).items.map(item => item.id), [`a.${art.id}`]);
  assert.deepEqual(await read({ botId: bot(8) }), { items: [], next: null });
  assert.equal((await post({ botIds: [bot(0), foreignBot] }, owner)).status, 404);
  assert.equal((await post({ botId: foreignBot }, owner)).status, 404);
  assert.equal((await post({ botIds: [bot(0), bot(0)] }, owner)).status, 400);
  assert.equal((await post({ botId: bot(0), botIds: [bot(1)] }, owner)).status, 400);
  assert.equal((await post({ after: 'invalidToken' }, owner)).status, 400);
  assert.equal((await post({}, undefined)).status, 401);
  assert.ok(galleryOptionsSchema.safeParse({}).success);
  assert.ok(galleryOptionsSchema.safeParse({ fit: 'cover', columns: 4, botIds: [bot(0)], query: 'Launch' }).success);
  assert.equal(galleryOptionsSchema.safeParse({ columns: 6 }).success, false);
});

test('saved reports expose inert image references, owned files and restricted HTTPS hosts', async () => {
  const reportBot = bot(6);
  fs.mkdirSync(path.join(files, reportBot, 'Campaign assets'), { recursive: true });
  fs.writeFileSync(path.join(files, reportBot, 'Campaign assets', 'banner.jpg'), png);
  const imageData = `data:image/png;base64,${png.toString('base64')}`;
  const remote = 'https://media.licdn.com/dms/image/v2/example/image.jpg?version=1';
  const local = `/api/bots/${reportBot}/files/raw?path=Campaign%20assets%2Fbanner.jpg`;
  const report = file(reportBot, 'content-studio.html', { content: `
    <!doctype html><title>LinkedIn Content Studio</title><h1>Builders campaign</h1>
    <img alt="Launch A" src="${imageData}">
    <img alt="Launch B" src="${local}">
    <img alt="Launch C" src="${remote}" onerror="alert(1)">
    <img data-src="${remote}" alt="Not an image source">
    <img src="https://localhost/private.png" alt="Private host">
    <img src="https://media.licdn.com.evil.example/banner.png" alt="Lookalike">
    <img src="https://user@media.licdn.com/banner.png" alt="URL credentials">
    <img src="https://media.licdn.com/foo.svg" alt="SVG">
    <img src="/api/bots/${reportBot}/files/raw?path=..%2F${foreignBot}%2Fsecret.png" alt="Traversal">
    <img src="/api/bots/${foreignBot}/files/raw?path=secret.png" alt="Foreign account">
    <script>const example = '<img src="https://media.licdn.com/script-example.png">';</script>
    <!-- <img src="https://media.licdn.com/comment-example.png"> -->
  ` });
  dateArtifact(report.id, at);
  const opts = { botId: reportBot, query: 'Builders campaign', limit: 1 };
  const items: GalleryPage['items'] = [];
  let next: string | undefined;
  do {
    const page = await read({ ...opts, after: next });
    items.push(...page.items);
    next = page.next ?? undefined;
    assert.ok(items.length <= 3);
  } while (next);
  assert.deepEqual(items.map(item => item.title), ['Launch A', 'Launch B', 'Launch C']);
  assert.ok(items.every(item => item.source === 'report' && item.sourceTitle === 'LinkedIn Content Studio'));
  assert.doesNotMatch(JSON.stringify(items), /Campaign assets|files\/raw|alert\(|base64|localhost/);
  assert.equal(items[2].imageUrl, remote);
  assert.equal(items[2].external, true);
  assert.equal(items[2].downloadUrl, undefined);
  for (const item of items.slice(0, 2)) {
    const res = await get(item.imageUrl, owner);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), png);
    assert.equal((await get(item.imageUrl, other)).status, 404);
    assert.equal((await get(item.imageUrl)).status, 401);
  }
});

test('report searches use image labels, figure captions and the nearest section', async () => {
  const reportBot = bot(12);
  file(reportBot, 'spring-and-autumn.html', { content: `
    <title>Spring and Autumn</title>
    <h1>Campaign studio</h1>
    <p>Possible themes for winter</p>
    <section>
      <h2>Spring <em>launch</em></h2>
      <figure><img alt="Wide banner" src="https://media.licdn.com/a.jpg">
        <figcaption>Founder spotlight</figcaption></figure>
      <figure><figcaption>Product update</figcaption>
        <img alt="Product banner" src="https://media.licdn.com/b.jpg"></figure>
    </section>
    <section aria-label="Autumn launch">
      <figure><img alt="Tall banner" src="https://media.licdn.com/a.jpg">
        <figcaption>Partner interviews</figcaption></figure>
    </section>
  ` });
  assert.deepEqual((await read({ botId: reportBot, query: 'Spring launch' })).items.map(item => item.title), ['Wide banner', 'Product banner']);
  const founder = (await read({ botId: reportBot, query: 'Spring founder spotlight' })).items;
  assert.deepEqual(founder.map(item => item.title), ['Wide banner']);
  assert.equal(founder[0].context, 'Spring launch · Founder spotlight');
  assert.deepEqual((await read({ botId: reportBot, query: 'Product update' })).items.map(item => item.title), ['Product banner']);
  assert.deepEqual((await read({ botId: reportBot, query: 'Autumn interviews' })).items.map(item => item.title), ['Tall banner']);
  assert.deepEqual(await read({ botId: reportBot, query: 'winter' }), { items: [], next: null });

  const markdownBot = bot(13);
  file(markdownBot, 'seasonal-notes.md', { content: `
## Summer Notes
![Social banner](https://media.licdn.com/social.png)

Fall Notes
----------
<img alt="Event banner" src="https://media.licdn.com/event.png">

<!--
![Illustrative markup](https://media.licdn.com/example.png)
-->
` });
  assert.deepEqual((await read({ botId: markdownBot, query: 'Summer' })).items.map(item => item.title), ['Social banner']);
  assert.deepEqual((await read({ botId: markdownBot, query: 'Fall' })).items.map(item => item.title), ['Event banner']);
});

test('structured images qualify without an HTML image tag or external URL', async () => {
  const botId = bot(14);
  const asset = file(botId, 'neutral-image.png');
  const outside = file(foreignBot, 'foreign-image.png', { userId: other.id });
  const data = (title: string, json: Record<string, string>) => saveOutput({
    userId: owner.id, botId, final: true,
    declared: { title, summary: '', dataParts: [{ name: 'Design assets', json }] },
  });
  const inline = data('Embedded mockup', { title: 'Studio image', bannerUrl: `data:image/png;base64,${png.toString('base64')}` });
  const linked = data('Case study layout', { title: 'Case study artwork', imageUrl: asset.downloadUrl });
  data('Unavailable reference', { title: 'Foreign artwork', imageUrl: outside.downloadUrl });

  const inlinePage = await read({ botId, query: 'Embedded mockup' });
  const linkedPage = await read({ botId, query: 'Case study layout' });
  assert.deepEqual(inlinePage.items.map(item => item.title), ['Studio image']);
  assert.deepEqual(linkedPage.items.map(item => item.id), [`a.${asset.id}`]);
  assert.equal(inlinePage.items[0].sourceHref, `#output/${inline.id}`);
  assert.equal(linkedPage.items[0].sourceHref, `#output/${linked.id}`);
  assert.deepEqual(await read({ botId, query: 'Unavailable reference' }), { items: [], next: null });
  for (const item of [...inlinePage.items, ...linkedPage.items]) {
    const response = await get(item.imageUrl, owner);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
    assert.equal((await get(item.imageUrl, other)).status, 404);
  }
});

test('auth, integrity and file signatures are rechecked even with forged asset URLs and malformed manifests', async () => {
  const imageBot = bot(9);
  const asset = file(imageBot, 'real.png');
  const fake = file(imageBot, 'forged.png', { content: '<svg><script>alert(1)</script></svg>' });
  const symlink = file(imageBot, 'linked.png');
  const symlinkPath = path.join(files, imageBot, 'Deliverables', symlink.id, symlink.filename);
  fs.unlinkSync(symlinkPath);
  fs.symlinkSync(path.join(files, imageBot, 'Deliverables', asset.id, asset.filename), symlinkPath);
  const foreign = file(foreignBot, 'secret.png', { userId: other.id });
  const output = saveOutput({
    userId: owner.id, botId: imageBot, final: true, body: 'Spring campaign summary',
    declared: { summary: 'Spring campaign', links: [{ url: 'https://v3.fal.media/files/fixture/banner.webp', title: 'B2B Banner', relation: 'result' }] },
  });
  const malformed = saveOutput({ userId: owner.id, botId: imageBot, final: true, body: 'Malformed record' });
  db.prepare('UPDATE run_outputs SET manifest=? WHERE id=?').run('{"kind":"link"', malformed.id);
  const traversalId = 'gallery-traversal';
  db.prepare(`INSERT INTO output_artifacts (id,user_id,bot_id,filename,mime_type,size,sha256,source_key,created_at)
    VALUES (?,?,?,'../real.png','image/png',1,'impossible','unsafe-fixture',?)`).run(traversalId, owner.id, imageBot, at);
  const page = await read({ botId: imageBot });
  assert.deepEqual(new Set(page.items.map(item => item.title)), new Set(['real', 'B2B Banner']));
  const remote = page.items.find(item => item.external);
  assert.equal(remote?.sourceHref, `#output/${output.id}`);
  const local = page.items.find(item => item.id === `a.${asset.id}`)!;
  assert.equal((await get(local.imageUrl, other)).status, 404);
  assert.equal((await get(local.imageUrl)).status, 401);
  for (const id of [fake.id, symlink.id, traversalId, foreign.id, '%2Fetc%2Fpasswd']) {
    assert.equal((await get(`/api/ui/gallery/assets/a.${id}`, owner)).status, 404);
  }
  const download = await get(local.downloadUrl!, owner);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition') ?? '', /^attachment; filename="real.png"/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
  const rawPath = path.join(files, imageBot, 'Deliverables', asset.id, asset.filename);
  fs.chmodSync(rawPath, 0o600);
  fs.writeFileSync(rawPath, Buffer.concat([png.subarray(0, -1), Buffer.from([0])]));
  assert.equal((await get(local.imageUrl, owner)).status, 404);
});

test('a bounded empty scan advertises that older candidate reports still exist', async () => {
  const oldBot = bot(11);
  const older = file(oldBot, 'some-banner.png');
  dateArtifact(older.id, at - 100_000);
  for (let n = 0; n < 82; n++) {
    const report = file(oldBot, `unrelated-${n}.html`, { content: '<p>Text report</p>' });
    dateArtifact(report.id, at);
  }
  const request = { botId: oldBot };
  const first = await read(request);
  assert.deepEqual(first.items, []);
  assert.ok(first.next);
  const second = await read({ ...request, after: first.next! });
  assert.deepEqual(second.items.map(item => item.id), [`a.${older.id}`]);
  assert.equal(second.next, null);
});
