// Live activity, end to end on a local app: the real agent loop, SSE hub and
// activity store run real tool calls (Composio GitHub and Gmail through a fake
// Composio client, a refused shell call and a failing task update) driven by a
// scripted local model. Covers the sidebar working state, the chat tool stream,
// the live step line, the Activity tab after reload, replay without duplicates,
// the stale activation reply regression and a failed run.
// LA_SCREENSHOTS=1 writes the PR screenshots to docs/design/live-activity/.
// LA_BEFORE=1 only runs the stale reply scenario and saves "before" shots (for main).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = process.cwd();
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'live-activity-ui-'));
const shots = process.env.LA_SCREENSHOTS === '1' ? path.join(root, 'docs/design/live-activity') : path.join(root, '.context/live-activity');
const before = process.env.LA_BEFORE === '1';
const widths = (process.env.LA_WIDTHS ?? '1280,390').split(',').map(Number);
await fs.mkdir(shots, { recursive: true });
async function port() { const s = http.createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const n = s.address().port; await new Promise(r => s.close(r)); return n; }
const apiPort = await port(), uiPort = await port(), modelPort = await port(), controlPort = await port(), brandPort = await port();
const origin = `http://127.0.0.1:${uiPort}`;
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => /^SWARM_FLAG_[A-Z_]+$/.test(name))),
  PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(tmp, 'db'), FILES_DIR: path.join(tmp, 'files'), CLI_PROFILES_DIR: path.join(tmp, 'profiles'), SESSION_SECRET: 'live-activity-local',
  COMPUTER_PROVIDER: 'local', PORT: String(apiPort), APP_URL: origin, SERVER_URL: origin, SWARM_API: `http://127.0.0.1:${apiPort}`,
  DIRECT_API_KEY: 'fixture', DIRECT_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_PROVIDER: 'direct', OPENROUTER_API_KEY: '',
  COMPOSIO_API_KEY: 'fixture', INKBOX_TUNNEL: '0', WHATSAPP_DISABLED: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0',
  FIXTURE_MODEL_PORT: String(modelPort), FIXTURE_CONTROL_PORT: String(controlPort), FIXTURE_BRAND_PORT: String(brandPort),
  SWARM_FETCH_TEST_HOSTS: 'brand.fixture.test=127.0.0.1', SWARM_RUN_HEARTBEAT_MS: '2000', SWARM_RUN_STALL_MS: '20000', FIXTURE_MODEL_DELAY_MS: process.env.FIXTURE_MODEL_DELAY_MS ?? '1400', FIXTURE_APP_DELAY_MS: process.env.FIXTURE_APP_DELAY_MS ?? '2600',
};
const children = []; let log = ''; let browser, lastPage;
function start(args, cwd = root) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  for (const s of [child.stdout, child.stderr]) s.on('data', b => { log += b; });
  return child;
}
async function until(fn, label = 'condition', tries = 400) {
  for (let i = 0; i < tries; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); }
  throw new Error(`Timed out waiting for ${label}`);
}
const SECRET = /ghp_FIXTURE|sk-FIXTURE/;

