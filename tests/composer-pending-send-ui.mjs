// Real Composer and browser input, isolated local TEST account with gated API receipts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { build, preview } from '../web/node_modules/vite/dist/node/index.js';
import { chromium } from 'playwright';

const root = path.resolve(process.env.UI_WEB_ROOT || 'web');
const outDir = path.resolve('.context/composer-pending-send/dist');
let browser, vite, fixturePage, origin;
before(async () => {
  await mkdir(outDir, { recursive: true });
  await build({ root, logLevel: 'warn', build: { outDir, emptyOutDir: true }, plugins: [{
    name: 'local-pending-send-controls', enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/src/store.ts')) return code + '\nwindow.__store = useStore;';
    },
  }] });
  vite = await preview({ root, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  process.env.UI_ORIGIN = `http://127.0.0.1:${vite.httpServer.address().port}`;
  ({ fixturePage, origin } = await import('./qa-r3-work-fixture.mjs'));
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
});
after(async () => {
  await browser?.close();
  if (vite) await new Promise(resolve => vite.httpServer.close(resolve));
});

const BOT = 'coordinator';
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function open(t, { touch = false, running = false, steerEnabled = running } = {}) {
  const { page, fixture, errors } = await fixturePage(browser, { width: touch ? 390 : 1280, height: 900 }, touch ? { isMobile: true, hasTouch: true } : {});
  const requests = [];
  const rows = [], receipts = new Map(), claimedUploads = new Set();
  t.after(async () => {
    requests.forEach(r => r.release());
    await page.context().close();
    assert.deepEqual(errors, []);
  });
  for (const bot of fixture.bots) bot.onboarding = { status: 'active', revision: 1 };
  fixture.respond = async ({ path, method, request }) => {
    if (path === '/api/bots' && method === 'GET') return { json: { bots: fixture.bots, live: [],
      ...(steerEnabled ? { composer: { turnSteer: 'on', enterSteers: 'on' } } : {}) } };
    if (path === `/api/bots/${BOT}/rows`) return { json: { generation: 1, rows } };
    if (path === `/api/bots/${BOT}/messages` && method === 'POST') {
      const body = request.postDataJSON();
      let release;
      const wait = new Promise(resolve => { release = resolve; });
      const entry = { body, release };
      requests.push(entry);
      const seq = requests.length;
      const response = await wait;
      if (response) return response;
      if (receipts.has(body.submissionId)) return { json: receipts.get(body.submissionId) };
      if ((body.attachments ?? []).some(id => claimedUploads.has(id))) return { status: 409, json: { error: 'An attachment was already sent' } };
      (body.attachments ?? []).forEach(id => claimedUploads.add(id));
      const steerId = body.mode === 'steer' ? `steer-${seq}` : undefined;
      const receipt = { submissionId: body.submissionId, jobIds: steerId ? [] : [`job-${seq}`], steerId,
        row: { botId: BOT, generation: 1, seq, updatedSeq: seq, kind: 'message', createdAt: Date.now(),
          body: { type: 'message', role: 'user', text: body.text, ...(steerId ? { steerId } : {}) } } };
      receipts.set(body.submissionId, receipt); rows.push(receipt.row);
      return { json: receipt };
    }
    if (method === 'POST' && (path.endsWith('/read') || path === '/api/usage/connections/refresh')) return { json: { ok: true } };
    return null;
  };
  await page.goto(`${origin}/#bot/${BOT}`);
  const input = page.locator('.composer__input');
  await input.waitFor();
  await page.locator('.model-pill[aria-busy="false"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  const setRunning = async isRunning => {
    await page.evaluate(({ botId, isRunning }) => window.__store.setState(state => ({ live: { ...state.live,
      [botId]: { botId, isRunning, startedAt: isRunning ? Date.now() : null, activity: null, awaiting: null } } })), { botId: BOT, isRunning });
    await frame(page);
  };
  if (running) { await setRunning(true); await page.locator('.composer.is-steering').waitFor(); }
  const received = async count => {
    const deadline = Date.now() + 3000;
    while (requests.length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(requests.length, count, `expected ${count} sends, got ${JSON.stringify(requests.map(r => r.body.text))}`);
  };
  const type = async text => {
    await input.focus();
    await input.press('ControlOrMeta+A');
    await page.keyboard.type(text);
    assert.equal(await input.inputValue(), text);
  };
  const submit = async action => {
    if (action === 'Enter' || action === 'Control+Enter') await input.press(action);
    else {
      const button = page.getByRole('button', { name: action, exact: true });
      assert.equal(await button.isEnabled(), true, `${action} accepts a new draft while the previous receipt is pending`);
      if (touch) await button.tap(); else await button.click();
    }
  };
  const accepted = async index => {
    const response = page.waitForResponse(r => r.url().endsWith(`/api/bots/${BOT}/messages`) && r.request().postDataJSON()?.submissionId === requests[index].body.submissionId);
    requests[index].release();
    await response;
    await page.locator('.bubble.is-user', { hasText: requests[index].body.text }).first().waitFor();
    await frame(page);
  };
  return { page, input, requests, received, type, submit, accepted, setRunning, rows };
}

for (const [name, options, action, mode] of [
  ['Enter during pending send', {}, 'Enter', undefined],
  ['desktop Send during pending send', {}, 'Send', undefined],
  ['mobile Send during pending send', { touch: true }, 'Send', undefined],
  ['Enter steers during pending send', { running: true }, 'Enter', 'steer'],
  ['modified Enter queues during pending send', { running: true }, 'Control+Enter', 'queue'],
  ['mobile Steer during pending send', { touch: true, running: true }, 'Steer', 'steer'],
  ['mobile Queue during pending send', { touch: true, running: true }, 'Queue', 'queue'],
]) test(name, async t => {
  const c = await open(t, options);
  await c.type('Message A'); await c.submit(action); await c.received(1);
  await c.type('Message B'); await c.submit(action);
  assert.equal(c.requests.length, 1, 'B waits for A');
  assert.equal(await c.input.inputValue(), 'Message B', 'B stays visible until acknowledged');
  if (!action.includes('Enter')) assert.equal(await c.page.getByRole('button', { name: action, exact: true }).isDisabled(), true, 'the same draft cannot be clicked twice');
  await c.accepted(0);
  await c.received(2); // Regression: origin/main silently drops this submission.
  assert.deepEqual(c.requests.map(r => r.body.text), ['Message A', 'Message B']);
  assert.equal(c.requests[1].body.mode, mode, 'retain the selected send/steer/queue path');
  assert.notEqual(c.requests[0].body.submissionId, c.requests[1].body.submissionId);
  await c.accepted(1);
  assert.equal(await c.input.inputValue(), '');
  assert.equal(c.requests.length, 2, 'A and B each send exactly once');
});

test('double Enter on A and on pending B sends each once', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter'); await c.submit('Enter');
  await c.accepted(0); await c.received(2);
  await c.submit('Enter'); // B is now in flight, still displayed.
  await c.accepted(1);
  await c.submit('Enter'); // Empty composer after the receipt.
  assert.deepEqual(c.requests.map(r => r.body.text), ['Message A', 'Message B']);
  assert.equal(await c.input.inputValue(), '');
});

test('submitted snapshots preserve A B C order and leave an unsubmitted edit', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.type('Message C'); await c.submit('Enter'); await c.submit('Enter');
  await c.type('Unsubmitted draft D');
  await c.accepted(0); await c.received(2);
  assert.equal(c.requests[1].body.text, 'Message B');
  await c.accepted(1); await c.received(3);
  assert.equal(c.requests[2].body.text, 'Message C');
  await c.accepted(2);
  assert.equal(await c.input.inputValue(), 'Unsubmitted draft D');
  assert.equal(c.requests.length, 3);
  assert.equal(new Set(c.requests.map(r => r.body.submissionId)).size, 3);
});

