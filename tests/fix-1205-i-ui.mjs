// Fix 1205-i in the real chat layout:
// 1) While the "Browser open / Watch / Take over" pill is shown, a band in the chat's own surface color (light and
//    dark) fills the slot behind it and fades into the scroll area, so scrolled text is never readable under or
//    beside the controls; opening and closing it moves no message (CLS 0) at 390, 768, 1024 and 1280.
// 2) An Output card whose summary repeats the reply right above it shows only its title, files and actions; an
//    output with its own summary keeps it.
// 3) An older pending connect card shows Connected (no button) once its app is connected, on the live
//    `connections` event and after a reload; other apps keep Connect.
// Real server and app with a local seed (tests/fixtures/fix-1205-i.seed.mts); the cloud computer, outputs and the
// connection list are fixtures. Screenshots: docs/design/fix-1205-i/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const out = path.resolve('docs/design/fix-1205-i'); fs.mkdirSync(out, { recursive: true });
const server = await layoutServer({ seed: 'tests/fixtures/fix-1205-i.seed.mts' });
const { bot, writer, same, own } = server.fixture;
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const computer = active => ({ status: active ? 'running' : 'suspended', orgoId: null, error: null, screens: active ? [{ botId: bot.id, screenId: 'screen' }] : [], provider: 'cloudvm' });
const OWN_SUMMARY = 'Comparison of the three plans by price, seats and support.';

async function open({ width, theme = 'light', target = bot, setup }) {
  const context = await browser.newContext({ viewport: { width, height: width < 500 ? 844 : 800 }, colorScheme: theme, reducedMotion: 'reduce' });
  await context.addCookies([{ name: 'swarm_session', value: 'fixi-test-token', url: server.base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    const Native = window.EventSource;
    window.EventSource = class extends Native { constructor(...a) { super(...a); window.__appEvents = this; } };
    window.__shifts = [];
    new PerformanceObserver(list => { for (const e of list.getEntries()) if (!e.hadRecentInput) window.__shifts.push(e.value); }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.route('**/api/computer', r => r.fulfill({ json: { computer: computer(false) } }));
  await page.route('**/api/bots', async r => {
    const response = await r.fetch(); const body = await response.json();
    body.live = [{ botId: bot.id, isRunning: true, startedAt: Date.now() - 9000, activity: { kind: 'browsing_web', since: Date.now() - 2000 }, awaiting: null, revision: Date.now() + 1e9 }];
    await r.fulfill({ response, json: body });
  });
  if (setup) await setup(page);
  await page.goto(`${server.base}/#bot/${target.id}`);
  await page.locator('.transcript .bubble').first().waitFor();
  await page.waitForFunction(() => window.__appEvents?.readyState === 1);
  await page.waitForTimeout(500);
  return { context, page, errors };
}
const push = (page, event) => page.evaluate(e => window.__appEvents.onmessage({ data: JSON.stringify(e) }), event);
const settle = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 150)))));
const cls = async (page, from) => page.evaluate(n => window.__shifts.slice(n).reduce((s, v) => s + v, 0), from);
const shiftCount = page => page.evaluate(() => window.__shifts.length);

/** Pixels of a page region that differ from the chat surface by more than `tolerance`, skipping one rectangle. */
async function stray(page, region, skip, tolerance) {
  const png = await page.screenshot({ clip: region });
  return page.evaluate(async ({ data, region, skip, tolerance }) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
    const g = canvas.getContext('2d'); g.drawImage(bitmap, 0, 0);
    const px = g.getImageData(0, 0, bitmap.width, bitmap.height).data, scale = bitmap.width / region.width;
    const probe = Object.assign(document.createElement('div'), { style: 'background: var(--color-bg-pane)' }); document.body.append(probe);
    const [r, gg, b] = getComputedStyle(probe).backgroundColor.match(/\d+/g).map(Number); probe.remove();
    let count = 0;
    for (let y = 0; y < bitmap.height; y++) for (let x = 0; x < bitmap.width; x++) {
      const cx = region.x + x / scale, cy = region.y + y / scale;
      if (skip && cx >= skip.left && cx <= skip.right && cy >= skip.top && cy <= skip.bottom) continue;
      const i = (y * bitmap.width + x) * 4;
      if (Math.max(Math.abs(px[i] - r), Math.abs(px[i + 1] - gg), Math.abs(px[i + 2] - b)) > tolerance) count++;
    }
    return count;
  }, { data: png.toString('base64'), region, skip, tolerance });
}

