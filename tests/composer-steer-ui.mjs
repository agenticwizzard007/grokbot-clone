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
  transform(code, id) {
    if (id.endsWith('/src/store.ts')) return code + '\nwindow.__store = useStore;';
    if (id.endsWith('/lib/models.ts')) return code + '\nwindow.__models = useModels;';
  },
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

async function openCase(browser, { width, theme, touch, flags, mac = false }) {
  const { page, fixture, errors, writes } = await fixturePage(browser, { width, height: 860 }, touch ? { isMobile: true, hasTouch: true } : {});
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript(theme => localStorage.setItem('swarm.theme', theme), theme);
  await page.addInitScript(platform => Object.defineProperty(navigator, 'platform', { get: () => platform }), mac ? 'MacIntel' : 'Linux x86_64');
  for (const bot of fixture.bots) bot.onboarding = { status: 'active', revision: 1 };
  const rows = [];
  const receipts = new Map();
  let seq = 0, restore = '';
  let serverFinished = false, loseAcknowledgement = false, malformedAcknowledgement = false;
  let heldAcknowledgement, releaseAcknowledgement;
  fixture.respond = async ({ path, method, request }) => {
    if (path === '/api/bots' && method === 'GET') return { json: { bots: fixture.bots, live: [], ...(flags ? { composer: flags } : {}) } };
    if (path === `/api/bots/${BOT}/rows` || path === `/api/bots/${BOT}/rows/`) return { json: { generation: 1, rows } };
    if (path.endsWith('/rows') && method === 'GET') return { json: { generation: 1, rows: [] } };
    if (path === `/api/bots/${BOT}/messages` && method === 'POST') {
      const body = request.postDataJSON();
      if (malformedAcknowledgement) { malformedAcknowledgement = false; return { json: { ok: true } }; }
      if (heldAcknowledgement) { await heldAcknowledgement; heldAcknowledgement = undefined; }
      if (receipts.has(body.submissionId)) return { json: receipts.get(body.submissionId) };
      const steer = body.mode === 'steer';
      const converted = steer && serverFinished;
      const row = { botId: BOT, generation: 1, seq: ++seq, updatedSeq: seq, kind: 'message', createdAt: Date.now(),
        body: { type: 'message', role: 'user', text: body.text, ...(converted ? { steerStatus: 'converted' } : steer ? { steerId: `stz_${seq}` } : {}) } };
      rows.push(row);
      const receipt = { row, jobIds: steer && !converted ? [] : [`job_${seq}`], submissionId: body.submissionId,
        ...(converted ? { status: 'converted' } : steer ? { steerId: `stz_${seq}`, status: 'pending' } : {}) };
      receipts.set(body.submissionId, receipt);
      if (converted && loseAcknowledgement) {
        loseAcknowledgement = false;
        return { status: 503, json: { error: 'The acknowledgement was lost. Retry your message.' } };
      }
      return { json: receipt };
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
  await page.locator('.model-pill[aria-busy="false"]').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.__store.setState({ sseConnected: true }));
  const posts = () => writes.filter(w => w.path === `/api/bots/${BOT}/messages`).map(w => w.body);
  const reload = () => page.evaluate(bot => window.__store.getState().loadRows(bot), BOT);
  return { page, input, errors, writes, posts, reload, setRestore: text => { restore = text; },
    finishServerTurn: () => { serverFinished = true; loseAcknowledgement = true; },
    malformedNextAck: () => { malformedAcknowledgement = true; },
    holdAck: () => { heldAcknowledgement = new Promise(resolve => { releaseAcknowledgement = resolve; }); },
    releaseAck: () => releaseAcknowledgement?.(),
    convertedReceipts: () => [...receipts.values()].filter(receipt => receipt.status === 'converted') };
}

const label = (c, state) => `${c.width}-${c.theme}${c.mac ? '-mac' : ''}${c.flags ? c.flags.turnSteer !== 'on' ? `-flags-${c.flags.turnSteer}` : c.flags.enterSteers !== 'on' ? '-enter-off' : '' : '-flags-off'}-${state}`;
const shot = (page, c, state) => page.screenshot({ path: `${evidence}/${label(c, state)}.png` });
const hint = page => page.locator('.composer__steer-hint');
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
async function assertIdleHint(page, input, placeholder) {
  assert.equal(await hint(page).isVisible(), false, 'idle hides the steer hint');
  assert.equal(await input.getAttribute('placeholder'), placeholder, 'idle restores the original placeholder');
  assert.equal(await input.getAttribute('aria-describedby'), null, 'idle removes the steer description');
}

async function assertNoticeClearance(page, c) {
  // The real notice, connect dock and jump control together, as in the #403 regression.
  await page.evaluate(botId => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ botId, generation: 1, seq: 100 + i, updatedSeq: 100 + i,
      kind: 'message', createdAt: Date.now() - 60_000 + i * 1000,
      body: { type: 'message', role: i % 2 ? 'assistant' : 'user', text: `Pricing research ${i + 1}. ${'Compare the plans and their limits. '.repeat(8)}` } }));
    window.__emitFixture({ type: 'rows', botId, generation: 1, rows });
    window.__models.setState({ status: 'ready', access: 'none' });
    window.__store.setState({ sseConnected: false });
  }, BOT);
  await page.locator('.connection-feedback').waitFor();
  await page.locator('.model-access--dock').waitFor();
  const pane = page.locator('.transcript');
  await pane.hover();
  await page.mouse.wheel(0, -650);
  await page.locator('.jump-btn').waitFor();
  // Measure settled geometry, not the jump button's 160 ms entrance transform.
  await page.locator('.jump-btn').evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
  await frame(page);
  const selectors = ['.connection-feedback', '.transcript', '.jump-btn', '.model-access--dock', '.composer', '.composer__steer-hint'];
  const boxes = await page.evaluate(selectors => selectors.map(selector => {
    const el = document.querySelector(selector), r = el.getBoundingClientRect();
    return { selector, left: r.left, right: r.right, top: r.top, bottom: r.bottom, visible: el.checkVisibility() };
  }), selectors);
  for (const box of boxes) {
    assert.equal(box.visible, true, `${box.selector} is visible`);
    assert.ok(box.left >= 0 && box.right <= c.width && box.top >= 0 && box.bottom <= 860, `${box.selector} stays in the viewport`);
  }
  // Connection feedback occupies the transcript's reserved top border; compare its content edge.
  const border = await pane.evaluate(el => parseFloat(getComputedStyle(el).borderTopWidth));
  boxes[1].top += border;
  for (let i = 0; i < boxes.length; i++) for (const b of boxes.slice(i + 1)) {
    const a = boxes[i];
    assert.ok(a.right <= b.left || a.left >= b.right || a.bottom <= b.top + 1 || a.top >= b.bottom - 1,
      `${a.selector} does not overlap ${b.selector}: ${JSON.stringify({ a, b })}`);
  }
  await shot(page, c, 'running-notices');
  await page.locator('.composer__input').fill('Keep this draft for later');
  await frame(page);
  const before = await pane.boundingBox();
  const scrollBefore = await pane.evaluate(el => el.scrollTop);
  await setLive(page, idle);
  await frame(page);
  assert.deepEqual(await pane.boundingBox(), before, 'finishing while reading history does not move the transcript');
  assert.equal(await pane.evaluate(el => el.scrollTop), scrollBefore, 'finishing preserves the reading position');
  assert.equal(await hint(page).isVisible(), false);
  assert.equal(await page.locator('.composer__input').inputValue(), 'Keep this draft for later', 'finishing keeps the draft');
  await page.evaluate(() => {
    window.__models.setState({ access: 'ready' });
    window.__store.setState({ sseConnected: true });
  });
}