for (const [name, response] of [
  ['failed A', { status: 503, json: { error: 'Test send failed' } }],
  ['unconfirmed A', { json: { ok: true } }],
]) test(`${name} restores A to the box and keeps B queued without automatic sends`, async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter'); await c.submit('Enter');
  c.requests[0].release(response);
  await c.page.locator('.composer__error').waitFor(); await frame(c.page);
  assert.equal(await c.input.inputValue(), 'Message A');
  const queue = c.page.getByRole('region', { name: 'Queued messages' });
  assert.deepEqual(await queue.locator('li p').allTextContents(), ['Message B']);
  assert.equal(c.requests.length, 1, 'failure must not send or lose B');
  await c.submit('Enter'); await c.received(2);
  assert.equal(c.requests[1].body.text, 'Message A', 'Enter sends only the failed draft');
  assert.equal(c.requests[1].body.submissionId, c.requests[0].body.submissionId);
  await c.accepted(1);
  assert.equal(await c.input.inputValue(), '');
  assert.equal(c.requests.length, 2);
  await queue.getByRole('button', { name: 'Send', exact: true }).click(); await c.received(3);
  assert.equal(c.requests[2].body.text, 'Message B'); await c.accepted(2);
  assert.equal(await queue.count(), 0);
});

test('failed B keeps its text and retries with the same submission ID', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.accepted(0); await c.received(2);
  c.requests[1].release({ status: 503, json: { error: 'Test send failed' } });
  await c.page.locator('.composer__error').waitFor();
  assert.equal(await c.input.inputValue(), 'Message B');
  await c.submit('Enter'); await c.received(3);
  assert.equal(c.requests[2].body.submissionId, c.requests[1].body.submissionId);
  await c.accepted(2);
  assert.equal(await c.input.inputValue(), '');
});

