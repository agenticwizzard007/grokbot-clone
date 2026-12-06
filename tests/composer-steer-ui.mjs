// S18: steer or queue from the composer (MPR-13.5, PAR-52, B12.1 to B12.4). Production build, local
// fixtures only. At 1280 (hardware keyboard) and 390 (touch), light and dark: the three button
// states, the D6 keys, the touch Queue button and Return newline, the bubble tags, the activity
// line, Stop putting dropped text back, and the flags-off composer equal to main's.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { build, preview } from '../web/node_modules/vite/dist/node/index.js';
import { chromium } from 'playwright';

const root = path.resolve(process.env.UI_WEB_ROOT || 'web');
const evidence = process.env.UI_EVIDENCE || '.context/composer-steer';
await mkdir(evidence, { recursive: true });
const outDir = path.resolve(evidence, 'dist');
await build({ root, logLevel: 'warn', build: { outDir, emptyOutDir: true }, plugins: [{
  name: 'local-steer-controls', enforce: 'pre',
  transform(code, id) { if (id.endsWith('/src/store.ts')) return code + '\nwindow.__store = useStore;'; },
}] });
const vite = await preview({ root, build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
process.env.UI_ORIGIN = `http://127.0.0.1:${vite.httpServer.address().port}`;
const { fixturePage, origin } = await import('./qa-r3-work-fixture.mjs');

const BOT = 'coordinator';
const NOTE = 'Added your message after the web search.';
const T1 = Date.now() - 60_000, T2 = Date.now() - 1_000;

async function setLive(page, patch) {
  await page.evaluate(({ bot, patch }) => {
    const s = window.__store.getState();
    const current = s.live[bot] ?? { botId: bot, isRunning: false, activity: null, awaiting: null, startedAt: null };
    window.__store.setState({ live: { ...s.live, [bot]: { ...current, ...patch, botId: bot, revision: (current.revision ?? 0) + 1 } } });
  }, { bot: BOT, patch });
}
const running = (startedAt = T1, extra = {}) => ({ isRunning: true, startedAt, activity: { kind: 'thinking', since: startedAt }, awaiting: null, ...extra });
const idle = { isRunning: false, startedAt: null, activity: null, awaiting: null };

/** The composer's action buttons, by accessible name and visible text. */
const actions = page => page.locator('.composer__right button').evaluateAll(buttons => buttons.map(b => ({
  name: b.getAttribute('aria-label'), text: b.textContent.trim(), disabled: b.disabled, width: Math.round(b.getBoundingClientRect().width),
})));

async function openCase(browser, { width, theme, touch, flags }) {
  const { page, fixture, errors, writes } = await fixturePage(browser, { width, height: 860 }, touch ? { isMobile: true, hasTouch: true } : {});
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript(theme => localStorage.setItem('swarm.theme', theme), theme);
  for (const bot of fixture.bots) bot.onboarding = { status: 'active', revision: 1 };
  const rows = [];
  let seq = 0, restore = '';
  fixture.respond = ({ path, method, request }) => {
    if (path === '/api/bots' && method === 'GET') return { json: { bots: fixture.bots, live: [], ...(flags ? { composer: flags } : {}) } };
    if (path === `/api/bots/${BOT}/rows` || path === `/api/bots/${BOT}/rows/`) return { json: { generation: 1, rows } };
    if (path.endsWith('/rows') && method === 'GET') return { json: { generation: 1, rows: [] } };
    if (path === `/api/bots/${BOT}/messages` && method === 'POST') {
      const body = request.postDataJSON();
      const steer = body.mode === 'steer';
      const row = { botId: BOT, generation: 1, seq: ++seq, updatedSeq: seq, kind: 'message', createdAt: Date.now(),
        body: { type: 'message', role: 'user', text: body.text, ...(steer ? { steerId: `stz_${seq}` } : {}) } };
      rows.push(row);
      return { json: { row, jobIds: steer ? [] : [`job_${seq}`], submissionId: body.submissionId, ...(steer ? { steerId: `stz_${seq}`, status: 'pending' } : {}) } };
    }
    if (path === `/api/bots/${BOT}/interrupt` && method === 'POST') return { json: { ok: true, ...(restore ? { restore: { text: restore, steers: [], messages: [] } } : {}) } };
    if (path.endsWith('/read') && method === 'POST') return { json: { ok: true } };
    // The desktop usage panel refreshes its connections in the background; unrelated to the composer.
    if (path === '/api/usage/connections/refresh' && method === 'POST') return { json: { ok: true } };
    return null;
  };
  await page.goto(`${origin}/#bot/${BOT}`);
  const input = page.locator('.composer__input');
  await input.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const posts = () => writes.filter(w => w.path === `/api/bots/${BOT}/messages`).map(w => w.body);
  const reload = () => page.evaluate(bot => window.__store.getState().loadRows(bot), BOT);
  return { page, input, errors, writes, posts, reload, setRestore: text => { restore = text; } };
}

const label = (c, state) => `${c.width}-${c.theme}${c.flags ? '' : '-flags-off'}-${state}`;
const shot = (page, c, state) => page.screenshot({ path: `${evidence}/${label(c, state)}.png` });

async function steerCase(browser, c) {
  const { page, input, errors, posts, reload, setRestore } = await openCase(browser, c);
  const at = `${c.width} ${c.theme}`;
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), c.touch, `${at}: pointer emulation`);

  // B12.1 idle: "Send".
  await input.fill('Find three pricing pages');
  assert.deepEqual((await actions(page)).map(a => a.name), ['Send'], `${at}: idle with text reads Send`);
  await input.fill('');

  // B12.1 running: empty box "Stop", typed text "Steer"; touch adds "Queue".
  await setLive(page, running());
  await page.locator('.composer.is-steering').waitFor();
  let buttons = await actions(page);
  assert.deepEqual(buttons.map(a => [a.name, a.text]), c.touch ? [['Queue', 'Queue'], ['Stop', 'Stop']] : [['Stop', 'Stop']], `${at}: running, empty`);
  if (c.touch) assert.equal(buttons[0].disabled, true, 'Queue waits for text');
  const fieldBefore = await input.boundingBox();
  await shot(page, c, 'running-empty');
  await input.pressSequentially('also');
  buttons = await actions(page);
  assert.deepEqual(buttons.map(a => [a.name, a.text]), c.touch ? [['Queue', 'Queue'], ['Steer', 'Steer']] : [['Steer', 'Steer']], `${at}: running, typed`);
  if (c.touch) assert.equal(buttons[0].disabled, false, 'Queue is ready with text');
  const fieldAfter = await input.boundingBox();
  assert.ok(Math.abs(fieldAfter.x - fieldBefore.x) <= 1 && Math.abs(fieldAfter.width - fieldBefore.width) <= 1, `${at}: Stop to Steer never moves the field`);
  await shot(page, c, 'running-typed');

  if (!c.touch) {
    // D6 hardware keys: Enter steers, Ctrl+Enter (Cmd+Enter on Mac) queues, Shift+Enter is a newline.
    assert.match(await page.getByRole('button', { name: 'Steer', exact: true }).getAttribute('title'), /^Steer \(Enter\)\. Queue \((Ctrl|Cmd)\+Enter\)$/);
    await input.fill(' check pricing too ');
    await input.press('Enter');
    await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
    assert.deepEqual(posts().at(-1), { ...posts().at(-1), text: 'check pricing too', mode: 'steer' });
    await input.fill('and the docs');
    await input.press('Control+Enter');
    await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
    assert.equal(posts().at(-1).mode, 'queue');
    await input.fill('then the blog');
    await input.press('Meta+Enter');
    await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
    assert.equal(posts().at(-1).mode, 'queue');
    await input.fill('line one');
    await input.press('Shift+Enter');
    assert.equal(await input.inputValue(), 'line one\n');
    assert.equal(posts().length, 3, 'Shift+Enter sends nothing');
    await input.fill('');
  } else {
    // Touch: Return inserts a newline; the buttons steer and queue.
    await input.fill('check pricing too');
    await input.press('Enter');
    assert.equal(await input.inputValue(), 'check pricing too\n', 'Return inserts a newline');
    assert.equal(posts().length, 0, 'Return sends nothing on touch');
    await page.getByRole('button', { name: 'Steer', exact: true }).tap();
    await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
    assert.equal(posts().at(-1).mode, 'steer');
    assert.equal(posts().at(-1).text, 'check pricing too');
    await input.fill('and the docs');
    await page.getByRole('button', { name: 'Queue', exact: true }).tap();
    await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
    assert.equal(posts().at(-1).mode, 'queue');
  }

  // B12.2 tags: the pending steer and the queued message read "Queued".
  await reload();
  const bubble = text => page.locator('.bubble.is-user', { hasText: text });
  const tagOf = text => bubble(text).locator('[data-steer-tag]');
  await tagOf('check pricing too').waitFor();
  assert.equal(await tagOf('check pricing too').textContent(), 'Queued');
  assert.equal(await tagOf('and the docs').textContent(), 'Queued');
  // Applied at a safe point: "Steered", and B12.3 on the activity line.
  await setLive(page, running(T1, { activity: { kind: 'thinking', detail: NOTE, since: Date.now() }, steers: [{ id: 'stz_1', status: 'applied', note: NOTE }] }));
  await page.waitForFunction(() => [...document.querySelectorAll('[data-steer-tag]')].some(t => t.textContent === 'Steered'));
  assert.equal(await tagOf('check pricing too').textContent(), 'Steered');
  assert.equal(await tagOf('check pricing too').getAttribute('title'), NOTE);
  await page.getByText(NOTE, { exact: true }).first().waitFor();
  await shot(page, c, 'tags-steered');
  // A newer turn starts: the queued message is on its way and loses its tag.
  await setLive(page, running(T2, { steers: [{ id: 'stz_1', status: 'applied' }] }));
  await page.waitForFunction(() => [...document.querySelectorAll('.bubble.is-user')].find(b => b.textContent.includes('and the docs'))?.querySelector('[data-steer-tag]') == null);
  assert.equal(await tagOf('check pricing too').textContent(), 'Steered', 'Steered stays once applied');

  // Sent as a new message: the turn ended before a safe point.
  await input.fill('one more thing');
  if (c.touch) await page.getByRole('button', { name: 'Steer', exact: true }).tap(); else await input.press('Enter');
  await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
  const lastSteer = posts().at(-1);
  assert.equal(lastSteer.mode, 'steer');
  await reload();
  await tagOf('one more thing').waitFor();
  const steerId = `stz_${posts().length}`;
  await setLive(page, { ...idle, steers: [{ id: 'stz_1', status: 'applied' }, { id: steerId, status: 'converted' }] });
  await page.waitForFunction(() => [...document.querySelectorAll('[data-steer-tag]')].some(t => t.textContent === 'Sent as a new message'));
  assert.equal(await tagOf('one more thing').textContent(), 'Sent as a new message');
  assert.equal(await tagOf('check pricing too').textContent(), 'Steered');
  // Idle again: "Send", no Queue, voice back for an empty box (main's idle composer).
  assert.equal(await page.locator('.composer.is-steering').count(), 0);
  await input.fill('hello');
  assert.deepEqual((await actions(page)).map(a => a.name), ['Send']);
  await input.fill('');
  await shot(page, c, 'tags-converted');

  // B12.4: Stop drops unapplied steers and queued messages and their text returns to the box.
  await setLive(page, running(Date.now()));
  setRestore('check the changelog\n\nand the roadmap');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.composer__input').value !== '');
  assert.equal(await input.inputValue(), 'check the changelog\n\nand the roadmap');
  await shot(page, c, 'stop-restored');

  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${at}: no horizontal overflow`);
  assert.deepEqual(errors, []);
  await page.context().close();
  console.log(`PASS steer composer ${label(c, 'all')}: Send/Stop/Steer${c.touch ? '/Queue, Return newline' : ', Enter steers, Ctrl or Cmd+Enter queues'}, tags, activity line, Stop restore`);
}

async function flagsOffCase(browser, c) {
  const { page, input, errors, posts, reload } = await openCase(browser, c);
  const at = `${c.width} ${c.theme} flags off`;
  await setLive(page, running());
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  assert.deepEqual(await actions(page), [{ name: 'Stop', text: '', disabled: false, width: 36 }], `${at}: main's icon Stop`);
  await input.fill('check pricing too');
  assert.deepEqual((await actions(page)).map(a => [a.name, a.text, a.width]), [['Send', '', 36]], `${at}: main's Send while running`);
  assert.equal(await page.locator('.composer.is-steering').count(), 0);
  await input.press('Enter');
  await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
  assert.equal('mode' in posts().at(-1), false, `${at}: main's request body`);
  await reload();
  await page.locator('.bubble.is-user', { hasText: 'check pricing too' }).waitFor();
  assert.equal(await page.locator('[data-steer-tag]').count(), 0, `${at}: no tags`);
  await shot(page, c, 'running');
  assert.deepEqual(errors, []);
  await page.context().close();
  console.log(`PASS steer composer ${label(c, 'main')}: Stop icon, Send while running, Enter sends without a mode, no tags`);
}

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
let failed = 0;
try {
  const cases = [
    ...[1280, 390].flatMap(width => ['light', 'dark'].map(theme => ({ width, theme, touch: width === 390, flags: { turnSteer: 'on', enterSteers: 'on' } }))),
    ...[1280, 390].map(width => ({ width, theme: 'light', touch: width === 390, flags: null })),
  ];
  for (const c of cases) {
    try { await (c.flags ? steerCase(browser, c) : flagsOffCase(browser, c)); }
    catch (error) {
      failed++;
      console.error(`FAIL steer composer ${label(c, 'case')}: ${error.stack || error}`);
      const page = browser.contexts().flatMap(ctx => ctx.pages()).at(-1);
      if (page && !page.isClosed()) await page.screenshot({ path: `${evidence}/failure-${label(c, 'case')}.png` }).catch(() => {});
      for (const ctx of browser.contexts()) await ctx.close().catch(() => {});
    }
  }
} finally {
  await browser.close();
  await new Promise(resolve => vite.httpServer.close(resolve));
}
if (failed) { console.error(`${failed} steer composer case(s) failed`); process.exit(1); }
console.log('PASS composer steer UI: 6 cases');
