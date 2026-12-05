// Fix 1205-g in the real chat layout:
// 1) The "Browser open / Watch / Take over" pill never covers transcript text. While it is shown the transcript
//    reserves its height at the top of the scroll area, and opening or closing it moves no message (CLS 0), at
//    390, 768, 1024 and 1280, scrolled to the top (where it used to hide the first bubble) and at the bottom.
// 2) A long sidebar status ("Waiting for Claude (Opus) ...") stays on one line with an ellipsis, the timer stays
//    visible and the row height does not change (CLS 0 in the sidebar).
// Real server and app with a local seed (tests/fixtures/fix-1205-b.seed.mts); the cloud computer and the live run are
// fixture events pushed through the app's own event stream. Screenshots: docs/design/fix-1205-g/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const out = path.resolve('docs/design/fix-1205-g'); fs.mkdirSync(out, { recursive: true });
const server = await layoutServer({ seed: 'tests/fixtures/fix-1205-b.seed.mts' });
const { bot } = server.fixture;
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const computer = active => ({ status: active ? 'running' : 'suspended', orgoId: null, error: null, screens: active ? [{ botId: bot.id, screenId: 'screen' }] : [], provider: 'cloudvm' });
const LONG = 'Waiting for Claude (Opus) to finish reviewing the quarterly report draft';

async function open({ width, theme = 'light' }) {
  const context = await browser.newContext({ viewport: { width, height: width < 500 ? 844 : 800 }, colorScheme: theme, reducedMotion: 'reduce' });
  await context.addCookies([{ name: 'swarm_session', value: 'fixb-test-token', url: server.base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    // Keep the app's event stream so the test can deliver fixture events through it; record layout shifts.
    const Native = window.EventSource;
    window.EventSource = class extends Native { constructor(...a) { super(...a); window.__appEvents = this; } };
    window.__shifts = [];
    new PerformanceObserver(list => { for (const e of list.getEntries()) if (!e.hadRecentInput) window.__shifts.push({ value: e.value, sources: (e.sources ?? []).map(s => s.node?.className ?? String(s.node?.nodeName)) }); }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.route('**/api/computer', r => r.fulfill({ json: { computer: computer(false) } }));
  await page.route('**/api/bots', async r => {
    const response = await r.fetch(); const body = await response.json();
    body.live = [{ botId: bot.id, isRunning: true, startedAt: Date.now() - 9000, activity: { kind: 'browsing_web', since: Date.now() - 2000 }, awaiting: null, revision: Date.now() + 1e9 }];
    await r.fulfill({ response, json: body });
  });
  await page.goto(`${server.base}/#bot/${bot.id}`);
  await page.locator('.output-image').nth(1).waitFor();
  await page.waitForFunction(() => window.__appEvents?.readyState === 1);
  await page.waitForTimeout(500);
  return { context, page, errors };
}
const push = (page, event) => page.evaluate(e => window.__appEvents.onmessage({ data: JSON.stringify(e) }), event);
const shiftsSince = async (page, mark) => page.evaluate(n => window.__shifts.slice(n), mark);
const shiftCount = page => page.evaluate(() => window.__shifts.length);
const settle = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150)))));