test('an edit without Enter is not sent when A settles', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Unsubmitted draft B');
  await c.accepted(0);
  assert.equal(c.requests.length, 1);
  assert.equal(await c.input.inputValue(), 'Unsubmitted draft B');
});

test('pending submissions stay with their bot after the composer unmounts', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.page.evaluate(() => { location.hash = '#bot/research-bot'; });
  await c.page.locator('.composer__input[aria-label="Message Research Bot"]').waitFor();
  await c.type('Other bot draft');
  c.requests[0].release(); await c.received(2);
  assert.equal(c.requests[1].body.text, 'Message B');
  const response = c.page.waitForResponse(r => r.url().endsWith(`/api/bots/${BOT}/messages`));
  c.requests[1].release(); await response; await frame(c.page);
  assert.equal(await c.input.inputValue(), 'Other bot draft');
  await c.page.evaluate(() => { location.hash = '#bot/coordinator'; });
  await c.page.locator('.composer__input[aria-label="Message Coordinator"]').waitFor();
  assert.equal(await c.input.inputValue(), '');
  assert.equal(c.requests.length, 2);
});

test('an account change cancels queued submissions', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.page.evaluate(() => window.__store.setState({ user: { id: 'second-fixture-owner', name: 'Second test account', email: 'second@example.test' } }));
  const response = c.page.waitForResponse(r => r.url().endsWith(`/api/bots/${BOT}/messages`));
  c.requests[0].release(); await response; await frame(c.page);
  assert.equal(c.requests.length, 1, 'the old account must not send B');
});

async function photo(c) {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  await c.page.route('**/api/uploads', route => route.fulfill({ json: { upload: {
    id: 'upload-photo', botId: BOT, filename: 'photo.png', mimeType: 'image/png', kind: 'image', size: 68,
  } } }));
  await c.page.route('**/api/uploads/upload-photo/content', route => route.fulfill({ contentType: 'image/png', body: png }));
  await c.page.route('**/api/uploads/upload-photo', route => route.fulfill({ json: { ok: true } }));
  await c.page.locator('input[type=file]').setInputFiles({ name: 'photo.png', mimeType: 'image/png',
    buffer: png });
  await c.page.locator('.attach-chip.is-ready').waitFor();
}

