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
async function open(t, { touch = false, running = false } = {}) {
  const { page, fixture, errors } = await fixturePage(browser, { width: touch ? 390 : 1280, height: 900 }, touch ? { isMobile: true, hasTouch: true } : {});
  const requests = [];
  t.after(async () => {
    requests.forEach(r => r.release());
    await page.context().close();
    assert.deepEqual(errors, []);
  });
  for (const bot of fixture.bots) bot.onboarding = { status: 'active', revision: 1 };
  fixture.respond = async ({ path, method, request }) => {
    if (path === '/api/bots' && method === 'GET') return { json: { bots: fixture.bots, live: [],
      ...(running ? { composer: { turnSteer: 'on', enterSteers: 'on' } } : {}) } };
    if (path === `/api/bots/${BOT}/messages` && method === 'POST') {
      const body = request.postDataJSON();
      let release;
      const wait = new Promise(resolve => { release = resolve; });
      const entry = { body, release };
      requests.push(entry);
      const seq = requests.length;
      const response = await wait;
      if (response) return response;
      const steerId = body.mode === 'steer' ? `steer-${seq}` : undefined;
      return { json: { submissionId: body.submissionId, jobIds: steerId ? [] : [`job-${seq}`], steerId,
        row: { botId: BOT, generation: 1, seq, updatedSeq: seq, kind: 'message', createdAt: Date.now(),
          body: { type: 'message', role: 'user', text: body.text, ...(steerId ? { steerId } : {}) } } } };
    }
    if (method === 'POST' && (path.endsWith('/read') || path === '/api/usage/connections/refresh')) return { json: { ok: true } };
    return null;
  };
  await page.goto(`${origin}/#bot/${BOT}`);
  const input = page.locator('.composer__input');
  await input.waitFor();
  await page.locator('.model-pill[aria-busy="false"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  if (running) {
    await page.evaluate(botId => window.__store.setState(state => ({ live: { ...state.live,
      [botId]: { botId, isRunning: true, startedAt: Date.now(), activity: null, awaiting: null } } })), BOT);
    await page.locator('.composer.is-steering').waitFor();
  }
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
    requests[index].release();
    await page.locator('.bubble.is-user', { hasText: requests[index].body.text }).waitFor();
    await frame(page);
  };
  return { page, input, requests, received, type, submit, accepted };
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
]) test(`${name} keeps B in the box and stops automatic sends`, async t => {
  const c = await open(t);
  await c.type('Message A'); await c.submit('Enter'); await c.received(1);
  await c.type('Message B'); await c.submit('Enter'); await c.submit('Enter');
  c.requests[0].release(response);
  await c.page.locator('.composer__error').waitFor(); await frame(c.page);
  assert.equal(await c.input.inputValue(), 'Message B');
  assert.equal(c.requests.length, 1, 'failure must not send or clear B');
  await c.submit('Enter'); await c.received(2);
  assert.equal(c.requests[1].body.text, 'Message B', 'explicit retry sends B once');
  await c.accepted(1);
  assert.equal(await c.input.inputValue(), '');
  assert.equal(c.requests.length, 2);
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