/** Message positions, and whether any message text sits under the pill. */
const layout = page => page.evaluate(() => {
  const t = document.querySelector('.transcript'), tr = t.getBoundingClientRect();
  const viewTop = tr.top + t.clientTop, viewBottom = viewTop + t.clientHeight;
  const pill = document.querySelector('.computer-live')?.getBoundingClientRect() ?? null;
  const texts = [...t.querySelectorAll('.bubble, .md p, .md li, .step__label, .steps__toggle')];
  const covered = [];
  if (pill) for (const el of texts) for (const r of el.getClientRects()) {
    const top = Math.max(r.top, viewTop), bottom = Math.min(r.bottom, viewBottom);
    if (bottom - top > 0.5 && r.right > pill.left && r.left < pill.right && top < pill.bottom - 0.5 && bottom > pill.top + 0.5) covered.push(el.textContent.slice(0, 40));
  }
  // Every point of the pill hits the pill itself, never a message under it.
  const hits = [];
  if (pill) for (const fx of [0.1, 0.3, 0.5, 0.7, 0.9]) for (const fy of [0.2, 0.5, 0.8]) {
    const el = document.elementFromPoint(pill.left + pill.width * fx, pill.top + pill.height * fy);
    if (!el?.closest('.computer-live')) hits.push(el?.className);
  }
  return {
    bubbles: [...t.querySelectorAll('.bubble')].map(b => Math.round(b.getBoundingClientRect().top * 2) / 2),
    box: [tr.top, tr.height, tr.left, tr.width].map(Math.round), viewTop: Math.round(viewTop), scrollTop: t.scrollTop,
    atBottom: t.scrollHeight - t.scrollTop - t.clientHeight < 2, pill: pill && { top: pill.top, bottom: pill.bottom, left: pill.left, right: pill.right }, covered, hits,
    overflowX: document.documentElement.scrollWidth > innerWidth,
  };
});