test('photo A reserves its attachment so quick text B can steer without reusing it', async t => {
  const c = await open(t, { running: true });
  await photo(c);
  await c.type('Caption A'); await c.submit('Enter'); await c.received(1);
  await c.submit('Enter'); // The original photo plus caption must not submit twice.
  await c.type('Text B'); await c.submit('Enter');
  await c.accepted(0); await c.received(2);
  assert.deepEqual(c.requests[0].body.attachments, ['upload-photo']);
  assert.deepEqual(c.requests[1].body.attachments ?? [], [], 'B must not claim A\'s upload');
  assert.equal(c.requests[1].body.mode, 'steer', 'A\'s file does not force text B to queue');
  await c.accepted(1);
  assert.deepEqual(c.requests.map(r => r.body.text), ['Caption A', 'Text B']);
  assert.equal(await c.input.inputValue(), '');
});

for (const failing of ['A', 'B']) test(`failed ${failing} preserves every unsent message with C queued`, async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.type('Message C'); await c.submit('Enter');
  if (failing === 'B') { await c.accepted(0); await c.received(2); }
  const index = failing === 'A' ? 0 : 1;
  c.requests[index].release({ status: 503, json: { error: 'Test send failed' } });
  await c.page.locator('.composer__error').waitFor();
  const recovery = c.page.getByRole('region', { name: 'Queued messages' });
  await recovery.waitFor({ timeout: 3000 });
  assert.deepEqual(await recovery.locator('li p').allTextContents(), failing === 'A' ? ['Message B', 'Message C'] : ['Message C']);
  assert.equal(await c.input.inputValue(), `Message ${failing}`);
  assert.equal(c.requests.length, index + 1, 'failure stops automatic sends');
  if (failing === 'A') assert.equal(await recovery.locator('li').nth(1).getByRole('button', { name: 'Send', exact: true }).isDisabled(), true, 'C cannot jump ahead of B');
  await c.submit('Enter');
  await c.received(index + 2);
  assert.equal(c.requests[index + 1].body.submissionId, c.requests[index].body.submissionId, 'retry the uncertain request with its original ID');
  await c.accepted(index + 1);
  assert.equal(c.requests.length, index + 2, 'retrying the box does not send queued messages');
  await recovery.getByRole('button', { name: 'Send all', exact: true }).click();
  for (let retry = index + 2; retry < 4; retry++) {
    await c.received(retry + 1); await c.accepted(retry);
  }
  assert.deepEqual(c.requests.slice(index + 1).map(r => r.body.text), failing === 'A' ? ['Message A', 'Message B', 'Message C'] : ['Message B', 'Message C']);
  assert.equal(await recovery.count(), 0);
  assert.equal(await c.input.inputValue(), '');
});

test('acknowledged text can be submitted again while a later send is pending', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.accepted(0); await c.received(2);
  await c.type('Message A'); await c.submit('Enter'); await c.submit('Enter');
  await c.accepted(1); await c.received(3); await c.accepted(2);
  assert.deepEqual(c.requests.map(r => r.body.text), ['Message A', 'Message B', 'Message A']);
  assert.notEqual(c.requests[0].body.submissionId, c.requests[2].body.submissionId);
});