const geometry = page => page.evaluate(() => {
  const t = document.querySelector('.transcript'), r = t.getBoundingClientRect(), pill = document.querySelector('.computer-live')?.getBoundingClientRect();
  return { top: r.top, left: r.left, width: t.clientWidth, viewTop: r.top + t.clientTop, scrollTop: t.scrollTop, max: t.scrollHeight - t.clientHeight,
    pill: pill && { left: pill.left, right: pill.right, top: pill.top, bottom: pill.bottom },
    bubbles: [...t.querySelectorAll('.bubble, .md p')].map(b => Math.round(b.getBoundingClientRect().top * 2) / 2) };
});

try {
  // 1) The pill's band.
  for (const width of [390, 768, 1024, 1280]) for (const theme of ['light', 'dark']) {
    const label = `${width} ${theme}`;
    const { context, page, errors } = await open({ width, theme });
    // Open the pill halfway up the chat: nothing moves.
    await page.evaluate(() => { const t = document.querySelector('.transcript'); t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2); });
    await settle(page);
    const before = await geometry(page);
    let mark = await shiftCount(page);
    await push(page, { type: 'computer', state: computer(true) });
    await page.locator('.computer-live').waitFor(); await settle(page);
    const shown = await geometry(page);
    assert.deepEqual(shown.bubbles, before.bubbles, `${label}: opening the pill moves no message`);
    assert.ok(await cls(page, mark) < 0.001, `${label}: CLS when the pill opens`);
    const band = await page.locator('.computer-live-band').evaluate(el => { const s = getComputedStyle(el), r = el.getBoundingClientRect(); return { top: r.top, height: r.height, events: s.pointerEvents, image: s.backgroundImage, z: Number(s.zIndex) }; });
    assert.equal(Math.round(band.top), Math.round(shown.top), `${label}: the band starts at the top of the chat`);
    assert.ok(band.height >= 53 + 16 && band.events === 'none' && /linear-gradient/.test(band.image), `${label}: a solid band over the slot that fades below it ${JSON.stringify(band)}`);
    // Scroll through the whole chat: the slot beside and under the pill stays the plain chat surface, and the first
    // rows of the scroll area right under the band are faded almost to it.
    const skip = { left: shown.pill.left - 14, right: shown.pill.right + 14, top: shown.pill.top - 14, bottom: shown.pill.bottom + 14 };
    for (let step = 0; step <= 10; step++) {
      await page.evaluate(f => { const t = document.querySelector('.transcript'); t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) * f); }, step / 10);
      await settle(page);
      const g = await geometry(page);
      const slot = { x: g.left, y: g.top, width: g.width, height: 53 };
      assert.equal(await stray(page, slot, skip, 3), 0, `${label} at ${step * 10}%: nothing readable in the slot beside or under the pill`);
      const edge = { x: g.left, y: g.top + 53, width: g.width, height: 3 };
      assert.equal(await stray(page, edge, null, 40), 0, `${label} at ${step * 10}%: text fades out before the band`);
      if (step === 5 && (width === 1024 || width === 390)) await page.screenshot({ path: path.join(out, `browser-pill-band-${width}-${theme}.png`) });
    }
    // Scrolled to the very top, the first message is below the fade, not faded.
    await page.evaluate(() => { document.querySelector('.transcript').scrollTop = 0; }); await settle(page);
    const top = await geometry(page);
    assert.ok(top.bubbles[0] >= top.viewTop + 16, `${label}: the first message starts below the fade (${top.bubbles[0]} vs ${top.viewTop})`);
    if (width !== 1024 && width !== 390) await page.screenshot({ path: path.join(out, `browser-pill-band-top-${width}-${theme}.png`) });
    // Close it halfway up again: nothing moves.
    await page.evaluate(() => { const t = document.querySelector('.transcript'); t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2); });
    await settle(page);
    const beforeClose = await geometry(page);
    mark = await shiftCount(page);
    await push(page, { type: 'computer', state: computer(false) });
    await page.locator('.computer-live').waitFor({ state: 'detached' }); await settle(page);
    assert.equal(await page.locator('.computer-live-band').count(), 0);
    assert.deepEqual((await geometry(page)).bubbles, beforeClose.bubbles, `${label}: closing the pill moves no message`);
    assert.ok(await cls(page, mark) < 0.001, `${label}: CLS when the pill closes`);
    assert.deepEqual(errors, []);
    console.log(`PASS ${label}: browser pill band, nothing readable under or beside the controls, no layout shift`);
    await context.close();
  }

  // 2) Output cards do not repeat the reply.
  const outputs = {
    job_fixi_same: { summary: same, title: 'Output' },
    job_fixi_own: { summary: OWN_SUMMARY, title: 'Output' },
  };
  const outputRoutes = async page => {
    await page.route('**/api/handoff-settings', r => r.fulfill({ json: { settings: { enabled: true } } }));
    await page.route('**/api/outputs/by-job/*', r => {
      const jobId = decodeURIComponent(new URL(r.request().url()).pathname.split('/').pop());
      const o = outputs[jobId];
      if (!o) return r.fulfill({ status: 404, json: { error: 'Not found' } });
      return r.fulfill({ json: { terminal: true, output: { id: `out_${jobId}`, userId: 'fixi-owner', botId: writer.id, jobId, taskId: null, source: 'run', status: 'final', revision: 1, title: o.title, summary: o.summary,
        parts: [{ id: 'p_body', kind: 'text', name: 'body', chars: o.summary.length, sha256: 'fixture' }, { id: 'p_file', kind: 'file', name: jobId === 'job_fixi_same' ? 'launch-notes.md' : 'plans.xlsx', mimeType: 'text/plain', size: 120, sha256: 'fixture' }],
        provenance: { declaredBy: 'auto' }, contentHash: 'fixture', createdAt: Date.now(), finalizedAt: Date.now() } } });
    });
  };
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const label = `${width} ${theme}`;
    const { context, page, errors } = await open({ width, theme, target: writer, setup: outputRoutes });
    await page.locator('.ho-output-card').nth(1).waitFor();
    const cards = await page.locator('.ho-output-card').evaluateAll(nodes => nodes.map(n => ({ text: n.innerText, summary: n.querySelector('.ho-summary')?.innerText ?? null,
      chips: [...n.querySelectorAll('.ho-chip')].map(c => c.textContent), actions: [...n.querySelectorAll('button, a')].map(a => a.textContent), more: !!n.querySelector('[aria-expanded]') })));
    assert.equal(cards.length, 2);
    assert.equal(cards[0].summary, null, `${label}: the card under the reply does not repeat it`);
    assert.ok(!cards[0].text.includes('launch notes') && !cards[0].text.includes('ships on Friday'), `${label}: no reply text in the card`);
    assert.deepEqual(cards[0].chips, ['1 file']); assert.deepEqual(cards[0].actions, ['Send to agent', 'Open']); assert.equal(cards[0].more, false);
    assert.equal(cards[1].summary, OWN_SUMMARY, `${label}: an output with its own summary keeps it`);
    assert.deepEqual(cards[1].chips, ['1 file']); assert.deepEqual(cards[1].actions, ['Send to agent', 'Open']);
    // The reply itself reads once on the page.
    assert.equal(await page.getByText('The release ships on Friday', { exact: false }).count(), 1, `${label}: the reply text appears once`);
    await page.locator('.ho-output-card').first().evaluate(el => el.scrollIntoView({ block: 'center' })); await settle(page);
    await page.screenshot({ path: path.join(out, `output-card-${width}-${theme}.png`) });
    assert.deepEqual(errors, []);
    console.log(`PASS ${label}: Output card shows title, files and actions without repeating the reply; its own summary stays`);
    await context.close();
  }

  // 3) Older pending connect cards follow the current connection state.
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const label = `${width} ${theme}`;
    let list = { connections: [], connected: [], connectedCount: 0 }, reads = 0;
    const routes = async page => { await page.route('**/api/apps/connections', r => { reads++; return r.fulfill({ json: list }); }); };
    const { context, page, errors } = await open({ width, theme, target: writer, setup: routes });
    const hn = page.locator('.connect-card').filter({ hasText: 'Hacker News' }), gmail = page.locator('.connect-card').filter({ hasText: 'Gmail' });
    await hn.getByRole('button', { name: 'Connect', exact: true }).waitFor();
    await gmail.getByRole('button', { name: 'Connect', exact: true }).waitFor();
    await page.waitForTimeout(300);
    assert.ok(reads >= 1 && reads <= 2, `${label}: one shared read of the connection list for both cards (${reads})`);
    const state = async card => card.evaluate(el => ({ title: el.querySelector('.card__title')?.textContent, buttons: [...el.querySelectorAll('button')].map(b => b.textContent), outcome: el.querySelector('.card__outcome')?.textContent ?? null, resolved: el.classList.contains('is-resolved') }));
    // The Bot enables the no sign-in app in a later turn: the server announces a connection change.
    list = { ...list, noAuthConnected: ['hackernews'] };
    await push(page, { type: 'connections' });
    await hn.locator('.card__outcome').waitFor();
    assert.deepEqual(await state(hn), { title: 'Hacker News', buttons: [], outcome: 'Hacker News connected', resolved: true }, `${label}: live, the older card reads Connected`);
    assert.match(await hn.innerText(), /No login needed/);
    assert.deepEqual((await state(gmail)).buttons, ['Skip', 'Connect'], `${label}: an app that is not connected keeps Connect`);
    await hn.evaluate(el => el.scrollIntoView({ block: 'start' })); await settle(page);
    await page.screenshot({ path: path.join(out, `connect-cards-live-${width}-${theme}.png`) });
    // After a reload, straight from the connection list.
    await page.reload();
    await hn.locator('.card__outcome').waitFor();
    assert.deepEqual(await state(hn), { title: 'Hacker News', buttons: [], outcome: 'Hacker News connected', resolved: true }, `${label}: after a reload the card reads Connected`);
    assert.deepEqual((await state(gmail)).buttons, ['Skip', 'Connect']);
    // An account connected elsewhere (Settings) resolves the normal app's card the same way.
    list = { ...list, connected: ['gmail'], connectedCount: 1 };
    await push(page, { type: 'connections' });
    await gmail.locator('.card__outcome').waitFor();
    assert.deepEqual(await state(gmail), { title: 'Gmail', buttons: [], outcome: 'Gmail connected', resolved: true }, `${label}: a connected account resolves its card`);
    await hn.evaluate(el => el.scrollIntoView({ block: 'start' })); await settle(page);
    await page.screenshot({ path: path.join(out, `connect-cards-reload-${width}-${theme}.png`) });
    assert.deepEqual(errors, []);
    console.log(`PASS ${label}: older connect cards read Connected live and after a reload; others keep Connect`);
    await context.close();
  }
  console.log('ALL PASS');
} finally {
  await browser.close();
  await server.close();
}