async function steerCase(browser, c) {
  const { page, input, errors, posts, reload, setRestore, finishServerTurn, convertedReceipts, malformedNextAck, holdAck, releaseAck } = await openCase(browser, c);
  const at = `${c.width} ${c.theme}`;
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), c.touch, `${at}: pointer emulation`);
  const idlePlaceholder = await input.getAttribute('placeholder');
  assert.match(idlePlaceholder, /^Message/);
  await assertIdleHint(page, input, idlePlaceholder);
  const transcriptBefore = await page.locator('.transcript').boundingBox();
  const composerBefore = await page.locator('.composer').boundingBox();

  // B12.1 idle: "Send".
  await input.fill('Find three pricing pages');
  assert.deepEqual((await actions(page)).map(a => a.name), ['Send'], `${at}: idle with text reads Send`);
  await input.fill('');

  // B12.1 running: empty box "Stop", typed text "Steer"; touch adds "Queue".
  await setLive(page, running());
  await page.locator('.composer.is-steering').waitFor();
  assert.equal(await input.getAttribute('placeholder'), 'Add to this reply...');
  const enterSteers = c.flags.enterSteers === 'on';
  const mod = c.mac ? '⌘+Enter' : 'Ctrl+Enter';
  const expectedHint = c.touch ? 'Tap Steer to add to this reply, or Queue to send it after.'
    : `${enterSteers ? 'Enter' : mod} to steer this reply. ${enterSteers ? mod : 'Enter'} to queue it for after.`;
  assert.equal(await hint(page).isVisible(), true);
  assert.equal(await hint(page).textContent(), expectedHint);
  assert.equal(await input.getAttribute('aria-describedby'), await hint(page).getAttribute('id'));
  assert.deepEqual(await page.locator('.transcript').boundingBox(), transcriptBefore, 'starting a reply does not move the transcript');
  assert.deepEqual(await page.locator('.composer').boundingBox(), composerBefore, 'starting a reply does not move the composer');
  let buttons = await actions(page);
  assert.deepEqual(buttons.map(a => [a.name, a.text]), c.touch ? [['Queue', 'Queue'], ['Stop', 'Stop']] : [['Stop', 'Stop']], `${at}: running, empty`);
  if (c.touch) assert.equal(buttons[0].disabled, true, 'Queue waits for text');
  const fieldBefore = await input.boundingBox();
  await shot(page, c, 'running-empty');
  await input.pressSequentially('also');
  assert.equal(await hint(page).isVisible(), true, 'the hint remains visible while typing');
  assert.equal(await hint(page).textContent(), expectedHint);
  buttons = await actions(page);
  assert.deepEqual(buttons.map(a => [a.name, a.text]), c.touch ? [['Queue', 'Queue'], ['Steer', 'Steer']] : [['Steer', 'Steer']], `${at}: running, typed`);
  if (c.touch) assert.equal(buttons[0].disabled, false, 'Queue is ready with text');
  const fieldAfter = await input.boundingBox();
  assert.ok(Math.abs(fieldAfter.x - fieldBefore.x) <= 1 && Math.abs(fieldAfter.width - fieldBefore.width) <= 1, `${at}: Stop to Steer never moves the field`);
  await shot(page, c, 'running-typed');

  if (!c.touch) {
    // D6 hardware keys: Enter steers, Ctrl+Enter (Cmd+Enter on Mac) queues, Shift+Enter is a newline.
    assert.equal(await page.getByRole('button', { name: 'Steer', exact: true }).getAttribute('title'), enterSteers
      ? `Steer (Enter). Queue (${c.mac ? 'Cmd' : 'Ctrl'}+Enter)` : `Steer (${c.mac ? 'Cmd' : 'Ctrl'}+Enter). Queue (Enter)`);
    await input.fill(' check pricing too ');
    await input.press(enterSteers ? 'Enter' : c.mac ? 'Meta+Enter' : 'Control+Enter');
    await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
    assert.deepEqual(posts().at(-1), { ...posts().at(-1), text: 'check pricing too', mode: 'steer' });
    await input.fill('and the docs');
    await input.press(enterSteers ? 'Control+Enter' : 'Enter');
    await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
    assert.equal(posts().at(-1).mode, 'queue');
    await input.fill('then the blog');
    await input.press(enterSteers ? 'Meta+Enter' : 'Enter');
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
  if (c.touch) await page.getByRole('button', { name: 'Steer', exact: true }).tap();
  else await input.press(enterSteers ? 'Enter' : c.mac ? 'Meta+Enter' : 'Control+Enter');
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
  await assertIdleHint(page, input, idlePlaceholder);
  assert.deepEqual(await page.locator('.transcript').boundingBox(), transcriptBefore, 'finishing a reply does not move the transcript');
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
  await input.fill('');
  if (!c.mac && c.flags.enterSteers === 'on') await assertNoticeClearance(page, c);

  // Keep long Bot names on the existing fitting path after the reply ends.
  await input.fill('');
  await setLive(page, idle);
  await page.evaluate(botId => window.__store.setState(s => ({ bots: s.bots.map(bot => bot.id === botId ? { ...bot, name: 'A very long Bot name '.repeat(30) } : bot) })), BOT);
  await page.waitForFunction(() => document.querySelector('.composer__input').placeholder === 'Message');
  await setLive(page, running());
  await page.locator('.composer.is-steering').waitFor();
  assert.equal(await input.getAttribute('placeholder'), 'Add to this reply...');

  // chat-8: the server ended the turn, but the browser still offers Steer. The
  // first acknowledgement is lost; a retry returns the same normal-admission receipt.
  finishServerTurn();
  await page.evaluate(botId => window.__store.setState(s => ({ bots: s.bots.map(bot => bot.id === botId ? { ...bot, name: 'Coordinator' } : bot) })), BOT);
  const lateText = 'Late addition after the server finished.';
  await input.fill(lateText);
  await page.getByRole('button', { name: 'Steer', exact: true }).click();
  await page.locator('.composer__error').waitFor();
  assert.equal(await input.inputValue(), lateText, 'an uncertain admission keeps the draft');
  const firstSubmission = posts().at(-1).submissionId;
  // The live update can arrive before retry, changing the action back to Send.
  await setLive(page, idle);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.composer__input').value === '');
  assert.equal(posts().at(-1).submissionId, firstSubmission, 'retry reuses the submission ID');
  assert.equal(posts().at(-1).mode, undefined, 'retry can use the idle Send path');
  assert.equal(convertedReceipts().length, 1, 'the retry admitted no second message or job');
  assert.equal(convertedReceipts()[0].steerId, undefined);
  assert.equal(convertedReceipts()[0].jobIds.length, 1);
  const lateBubble = page.locator('.bubble.is-user', { hasText: lateText });
  await lateBubble.locator('[data-steer-tag]').waitFor();
  assert.equal(await lateBubble.locator('[data-steer-tag]').textContent(), 'Sent as a new message', 'the receipt renders the conversion before any row event');
  await shot(page, c, 'late-converted');
  // A nominal HTTP success without a durable receipt must never erase a late steer.
  await setLive(page, running());
  malformedNextAck();
  const unconfirmed = 'Keep this addition until it is durably accepted.';
  await input.fill(unconfirmed);
  await page.getByRole('button', { name: 'Steer', exact: true }).click();
  await page.locator('.composer__error').waitFor();
  assert.match(await page.locator('.composer__error').textContent(), /delivery was not confirmed/);
  assert.equal(await input.inputValue(), unconfirmed);
  const unconfirmedId = posts().at(-1).submissionId;
  holdAck();
  await page.getByRole('button', { name: 'Steer', exact: true }).click();
  await page.waitForTimeout(100);
  assert.equal(await input.inputValue(), unconfirmed, 'draft remains while admission is pending');
  await setLive(page, idle);
  await input.fill('An edit made while the acknowledgement is pending.');
  releaseAck();
  await page.waitForFunction(() => !document.querySelector('.composer__right button[disabled]'));
  assert.equal(posts().at(-1).submissionId, unconfirmedId);
  assert.equal(await input.inputValue(), 'An edit made while the acknowledgement is pending.');
  assert.equal(convertedReceipts().length, 2, 'retry admits the second addition exactly once');
  await input.fill('');

  await page.reload();
  await lateBubble.locator('[data-steer-tag]').waitFor();
  assert.equal(await lateBubble.count(), 1);
  assert.equal(await lateBubble.locator('[data-steer-tag]').textContent(), 'Sent as a new message', 'the persisted transcript retains the conversion after reload');

  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${at}: no horizontal overflow`);
  assert.deepEqual(errors, []);
  await page.context().close();
  console.log(`PASS steer composer ${label(c, 'all')}: placeholder, hint, stable geometry, Send/Stop/Steer${c.touch ? '/Queue, Return newline' : enterSteers ? ', Enter steers' : ', Enter queues'}, tags, activity line, Stop restore`);
}

async function flagsOffCase(browser, c) {
  const { page, input, errors, posts, reload } = await openCase(browser, c);
  const at = `${c.width} ${c.theme} flags off`;
  const idlePlaceholder = await input.getAttribute('placeholder');
  await assertIdleHint(page, input, idlePlaceholder);
  assert.equal(await page.locator('.composer__guidance').count(), 0, 'flag off keeps the original footer DOM');
  await setLive(page, running());
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  await assertIdleHint(page, input, idlePlaceholder);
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
  await setLive(page, idle);
  await assertIdleHint(page, input, idlePlaceholder);
  assert.deepEqual(errors, []);
  await page.context().close();
  console.log(`PASS steer composer ${label(c, 'main')}: Stop icon, Send while running, Enter sends without a mode, no tags`);
}

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
let failed = 0;
try {
  const cases = [
    ...[1280, 390].flatMap(width => ['light', 'dark'].map(theme => ({ width, theme, touch: width === 390, flags: { turnSteer: 'on', enterSteers: 'on' } }))),
    ...[true, false].flatMap(mac => ['on', 'off'].map(enterSteers => ({ width: 1280, theme: 'light', touch: false, mac, flags: { turnSteer: 'on', enterSteers } }))).filter(c => c.mac || c.flags.enterSteers === 'off'),
    { width: 390, theme: 'light', touch: true, flags: { turnSteer: 'on', enterSteers: 'off' } },
    ...[1280, 390].flatMap(width => ['light', 'dark'].map(theme => ({ width, theme, touch: width === 390, flags: null }))),
    { width: 390, theme: 'light', touch: true, flags: { turnSteer: 'off', enterSteers: 'on' } },
  ];
  for (const c of cases) {
    try { await (c.flags?.turnSteer === 'on' ? steerCase(browser, c) : flagsOffCase(browser, c)); }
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
console.log('PASS composer steer UI: 13 cases');