test('reload restores queued drafts and requires an explicit retry without duplicating A', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.type('Message C'); await c.submit('Enter');
  await c.page.reload(); await c.input.waitFor(); await frame(c.page);
  await c.page.locator('.model-pill[aria-busy="false"]').waitFor();
  assert.equal(await c.input.inputValue(), 'Message A', 'restore the uncertain send to the editable draft');
  const recovery = c.page.getByRole('region', { name: 'Queued messages' });
  assert.deepEqual(await recovery.locator('li p').allTextContents(), ['Message B', 'Message C']);
  assert.equal(c.requests.length, 1, 'reload must not submit anything');
  // A reached the server, but its old page never received the acknowledgement.
  c.requests[0].release();
  await c.submit('Enter');
  await c.received(2);
  assert.equal(c.requests[1].body.submissionId, c.requests[0].body.submissionId);
  await c.accepted(1);
  assert.equal(c.requests.length, 2, 'only an explicit queue action sends B and C');
  await recovery.getByRole('button', { name: 'Send all', exact: true }).click();
  for (let i = 2; i < 4; i++) { await c.received(i + 1); await c.accepted(i); }
  assert.deepEqual(c.rows.map(r => r.body.text), ['Message A', 'Message B', 'Message C'], 'exactly one durable receipt per message');
  await c.page.reload(); await c.input.waitFor();
  await c.page.locator('.model-pill[aria-busy="false"]').waitFor();
  assert.equal(await c.input.inputValue(), '');
  assert.equal(await recovery.count(), 0);
});

for (const action of ['Enter', 'Control+Enter']) test(`queued ${action} uses the run state when actually sent`, async t => {
  const c = await open(t, { steerEnabled: true });
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit(action);
  await c.setRunning(true);
  await c.accepted(0); await c.received(2);
  assert.equal(c.requests[0].body.mode, undefined);
  assert.equal(c.requests[1].body.mode, action === 'Enter' ? 'steer' : 'queue');
  await c.accepted(1);
});

async function reload(c) {
  await c.page.reload(); await c.page.locator('.model-pill[aria-busy="false"]').waitFor(); await frame(c.page);
}

for (const afterReload of [false, true]) test(`failed photo returns to the tray and edited resend replaces it, reload=${afterReload}`, async t => {
  const c = await open(t, { touch: afterReload });
  await photo(c);
  await c.type('Original caption'); await c.submit('Enter'); await c.received(1);
  c.requests[0].release({ status: 503, json: { error: 'Test send failed' } });
  await c.page.locator('.composer__error').waitFor();
  if (afterReload) await reload(c);
  assert.equal(await c.input.inputValue(), 'Original caption');
  assert.equal(await c.page.locator('.attach-chip.is-ready').count(), 1, 'the failed photo is editable in the tray');
  assert.equal(await c.page.getByRole('region', { name: 'Queued messages' }).count(), 0, 'a single failed message is not a queue item');
  await c.type('Edited caption'); await c.submit('Enter'); await c.submit('Enter'); await c.received(2);
  assert.equal(c.requests[1].body.text, 'Edited caption');
  assert.deepEqual(c.requests[1].body.attachments, ['upload-photo']);
  assert.notEqual(c.requests[1].body.submissionId, c.requests[0].body.submissionId, 'edited content gets a new ID');
  await c.accepted(1);
  assert.deepEqual(c.rows.map(r => r.body.text), ['Edited caption']);
  await reload(c);
  assert.equal(await c.input.inputValue(), '');
  assert.equal(await c.page.locator('.attach-chip').count(), 0);
  assert.equal(await c.page.locator('.composer__recovery, .composer__error').count(), 0, 'the stale failure must not return');
  assert.equal(c.requests.length, 2);
});

