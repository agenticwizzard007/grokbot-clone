// Follow-ups UI (S12, PAR-17, PAR-53, B8.3 to B8.7): the "Follow-ups" list in Bot settings and the follow-up event
// rows in chat are readable at 390 and 1280 wide with no clipped text, and Cancel cancels a waiting follow-up.
// Seeds tests/fixtures/parity-scenarios/waits.mts through scripts/apple-screenshot-server.mjs. Needs a web build.
//
//   npm run build -w web && node tests/wait-kinds-ui.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const evidence = path.join(root, '.context/wait-kinds-ui');
fs.mkdirSync(evidence, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }

async function startServer() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-wait-kinds-ui-'));
  const info = path.join(temp, 'info.json');
  const logs = [];
  const child = spawn(process.execPath, ['scripts/apple-screenshot-server.mjs', '--port', String(await freePort()), '--info', info, '--scenario', 'waits'],
    { cwd: root, env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [child.stdout, child.stderr]) s.on('data', d => logs.push(String(d)));
  const stop = async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); } fs.rmSync(temp, { recursive: true, force: true }); };
  for (let i = 0; i < 1200 && !fs.existsSync(info) && child.exitCode === null; i++) await sleep(100);
  if (!fs.existsSync(info)) { await stop(); throw new Error(`Demo server did not start:\n${logs.join('').slice(-4000)}`); }
  return { ...JSON.parse(fs.readFileSync(info, 'utf8')), stop };
}

/** In the page: elements whose text is cut off (overflowing their box or the viewport). */
function clipped(selector) {
  return [...document.querySelectorAll(selector)].flatMap(el => {
    const r = el.getBoundingClientRect();
    const cut = el.scrollWidth > el.clientWidth + 1 || r.right > innerWidth + 0.5 || r.left < -0.5;
    return cut ? [`${el.className}: ${el.textContent?.slice(0, 80)} (${Math.round(r.left)}..${Math.round(r.right)}, scroll ${el.scrollWidth} > ${el.clientWidth})`] : [];
  });
}

async function waitFor(page, fn, arg, what) {
  for (let i = 0; i < 100; i++) { if (await page.evaluate(fn, arg)) return; await sleep(100); }
  throw new Error(`Timed out waiting for ${what}`);
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const server = await startServer();
let passed = 0;
try {
  const chat = server.fragment.replace(/\/settings\/routines$/, '');
  // 1280 first (read only), then 390, which also cancels.
  for (const width of [1280, 390]) {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' });
    await context.addCookies([{ name: 'swarm_session', value: server.session, url: server.base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(String(e)));

    // Bot settings: Follow-ups list (B8.7).
    await page.goto(`${server.base}/#${server.fragment}`, { waitUntil: 'domcontentloaded' });
    await waitFor(page, () => document.querySelectorAll('.follow-ups__item').length === 2, null, 'two follow-ups');
    const list = await page.evaluate(() => ({
      heading: document.querySelector('.follow-ups__title')?.textContent,
      items: [...document.querySelectorAll('.follow-ups__item')].map(el => ({
        status: el.getAttribute('data-wait-status'), text: el.innerText, cancel: !!el.querySelector('button'),
        label: el.querySelector('button')?.getAttribute('aria-label') ?? null,
        box: (() => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right }; })(),
      })),
    }));
    assert.equal(list.heading, 'Follow-ups');
    const [waiting, fired] = list.items;
    assert.equal(waiting.status, 'waiting');
    assert.match(waiting.text, /When shop\.example shows "In stock"/);
    assert.match(waiting.text, /Waiting, by .+ at the latest/);
    assert.match(waiting.text, /Tell them the blue kettle is back in stock/);
    assert.ok(waiting.cancel, 'a waiting follow-up has Cancel');
    assert.equal(waiting.label, 'Cancel follow-up: When shop.example shows "In stock"');
    assert.equal(fired.status, 'fired');
    assert.match(fired.text, /Fired /);
    assert.ok(!fired.cancel, 'a fired follow-up has no Cancel');
    for (const item of list.items) assert.ok(item.box.left >= 0 && item.box.right <= width, `${width}: item inside the viewport`);
    assert.deepEqual(await page.evaluate(clipped, '.follow-ups__text, .follow-ups__title, .follow-ups__item .cfg-btn'), [], `${width}: no clipped text in Follow-ups`);
    const button = await page.evaluate(() => { const r = document.querySelector('.follow-ups__item button').getBoundingClientRect(); return { w: r.width, h: r.height }; });
    assert.ok(button.h >= 32 && button.w >= 44, `${width}: Cancel is a usable target (${button.w}x${button.h})`);
    await page.screenshot({ path: path.join(evidence, `follow-ups-${width}.png`), fullPage: true });

    if (width === 390) {
      await page.getByRole('button', { name: 'Cancel follow-up: When shop.example shows "In stock"' }).click();
      await waitFor(page, () => document.querySelector('.follow-ups__item')?.getAttribute('data-wait-status') === 'cancelled'
        || [...document.querySelectorAll('.follow-ups__item')].every(el => el.getAttribute('data-wait-status') !== 'waiting'), null, 'the follow-up to be cancelled');
      const after = await page.evaluate(() => [...document.querySelectorAll('.follow-ups__item')].map(el => ({ status: el.getAttribute('data-wait-status'), text: el.innerText, cancel: !!el.querySelector('button') })));
      const cancelled = after.find(i => i.status === 'cancelled');
      assert.ok(cancelled, 'the cancelled follow-up stays listed');
      assert.match(cancelled.text, /Cancelled/);
      assert.ok(after.every(i => !i.cancel), 'no Cancel left');
      await page.screenshot({ path: path.join(evidence, 'follow-ups-390-cancelled.png'), fullPage: true });
    }

    // Chat: the follow-up event rows (B8.3, B8.4).
    await page.goto(`${server.base}/#${chat}`, { waitUntil: 'domcontentloaded' });
    await waitFor(page, () => [...document.querySelectorAll('.system-event')].some(el => el.innerText.includes("Follow-up: it's")), null, 'the follow-up rows');
    const rows = await page.evaluate(() => [...document.querySelectorAll('.system-event')].map(el => el.innerText.trim()));
    assert.ok(rows.some(t => /^Scout will follow up when shop\.example shows "In stock", or by .+ at the latest\.$/.test(t)), `${width}: B8.3 row: ${JSON.stringify(rows)}`);
    assert.ok(rows.some(t => /^Scout will follow up at \d{1,2}:\d{2} [AP]M\.$/.test(t)), `${width}: B8.3 time row`);
    assert.ok(rows.some(t => /^Follow-up: it's \d{1,2}:\d{2} [AP]M\.$/.test(t)), `${width}: B8.4 row`);
    assert.deepEqual(await page.evaluate(clipped, '.system-event'), [], `${width}: no clipped follow-up rows`);
    await page.screenshot({ path: path.join(evidence, `chat-${width}.png`) });
    assert.deepEqual(errors, [], `${width}: page errors`);
    console.log(`ok follow-ups ${width}`);
    passed++;
    await context.close();
  }
} finally {
  await browser.close();
  await server.stop();
}
assert.equal(passed, 2);
console.log(`Follow-ups UI passed at 390 and 1280. Screenshots: ${path.relative(root, evidence)}`);