try {
  // 1) The browser pill reserves its own slot.
  for (const width of [390, 768, 1024, 1280]) for (const where of ['top', 'bottom']) {
    const theme = where === 'top' && (width === 390 || width === 1280) ? 'dark' : 'light';
    const { context, page, errors } = await open({ width, theme });
    assert.equal(await page.locator('.computer-live').count(), 0);
    if (where === 'top') { await page.evaluate(() => { document.querySelector('.transcript').scrollTop = 0; }); await settle(page); }
    const before = await layout(page);
    if (where === 'bottom') assert.ok(before.atBottom, `${width}: the chat opened at the latest message`);

    let mark = await shiftCount(page);
    await push(page, { type: 'computer', state: computer(true) });
    await page.locator('.computer-live').waitFor();
    await settle(page);
    const shown = await layout(page);
    const label = `${width} ${where}`;
    assert.deepEqual(shown.bubbles, before.bubbles, `${label}: opening the pill moves no message`);
    assert.deepEqual(shown.box, before.box, `${label}: the transcript keeps its box`);
    assert.ok(shown.pill.top >= shown.box[0] - 0.5 && shown.pill.bottom <= shown.viewTop + 0.5, `${label}: the pill sits in the reserved slot above the scroll area (${JSON.stringify(shown.pill)} view top ${shown.viewTop})`);
    assert.deepEqual(shown.covered, [], `${label}: no message text under the pill`);
    assert.deepEqual(shown.hits, [], `${label}: every point of the pill is the pill`);
    assert.equal(shown.overflowX, false);
    if (where === 'bottom') assert.ok(shown.atBottom, `${label}: still at the latest message`);
    const opening = await shiftsSince(page, mark);
    assert.ok(opening.reduce((s, e) => s + e.value, 0) < 0.001, `${label}: CLS when the pill opens ${JSON.stringify(opening)}`);
    // Watch and Take over stay usable.
    for (const name of [`Watch ${bot.name}'s browser`, `Take over ${bot.name}'s browser`]) {
      const button = page.getByRole('button', { name });
      assert.ok(await button.isVisible() && await button.isEnabled(), `${label}: ${name}`);
      const b = await button.boundingBox(); assert.ok(b.height >= 32 && b.x >= 0 && b.x + b.width <= width, `${label}: ${name} fits`);
    }
    if (where === 'top' || width === 1024) await page.screenshot({ path: path.join(out, `browser-pill-${width}-${where}-${theme}.png`) });

    // Scrolling under the slot: the first message can be read in full right under the pill.
    if (where === 'top') {
      await page.evaluate(() => { document.querySelector('.transcript').scrollTop = 0; }); await settle(page);
      const first = await layout(page);
      assert.deepEqual(first.covered, [], `${label}: scrolled to the very top, the first bubble is below the pill`);
      assert.ok(first.bubbles[0] >= first.viewTop, `${label}: the first bubble starts in view`);
    }

    const beforeClose = await layout(page);
    mark = await shiftCount(page);
    await push(page, { type: 'computer', state: computer(false) });
    await page.locator('.computer-live').waitFor({ state: 'detached' });
    await settle(page);
    const closed = await layout(page);
    assert.deepEqual(closed.bubbles, beforeClose.bubbles, `${label}: closing the pill moves no message`);
    assert.deepEqual(closed.box, before.box, `${label}: the transcript keeps its box after closing`);
    if (where === 'bottom') assert.ok(closed.atBottom, `${label}: still at the latest message after closing`);
    const closing = await shiftsSince(page, mark);
    assert.ok(closing.reduce((s, e) => s + e.value, 0) < 0.001, `${label}: CLS when the pill closes ${JSON.stringify(closing)}`);
    assert.deepEqual(errors, []);
    console.log(`PASS ${label}: the browser pill covers no text, opens and closes without layout shift`);
    await context.close();
  }

  // 2) A long sidebar status stays on one line.
  for (const width of [1280, 1024, 768, 390]) for (const theme of ['light', 'dark']) {
    const { context, page, errors } = await open({ width, theme });
    if (width < 761) { await page.getByRole('button', { name: 'Open navigation' }).click(); await page.waitForTimeout(500); }
    const tile = page.locator('.pinned__tile');
    await tile.locator('.sidebar-working').waitFor();
    const measure = () => tile.evaluate(el => {
      const status = el.querySelector('.sidebar-status'), text = el.querySelector('.sidebar-working__text') ?? status, time = el.querySelector('.sidebar-working__time');
      const s = getComputedStyle(text), lh = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.3;
      const sr = status.getBoundingClientRect(), tr = text.getBoundingClientRect(), tm = time?.getBoundingClientRect();
      return { tile: Math.round(el.getBoundingClientRect().height * 2) / 2, status: Math.round(sr.height * 2) / 2, lines: Math.round(tr.height / lh), ellipsis: s.textOverflow,
        truncated: text.scrollWidth > text.clientWidth + 1, time: time?.textContent ?? null, timeVisible: !!tm && tm.width > 0 && tm.right <= sr.right + 1 && tm.left >= tr.right - 1 && time.scrollWidth <= time.clientWidth + 1,
        title: status.getAttribute('title'), full: el.querySelector('.sidebar-working__full')?.textContent };
    });
    const short = await measure();
    const mark = await shiftCount(page);
    await push(page, { type: 'live', state: { botId: bot.id, isRunning: true, startedAt: Date.now() - 75_000, activity: { kind: 'thinking', detail: LONG, since: Date.now() - 4000 }, awaiting: null, revision: Date.now() + 2e9 } });
    await page.waitForFunction(() => /Waiting for Claude/.test(document.querySelector('.pinned__tile .sidebar-working__full')?.textContent ?? ''));
    await settle(page);
    const long = await measure();
    const label = `${width} ${theme}`;
    assert.equal(long.lines, 1, `${label}: one line (${long.lines})`);
    assert.equal(long.ellipsis, 'ellipsis', `${label}: a long status ends in an ellipsis`);
    assert.equal(long.timeVisible, true, `${label}: the timer stays visible (${long.time})`);
    assert.match(long.time, /^1m$/);
    assert.equal(long.tile, short.tile, `${label}: the row keeps its height`);
    assert.equal(long.status, short.status, `${label}: the status keeps its height`);
    assert.equal(long.title, LONG, `${label}: the full status on hover`);
    assert.equal(long.full, LONG, `${label}: the full status for assistive tech`);
    const shifts = (await shiftsSince(page, mark)).filter(e => e.sources.some(s => /sidebar|pinned|bot-row|nav/.test(s)));
    assert.ok(shifts.reduce((s, e) => s + e.value, 0) < 0.001, `${label}: no sidebar layout shift ${JSON.stringify(shifts)}`);
    await tile.screenshot({ path: path.join(out, `sidebar-long-status-${width}-${theme}.png`) });
    assert.deepEqual(errors, []);
    console.log(`PASS ${label}: long sidebar status on one line, timer visible (${long.time}), stable row height${long.truncated ? ', ellipsis' : ''}`);
    await context.close();
  }
  console.log('ALL PASS');
} finally {
  await browser.close();
  await server.close();
}