try {
  start(['--import', 'tsx', 'tests/fixtures/live-activity-server.mts']);
  await until(() => fetch(`http://127.0.0.1:${apiPort}/api/health`).then(r => r.ok, () => false), 'API');
  start(['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'], path.join(root, 'web'));
  await until(() => fetch(origin).then(r => r.ok, () => false), 'Vite');
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });

  async function account(width, theme, name, { reducedMotion = 'no-preference' } = {}) {
    const context = await browser.newContext({ viewport: { width, height: width < 761 ? 844 : 900 }, colorScheme: theme, reducedMotion });
    assert.equal((await context.request.post(`${origin}/api/auth/dev`, { data: { email: `${name}-${width}-${theme}@example.test`, name: 'Fixture account' } })).status(), 200);
    const { bots } = await (await context.request.get(`${origin}/api/bots`)).json();
    const bot = bots.find(b => b.isPrimary);
    await context.request.patch(`${origin}/api/bots/${bot.id}`, { data: { name: 'Quinn' } });
    bot.name = 'Quinn';
    return { context, bot };
  }
  async function open(context, bot, theme, { chat = true } = {}) {
    const page = await context.newPage(); page.setDefaultTimeout(30000); lastPage = page;
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(({ id, theme, chat }) => { if (chat) localStorage.setItem('swarm.selectedBot', id); localStorage.setItem('swarm.detailsOpen', '0'); localStorage.setItem('swarm.theme', theme); }, { id: bot.id, theme, chat });
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin);
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    return { page, errors };
  }
  const send = async (context, bot, text) => assert.equal((await context.request.post(`${origin}/api/bots/${bot.id}/messages`, { data: { text } })).status(), 200);
  const rows = async (context, bot) => (await (await context.request.get(`${origin}/api/bots/${bot.id}/rows`)).json()).rows ?? [];
  const finished = async (context, bot, count) => (await rows(context, bot)).filter(r => r.body.type === 'message' && r.body.role === 'assistant' && !r.body.streaming && r.body.text.trim()).length >= count;
  // Let the drawer finish opening or closing before a screenshot; looping glyphs keep running.
  const settled = page => page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))));
  const fits = async page => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'no horizontal overflow');
  // The sidebar step label is never cut mid word: it holds whole words in at most two
  // lines with nothing hidden by the clamp, and the full step is the hover and accessible text.
  async function readableLabel(page, full, label) {
    const status = page.locator('.pinned__tile .sidebar-working');
    // FIX-G: one line at every width, ending in an ellipsis when long, with the timer whole and visible.
    const shown = await status.evaluate(el => {
      const text = el.querySelector('.sidebar-working__text'), time = el.querySelector('.sidebar-working__time');
      const style = getComputedStyle(text), lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.3;
      const box = el.getBoundingClientRect(), timeBox = time?.getBoundingClientRect();
      return { text: text.textContent, lines: Math.round(text.getBoundingClientRect().height / lineHeight), ellipsis: style.textOverflow,
        timeVisible: !time || (timeBox.width > 0 && timeBox.right <= box.right + 1 && time.scrollWidth <= time.clientWidth + 1) };
    });
    assert.match(shown.text, /list pull requests$/, `${label}: the label keeps the whole action in the text`);
    assert.equal(shown.lines, 1, `${label}: one line (${shown.lines})`);
    assert.equal(shown.ellipsis, 'ellipsis', `${label}: a long step ends in an ellipsis`);
    assert.equal(shown.timeVisible, true, `${label}: the timer stays visible`);
    assert.equal(await status.getAttribute('title'), full, `${label}: full step on hover`);
    assert.equal(await status.locator('.sidebar-working__full').textContent(), full, `${label}: full step for assistive tech`);
    assert.match(await page.locator('.pinned__tile').evaluate(el => el.innerText), /Quinn/);
  }
  // One working indicator in the chat: a single flock mark next to the step and heartbeat.
  const oneMark = async (page, label) => assert.equal(await page.locator('.transcript .flock-mark').count(), 1, `${label}: one flock mark`);

  if (!before) for (const width of widths) {
    // ---------- sidebar working state, light and dark ----------
    for (const theme of ['light', 'dark']) {
      const { context, bot } = await account(width, theme, 'sidebar');
      const { page, errors } = await open(context, bot, theme, { chat: width >= 761 });
      // Phones show the sidebar in the navigation drawer.
      if (width < 761) await page.getByRole('button', { name: 'Open navigation' }).click();
      const status = page.locator('.pinned__tile .sidebar-status');
      await status.waitFor();
      await settled(page);
      assert.equal(await page.locator('.sidebar-working').count(), 0, 'idle Bots do not animate');
      await page.screenshot({ path: path.join(shots, `sidebar-idle-${width}-${theme}.png`) });
      await send(context, bot, 'Which pull requests are open in the demo repo?');
      await page.locator('.pinned__tile .sidebar-working .working-glyph').waitFor();
      // The status follows the run's real current step, as a short label that fits the row.
      const label = page.locator('.pinned__tile .sidebar-working__text', { hasText: 'GitHub: list pull requests' });
      await label.waitFor();
      assert.notEqual(await page.locator('.working-glyph__cell').first().evaluate(el => getComputedStyle(el).animationName), 'none', 'the glyph animates');
      await readableLabel(page, 'Calling GitHub: list pull requests', `${width} ${theme}`);
      await fits(page);
      await settled(page);
      await page.screenshot({ path: path.join(shots, `sidebar-working-${width}-${theme}.png`) });
      if (width < 761) {
        // Behind the drawer is the Bots list; its Working pill draws the pixel grid in CSS.
        await page.getByRole('button', { name: 'Close navigation' }).click();
        const pill = page.locator('.pb-bot-card .pb-pill--success', { hasText: 'Working' });
        await pill.waitFor();
        assert.notEqual(await pill.evaluate(el => getComputedStyle(el, '::before').backgroundImage), 'none', 'the pill draws the CSS pixel grid');
        const pillBox = await pill.evaluate(el => ({ fits: el.scrollWidth <= el.clientWidth + 1, text: el.innerText.trim() }));
        assert.deepEqual(pillBox, { fits: true, text: 'Working' }, 'the pill text is whole and readable');
        await fits(page);
        await settled(page);
        await page.screenshot({ path: path.join(shots, `bots-list-working-${width}-${theme}.png`) });
        await page.getByRole('button', { name: 'Open navigation' }).click();
      }
      await until(() => finished(context, bot, 1), 'reply');
      await page.locator('.pinned__tile .sidebar-working').waitFor({ state: 'detached' });
      assert.match(await status.innerText(), /Ready/);
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ---------- reduced motion: static glyph, no pulse ----------
    {
      const { context, bot } = await account(width, 'light', 'motion', { reducedMotion: 'reduce' });
      const { page } = await open(context, bot, 'light', { chat: width >= 761 });
      if (width < 761) await page.getByRole('button', { name: 'Open navigation' }).click();
      await send(context, bot, 'Which pull requests are open in the demo repo?');
      await page.locator('.pinned__tile .sidebar-working .working-glyph').waitFor();
      assert.equal(await page.locator('.working-glyph__cell').first().evaluate(el => getComputedStyle(el).animationName), 'none', 'reduced motion: static glyph');
      assert.equal(await page.locator('.sidebar-working__text').evaluate(el => getComputedStyle(el).animationName), 'none', 'reduced motion: no shimmer');
      await until(() => finished(context, bot, 1), 'reply');
      await context.close();
    }

    // ---------- chat tool stream, step line, details, Activity tab ----------
    {
      const theme = 'light';
      const { context, bot } = await account(width, theme, 'stream');
      const { page, errors } = await open(context, bot, theme);
      if (width < 761) await page.getByRole('button', { name: /^Quinn/ }).first().click();
      await page.getByRole('textbox', { name: 'Message Quinn' }).fill('Which pull requests are open in the demo repo?');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      // The typing indicator is a live step line from the run state.
      const line = page.locator('.live-step__text, .activity-line__text');
      await line.first().waitFor();
      await page.locator('.activity-line__text', { hasText: 'Calling GitHub: list pull requests' }).waitFor();
      await page.locator('.step.is-running .step__label', { hasText: 'GitHub: List pull requests' }).waitFor();
      await oneMark(page, 'step line');
      assert.equal(await page.locator('.live-step-row .activity-line.is-bare').count(), 1, 'the step sits beside the single mark');
      await page.locator('.live-step-row .heartbeat-line.is-inline').waitFor();
      await oneMark(page, 'step line with heartbeat');
      await page.screenshot({ path: path.join(shots, `chat-step-line-${width}.png`) });
      // Running state with the app logo and elapsed time.
      assert.equal(await page.locator('.step.is-running .step__app').count(), 1);
      // A failed call stays visible inline while the run continues.
      await page.locator('.step.is-error .step__label', { hasText: 'Updating a task' }).waitFor();
      await page.locator('.step.is-running .step__label', { hasText: 'Gmail: Fetch emails' }).waitFor();
      await page.locator('.steps__toggle').last().click();
      await oneMark(page, 'running stream');
      await page.screenshot({ path: path.join(shots, `chat-stream-running-${width}.png`) });
      await until(() => finished(context, bot, 1), 'reply');
      await page.locator('.bubble.is-agent', { hasText: 'Two pull requests are open' }).waitFor();
      // Grouped: one collapsed run log with a count, everything reachable by expanding.
      const toggle = page.locator('.steps__toggle').last();
      if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click();
      assert.match(await toggle.innerText(), /6 steps/);
      assert.equal(await page.locator('.step.is-done').count(), 0, 'completed steps fold into the group');
      assert.equal(await page.locator('.step.is-error').count(), 1, 'the failed step stays visible');
      await page.screenshot({ path: path.join(shots, `chat-stream-collapsed-${width}.png`) });
      await toggle.click();
      assert.equal(await page.locator('.step.is-done').count(), 4);
      assert.equal(await page.locator('.step.is-denied').count(), 1, 'the refused shell call is shown');
      const list = page.locator('.step').filter({ has: page.locator('.step__label', { hasText: 'GitHub: List pull requests' }) });
      await list.locator('.tool-detail > summary').click();
      const detail = list.locator('.tool-detail__body');
      await detail.getByText('"title": "Add live activity stream"', { exact: false }).waitFor();
      const listMore = detail.getByRole('button', { name: 'Show more' });
      if (await listMore.count()) await listMore.first().click();
      assert.match(await detail.innerText(), /access_token": "\[redacted\]"/);
      assert.match(await detail.innerText(), /authorization": "\[redacted\]"/);
      const pull = page.locator('.step').filter({ has: page.locator('.step__label', { hasText: 'GitHub: Get a pull request' }) });
      await pull.locator('.tool-detail > summary').click();
      const more = pull.getByRole('button', { name: 'Show more' });
      await more.waitFor();
      const short = (await pull.locator('.tool-detail__pre').last().innerText()).length;
      await more.click();
      assert.ok((await pull.locator('.tool-detail__pre').last().innerText()).length > short, 'Show more reveals the stored result');
      assert.doesNotMatch(await page.locator('.transcript').innerText(), SECRET, 'no secret reaches the page');
      await list.scrollIntoViewIfNeeded();
      await fits(page);
      await page.screenshot({ path: path.join(shots, `chat-stream-expanded-${width}.png`), fullPage: width < 761 });

      // Activity tab: same events, persisted across a reload, no duplicates after replay.
      await page.goto(`${origin}/#bot/${bot.id}/details/activity`);
      await page.reload();
      const tabs = page.locator('.pb-bot-tabs');
      await tabs.waitFor();
      await tabs.getByRole('button', { name: 'Activity', exact: true }).click();
      const feed = page.locator('.activity-feed');
      await feed.locator('.activity-event').first().waitFor();
      assert.equal(await feed.locator('.activity-event').count(), 6);
      assert.match(await feed.locator('.activity-run__count').first().innerText(), /6 steps/);
      assert.match(await feed.innerText(), /GitHub\s+List pull requests/);
      assert.match(await feed.innerText(), /Failed/);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('swarm:event', { detail: { type: 'reconnect' } })));
      await page.waitForTimeout(600);
      assert.equal(await feed.locator('.activity-event').count(), 6, 'replay never duplicates a call');
      await feed.locator('.activity-event').filter({ has: page.locator('.activity-event__label', { hasText: 'List pull requests' }) }).locator('.tool-detail > summary').click();
      assert.doesNotMatch(await feed.innerText(), SECRET);
      await fits(page);
      await page.screenshot({ path: path.join(shots, `activity-tab-${width}.png`), fullPage: width < 761 });
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ---------- watchdog: heartbeat line, then the stall error ----------
    {
      const { context, bot } = await account(width, 'light', 'watchdog');
      const { page, errors } = await open(context, bot, 'light');
      if (width < 761) await page.getByRole('button', { name: /^Quinn/ }).first().click();
      await page.getByRole('textbox', { name: 'Message Quinn' }).fill('This run will stall after the browser step.');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      const beat = page.locator('.transcript .heartbeat-line', { hasText: 'Last step: Computer: Browsing a site (failed)' });
      await beat.waitFor();
      assert.match(await beat.innerText(), /^Still working, \d+s\. Last step: Computer: Browsing a site \(failed\)\./);
      // Merged: the heartbeat is the secondary line of the one indicator, not a second row with its own icon.
      assert.equal(await page.locator('.transcript .heartbeat-line').count(), 1);
      assert.equal(await page.locator('.live-step-row .heartbeat-line.is-inline svg').count(), 0, 'no second icon');
      await page.locator('.live-step-row .live-step__text', { hasText: 'Waiting for model response' }).waitFor();
      await page.locator('.live-step-row .heartbeat-line', { hasText: 'Last step: Computer: Browsing a site (failed)' }).waitFor();
      await oneMark(page, 'heartbeat');
      await page.locator('.step.is-error .step__label', { hasText: 'Browsing a site' }).waitFor();
      await fits(page);
      await page.screenshot({ path: path.join(shots, `heartbeat-${width}.png`) });
      const stalled = page.locator('.transcript').getByText(/Stopped: no progress for \d+ seconds\. Last step: Computer: Browsing a site \(failed/);
      await stalled.first().waitFor({ timeout: 60000 });
      assert.equal(await page.locator('.heartbeat-line').count(), 0, 'the heartbeat stops with the run');
      await page.getByRole('button', { name: 'Retry' }).first().waitFor();
      assert.equal(await page.locator('.first-response__mark').count(), 0, 'no spinner after the stall');
      await fits(page);
      await page.screenshot({ path: path.join(shots, `stall-error-${width}.png`) });
      assert.deepEqual(errors, []);
      await context.close();
    }

    // ---------- failed run: clear error, reason redacted, Retry ----------
    if (width === 1280) {
      const { context, bot } = await account(width, 'light', 'failure');
      const { page } = await open(context, bot, 'light');
      await page.getByRole('textbox', { name: 'Message Quinn' }).fill('Please fail this run.');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      const notice = page.locator('.notice.is-error, .failed-send');
      await notice.first().waitFor({ timeout: 60000 });
      const text = await page.locator('.transcript').innerText();
      assert.match(text, /Something went wrong|Not sent/);
      assert.match(text, /\[redacted\]/);
      assert.doesNotMatch(text, SECRET);
      await page.getByRole('button', { name: 'Retry' }).first().waitFor();
      await page.screenshot({ path: path.join(shots, `error-state-${width}.png`) });
      await context.close();
    }
  }

  // ---------- stale activation reply (regression) ----------
  for (const width of widths) {
    const { context, bot } = await account(width, 'light', before ? 'before' : 'stale');
    const qa = await (await fetch(`http://127.0.0.1:${controlPort}/qa-setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ botId: bot.id }) })).json();
    assert.equal(qa.name, 'QA Test Bot');
    const { page, errors } = await open(context, bot, 'light');
    await page.goto(`${origin}/#bot/${qa.id}`);
    await page.getByRole('button', { name: 'Review agent: QA Test Bot' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('tab', { name: 'Review & activate', exact: true }).click();
    await dialog.getByRole('button', { name: /^Activate QA Test Bot/ }).click();
    await page.getByRole('status').filter({ hasText: 'QA Test Bot is ready' }).first().waitFor();
    await page.goto(`${origin}/#bot/${bot.id}`);
    const questions = [
      ['Explain to me what can the QA bot do', 'QA Test Bot reviews each release candidate'],
      ['What should it check first?', 'Start with sign in and checkout'],
      ['How will it report results?', 'After each run it posts a short summary'],
    ];
    for (const [index, [question, answer]] of questions.entries()) {
      await page.getByRole('textbox', { name: 'Message Quinn' }).fill(question);
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      if (!before) {
        // A one-off activation status never stands in for the reply.
        await page.locator('.bubble.is-user', { hasText: question }).waitFor();
        assert.equal(await page.getByText('QA Test Bot activated.').count(), 0, `turn ${index + 1}: no stale activation text`);
      }
      await until(() => finished(context, bot, index + 1), `reply ${index + 1}`);
      const agent = page.locator('.bubble.is-agent');
      await agent.filter({ hasText: answer }).waitFor();
      if (!before) {
        assert.match(await agent.last().innerText(), new RegExp(answer), `turn ${index + 1} shows its own answer`);
        assert.equal(await agent.filter({ hasText: answer }).count(), 1, `turn ${index + 1}: no reply text reused`);
        assert.equal(await page.getByText('QA Test Bot activated.').count(), 0);
      }
    }
    const replies = (await rows(context, bot)).filter(r => r.body.type === 'message' && r.body.role === 'assistant' && r.body.text.trim()).map(r => r.body.text);
    assert.equal(new Set(replies).size, replies.length, 'every turn has a distinct reply');
    await page.screenshot({ path: path.join(shots, `stale-reply-${before ? 'before' : 'after'}-${width}.png`), fullPage: width < 761 });
    if (!before) assert.deepEqual(errors, []);
    await context.close();
  }
  console.log(`PASS live activity${before ? ' (before capture)' : ''}: sidebar working state, reduced motion, tool stream, step line, details, Activity tab after reload, replay, failed run, stale reply regression`);
} catch (error) {
  console.error(log.split('\n').slice(-60).join('\n'));
  await lastPage?.screenshot({ path: path.join(root, '.context/live-activity-failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  for (const child of children) child.kill();
}
