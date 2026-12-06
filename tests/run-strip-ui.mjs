// S7 run outcome strip UI (MPR-13.1, MPR-13.2, MPR-12.1, PAR-54): the "strip" parity scenario at
// 390 and 1280 wide, light and dark. Checks the 7 dots and their exact tooltips (B2.1, B2.3), the
// week count and "Next:" staying visible, dots that wrap without overflow, hover tooltips at 1280
// and tap to reveal at 390, and the running row "Running for <n> min, last step <age> ago: <step>"
// with no spinner (B2.2). Screenshots go to .context/run-strip/. No network, no keys.
//   npm run build -w web && node tests/run-strip-ui.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const evidence = path.join(root, '.context/run-strip');
fs.mkdirSync(evidence, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }

const DOTS = ['Ran', 'Quiet: nothing new', "Failed: couldn't deliver the report", 'Missed: Swarm was offline', 'Failed: gmail returned 503', 'Skipped: its previous run is still going', 'Ran'];
const STEP = 'Reading Gmail: unread from this week';
const RUNNING = new RegExp(`^Running for \\d+ min, last step \\d+ (sec|min|hr) ago: ${STEP}$`);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-run-strip-ui-'));
const infoFile = path.join(temp, 'info.json');
const logs = [];
const child = spawn(process.execPath, ['scripts/apple-screenshot-server.mjs', '--port', String(await freePort()), '--info', infoFile, '--scenario', 'strip'],
  { cwd: root, env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
for (const s of [child.stdout, child.stderr]) s.on('data', d => logs.push(String(d)));
const stop = async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); } fs.rmSync(temp, { recursive: true, force: true }); };
for (let i = 0; i < 1200 && !fs.existsSync(infoFile) && child.exitCode === null; i++) await sleep(100);
if (!fs.existsSync(infoFile)) { await stop(); throw new Error(`Demo server did not start:\n${logs.join('').slice(-4000)}`); }
const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [];
let views = 0;
try {
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const view = `${width}-${theme}`, phone = width <= 760;
    const context = await browser.newContext({ viewport: { width, height: phone ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC',
      hasTouch: phone, isMobile: phone });
    await context.addCookies([{ name: 'swarm_session', value: info.session, url: info.base }]);
    const page = await context.newPage();
    try {
      await page.goto(`${info.base}/#${info.fragment}`);
      const strip = page.locator('.run-strip').first();
      await strip.waitFor({ state: 'visible', timeout: 20_000 });
      const dots = strip.locator('.run-strip__dot');
      assert.equal(await dots.count(), 7, `${view}: 7 dots`);
      assert.deepEqual(await dots.evaluateAll(els => els.map(e => e.getAttribute('aria-label'))), DOTS, `${view}: dot tooltips, oldest first`);
      assert.deepEqual(await dots.evaluateAll(els => els.map(e => e.dataset.tip)), DOTS);
      // Text beside the dots stays visible inside the viewport.
      for (const text of ['3 of 7 ran this week', info.expect[2]]) {
        const el = strip.getByText(text, { exact: true });
        assert.ok(await el.isVisible(), `${view}: "${text}" visible`);
        const box = await el.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= width, `${view}: "${text}" inside the viewport`);
      }
      assert.match(info.expect[2], /^Next: (Today|Tomorrow) \d{1,2}:00 (AM|PM)$/);
      // Dots wrap and nothing overflows the row.
      const layout = await strip.evaluate(el => ({ wrap: getComputedStyle(el.querySelector('.run-strip__dots')).flexWrap, outer: getComputedStyle(el).flexWrap, overflow: el.scrollWidth - el.clientWidth, right: el.getBoundingClientRect().right }));
      assert.equal(layout.wrap, 'wrap', `${view}: dots wrap`); assert.equal(layout.outer, 'wrap');
      assert.ok(layout.overflow <= 0 && layout.right <= width, `${view}: no horizontal overflow (${JSON.stringify(layout)})`);
      const narrow = await strip.evaluate(el => { const ol = el.querySelector('.run-strip__dots'); ol.style.maxWidth = '80px'; const rows = new Set([...ol.children].map(li => Math.round(li.getBoundingClientRect().top))).size; ol.style.maxWidth = ''; return rows; });
      assert.ok(narrow > 1, `${view}: dots wrap onto more rows when space is short`);
      const failed = dots.nth(2);
      if (phone) {
        // Tap to reveal; no hover tooltip at phone widths.
        assert.equal(await failed.evaluate(el => getComputedStyle(el, '::after').content), 'none');
        await failed.tap();
        const tip = strip.locator('.run-strip__tip');
        await tip.waitFor({ state: 'visible' });
        assert.equal(await tip.innerText(), "Failed: couldn't deliver the report");
        const tipBox = await tip.boundingBox();
        assert.ok(tipBox && tipBox.x + tipBox.width <= width, `${view}: revealed text fits`);
        await failed.tap();
        assert.equal(await tip.count(), 0, `${view}: a second tap hides it`);
      } else {
        await failed.hover();
        assert.equal(await failed.evaluate(el => getComputedStyle(el, '::after').content), `"Failed: couldn't deliver the report"`, `${view}: hover tooltip`);
      }
      await page.screenshot({ path: path.join(evidence, `strip-${view}.png`) });
      if (!phone) await page.mouse.move(0, 0);

      // Run view: History lists the running row with its last step, and the undelivered run.
      await page.getByText('History', { exact: true }).click();
      const rows = page.locator('.routine-history .work-row');
      await rows.first().waitFor({ state: 'visible', timeout: 20_000 });
      const running = rows.filter({ hasText: STEP }).first();
      const runningLine = (await running.locator('.work-meta').first().innerText()).split(' · ')[0];
      assert.match(runningLine, RUNNING, `${view}: running row reads B2.2`);
      assert.equal(await running.locator('[role="progressbar"], .spinner, [class*="spin"]').count(), 0, `${view}: no spinner`);
      assert.ok(await running.locator('.work-meta').first().isVisible());
      const undelivered = rows.filter({ hasText: "Failed: couldn't deliver the report" });
      assert.equal(await undelivered.count(), 1, `${view}: the undelivered run row`);
      const skipped = rows.filter({ hasText: 'Skipped: its previous run is still going' });
      assert.equal(await skipped.count(), 1);
      assert.equal(await skipped.getByRole('button', { name: 'Run details' }).count(), 0, `${view}: a skipped occurrence has no run to open`);
      for (const text of ['Ran', 'Quiet: nothing new', 'Missed: Swarm was offline', 'Failed: gmail returned 503']) {
        assert.ok(await rows.filter({ hasText: text }).count() >= 1, `${view}: history row "${text}"`);
      }
      const lineBox = await running.locator('.work-meta').first().boundingBox();
      assert.ok(lineBox && lineBox.x + lineBox.width <= width, `${view}: the running line fits`);
      await running.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(evidence, `history-${view}.png`) });
      console.log(`ok ${view}`);
      views++;
    } catch (e) {
      failures.push(`${view}: ${e.message}`);
      await page.screenshot({ path: path.join(evidence, `failed-${view}.png`) }).catch(() => {});
    } finally { await context.close(); }
  }
} finally {
  await browser.close();
  await stop();
}
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
console.log(`Run strip UI passed: ${views} views. Screenshots: .context/run-strip`);