test('discarding the failed draft and queued items removes them from reload recovery', async t => {
  const c = await open(t);
  await photo(c);
  await c.type('Caption A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.type('Message C'); await c.submit('Enter');
  c.requests[0].release({ status: 503, json: { error: 'Test send failed' } });
  await c.page.locator('.composer__error').waitFor();
  await c.page.getByRole('button', { name: 'Discard message', exact: true }).click();
  const queue = c.page.getByRole('region', { name: 'Queued messages' });
  await queue.locator('li').first().getByRole('button', { name: 'Discard', exact: true }).click();
  await reload(c);
  assert.equal(await c.input.inputValue(), '');
  assert.equal(await c.page.locator('.attach-chip, .composer__error').count(), 0);
  assert.deepEqual(await queue.locator('li p').allTextContents(), ['Message C']);
  await queue.getByRole('button', { name: 'Discard', exact: true }).click();
  await reload(c);
  assert.equal(await queue.count(), 0);
  assert.equal(await c.input.inputValue(), '');
  assert.equal(c.requests.length, 1, 'discard and reload never send');
});

test('per-item Send sends only the first queued item and never changes the failed draft', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.type('Message C'); await c.submit('Enter');
  c.requests[0].release({ status: 503, json: { error: 'Test send failed' } });
  await c.page.locator('.composer__error').waitFor();
  const queue = c.page.getByRole('region', { name: 'Queued messages' });
  assert.equal(await queue.locator('li').nth(1).getByRole('button', { name: 'Send', exact: true }).isDisabled(), true);
  await queue.locator('li').first().getByRole('button', { name: 'Send', exact: true }).click(); await c.received(2);
  assert.equal(c.requests[1].body.text, 'Message B'); await c.accepted(1);
  assert.equal(c.requests.length, 2);
  assert.equal(await c.input.inputValue(), 'Message A');
  assert.deepEqual(await queue.locator('li p').allTextContents(), ['Message C']);
  await queue.getByRole('button', { name: 'Send', exact: true }).click(); await c.received(3); await c.accepted(2);
  assert.equal(c.requests[2].body.text, 'Message C');
  assert.equal(await c.input.inputValue(), 'Message A');
});

test('an unsubmitted draft is preserved behind queued messages when A fails', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.type('Unsubmitted draft D');
  c.requests[0].release({ status: 503, json: { error: 'Test send failed' } });
  await c.page.locator('.composer__error').waitFor();
  assert.equal(await c.input.inputValue(), 'Message A');
  const queue = c.page.getByRole('region', { name: 'Queued messages' });
  assert.deepEqual(await queue.locator('li p').allTextContents(), ['Message B', 'Unsubmitted draft D']);
  await reload(c);
  assert.equal(await c.input.inputValue(), 'Message A');
  assert.deepEqual(await queue.locator('li p').allTextContents(), ['Message B', 'Unsubmitted draft D']);
  assert.equal(c.requests.length, 1);
});

test('a failing queued item preserves the edited failed draft it replaces in the box', async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter');
  await c.type('Message C'); await c.submit('Enter');
  c.requests[0].release({ status: 503, json: { error: 'Test send A failed' } });
  await c.page.locator('.composer__error').waitFor();
  await c.type('Edited draft A');
  const queue = c.page.getByRole('region', { name: 'Queued messages' });
  await queue.locator('li').first().getByRole('button', { name: 'Send', exact: true }).click(); await c.received(2);
  c.requests[1].release({ status: 503, json: { error: 'Test send B failed' } });
  await c.page.getByRole('alert').filter({ hasText: 'Test send B failed' }).waitFor();
  assert.equal(await c.input.inputValue(), 'Message B');
  assert.deepEqual(await queue.locator('li p').allTextContents(), ['Edited draft A', 'Message C']);
  await reload(c);
  assert.equal(await c.input.inputValue(), 'Message B');
  assert.deepEqual(await queue.locator('li p').allTextContents(), ['Edited draft A', 'Message C']);
  assert.equal(c.requests.length, 2);
});

test('removing a failed photo and editing the caption survives reload without restoring the removed file', async t => {
  const c = await open(t);
  await photo(c);
  await c.type('Photo caption'); await c.submit('Enter'); await c.received(1);
  c.requests[0].release({ status: 503, json: { error: 'Test send failed' } });
  await c.page.locator('.composer__error').waitFor();
  await c.page.getByRole('button', { name: 'Remove photo.png', exact: true }).click();
  await c.type('Text without photo');
  await reload(c);
  assert.equal(await c.input.inputValue(), 'Text without photo');
  assert.equal(await c.page.locator('.attach-chip').count(), 0);
  await c.submit('Enter'); await c.received(2);
  assert.equal(c.requests[1].body.text, 'Text without photo');
  assert.deepEqual(c.requests[1].body.attachments ?? [], []);
  await c.accepted(1); await reload(c);
  assert.equal(await c.page.locator('.composer__recovery, .composer__error').count(), 0);
});
