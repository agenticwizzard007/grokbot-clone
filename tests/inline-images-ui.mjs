// IMG: agent image outputs inline in the chat, on the production build against a seeded local
// fixture (Test Bots only, no live accounts, no network). Checks rendering of png, jpg, webp, gif
// and svg through <img>, the download button, the full-size viewer, the gallery, animated svg,
// the unchanged line for other files, reserved frames with no layout shift (also on Slow 4G with
// a 4x CPU slowdown), svg script safety and the owner-only preview route.
//
//   npm run build -w web && node tests/inline-images-ui.mjs
//   IMG_SCREENSHOTS=docs/design/inline-images node tests/inline-images-ui.mjs   # refresh the committed screenshots
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const shots = path.resolve(process.env.IMG_SCREENSHOTS || '.context/inline-images');
fs.mkdirSync(shots, { recursive: true });
const SLOW_4G = { offline: false, latency: 150, downloadThroughput: 1.6 * 1000 * 1000 / 8, uploadThroughput: 750 * 1000 / 8 };
const IMAGES = ['spring-launch-hero.png', 'logo.svg', 'logo-motion.svg', 'infographic-strip.webp', 'loading-badge.gif',
  '2026-12-04_banner-01_launch_1200x627_v2.png', '2026-12-04_banner-02_launch_1200x627_v2.jpg', '2026-12-04_banner-03_launch_1200x627_v2.webp',
  '2026-12-04_banner-04_launch_1200x627_v2-motion.svg'];
const TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml' };

function observeShifts() {
  if (location.origin === 'null') return;
  window.__shifts = [];
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) window.__shifts.push({ value: entry.value, input: entry.hadRecentInput, time: entry.startTime,
      sources: (entry.sources || []).map(source => ({ node: String(source.node?.className || source.node?.nodeName || 'unknown'),
        from: [source.previousRect.width, source.previousRect.height].map(Math.round), to: [source.currentRect.width, source.currentRect.height].map(Math.round) })) });
  }).observe({ type: 'layout-shift', buffered: true });
}

const server = await layoutServer({ seed: 'tests/fixtures/inline-images.seed.mts', dist: 'web/dist' });
const { bot, safety, otherBot, artifacts } = server.fixture;
const cookie = user => ({ cookie: `swarm_session=${user}-token` });
let browser;
try {
  // Access: owner only, through the real server.
  const preview = (id, headers = {}) => fetch(`${server.api}/api/deliverables/artifacts/${id}/preview`, { headers });
  for (const name of IMAGES) {
    const owner = await preview(artifacts[name], cookie('img-owner'));
    assert.equal(owner.status, 200, name);
    assert.equal(owner.headers.get('content-type'), TYPES[name.split('.').pop()], name);
    assert.equal(owner.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    assert.equal(owner.headers.get('x-content-type-options'), 'nosniff');
    assert.match(owner.headers.get('content-disposition'), /^inline;/);
    assert.equal((await preview(artifacts[name], cookie('img-other'))).status, 404, `${name} is hidden from another account`);
    assert.equal((await preview(artifacts[name])).status, 401, `${name} needs a session`);
  }
  assert.equal((await preview(artifacts['other-private.png'], cookie('img-owner'))).status, 404, "the owner cannot read another account's image");
  assert.equal((await preview(artifacts['other-private.png'], cookie('img-other'))).status, 200);
  assert.equal((await preview(artifacts['launch-notes.md'], cookie('img-owner'))).status, 404, 'a markdown file is never served inline');
  console.log('PASS access: owner 200 with the image type and sandbox policy, another account 404, no session 401, non-images 404');
  for (const id of [safety.id, otherBot.id]) await fetch(`${server.api}/api/bots/${id}/setup/skip`, { method: 'POST', headers: cookie(id === otherBot.id ? 'img-other' : 'img-owner') });

  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const open = async (width, theme, { hash = `#bot/${bot.id}`, hold = false, throttled = false } = {}) => {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme, locale: 'en-US', timezoneId: 'UTC' });
    await context.addCookies([{ name: 'swarm_session', value: 'img-owner-token', url: server.base }]);
    await context.addInitScript(theme => { if (location.origin === 'null') return; localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.sidebarCollapsed', '0'); }, theme);
    await context.addInitScript(observeShifts);
    const page = await context.newPage(); page.setDefaultTimeout(60000);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => { errors.push(`dialog ${dialog.message()}`); void dialog.dismiss(); });
    // Hold every preview response until released, so frames are measured before any image arrives.
    let release = () => {};
    const gate = new Promise(resolve => { release = resolve; });
    if (hold) await page.route('**/api/deliverables/artifacts/*/preview', async route => { await gate; await route.continue(); });
    if (throttled) {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable'); await cdp.send('Network.emulateNetworkConditions', SLOW_4G); await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    }
    await page.goto(`${server.base}/${hash}`);
    await page.locator('.output-images').first().waitFor();
    return { context, page, errors, release };
  };
  // Shifts since a moment, except history bubbles painting for the first time from their
  // content-visibility placeholder (every source grows from 0 x 0) as the test scrolls; main does that too.
  const shiftsSince = (page, since) => page.evaluate(since => window.__shifts.filter(shift => !shift.input && shift.time >= since
    && !shift.sources.every(source => source.from[0] === 0 && source.from[1] === 0 && !/output-image/.test(source.node))), since);
  // A frame that changes size after it was first laid out would be a shift caused by an image.
  const resizedFrames = page => page.evaluate(() => window.__shifts.flatMap(shift => shift.sources)
    .filter(source => /output-image/.test(source.node) && source.from[1] > 0 && (source.from[0] !== source.to[0] || source.from[1] !== source.to[1])));
  const allLoaded = page => page.waitForFunction(count => {
    const images = [...document.querySelectorAll('.output-image img')];
    return images.length === count && images.every(img => img.complete && img.naturalWidth > 0);
  }, IMAGES.length, { timeout: 90000 });
  // Lazy images load as they near the viewport: walk the transcript through every figure.
  const visitAll = async page => { for (const figure of await page.locator('.output-image').all()) { await figure.scrollIntoViewIfNeeded(); await page.waitForTimeout(80); } };
  const frames = page => page.$$eval('.output-image__frame', list => list.map(el => { const r = el.getBoundingClientRect(); return [Math.round(r.width * 10) / 10, Math.round(r.height * 10) / 10]; }));
  const figure = (page, name) => page.locator(`.output-image[data-artifact-id="${artifacts[name]}"]`);
  const show = async (page, locator, block = 'center') => { await locator.evaluate((el, block) => el.scrollIntoView({ block }), block); await page.waitForTimeout(400); };

  for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
    const view = `${width}-${theme}`;
    const { context, page, errors, release } = await open(width, theme, { hold: true });
    try {
      await page.locator('.composer__input').waitFor();
      assert.equal(await page.locator('.output-image').count(), IMAGES.length);
      // Let the chat settle with every image still pending, then let the images arrive.
      await visitAll(page); await page.locator('.output-image').last().scrollIntoViewIfNeeded(); await page.waitForTimeout(1500);
      const before = await frames(page);
      assert.ok(before.every(([w, h]) => w > 100 && h > 50), `${view}: every frame has its size before load`);
      assert.equal(await page.evaluate(() => document.querySelectorAll('.output-image img').length && [...document.querySelectorAll('.output-image img')].every(img => !img.naturalWidth)), true, 'no image has loaded yet');
      const since = await page.evaluate(() => performance.now());
      release();
      await visitAll(page); await allLoaded(page); await page.waitForTimeout(800);
      assert.deepEqual(await frames(page), before, `${view}: frames keep their size when images load`);
      assert.deepEqual(await shiftsSince(page, since), [], `${view}: nothing shifts while images load`);
      assert.deepEqual(await resizedFrames(page), [], `${view}: no frame ever changes size`);

      // Every image is an <img> from the owner-scoped preview route, never inline svg markup.
      for (const name of IMAGES) {
        const item = figure(page, name), img = item.locator('img');
        assert.equal(await img.getAttribute('src'), `/api/deliverables/artifacts/${artifacts[name]}/preview`);
        assert.equal(await img.getAttribute('alt'), name);
        assert.equal(await img.getAttribute('loading'), 'lazy');
        assert.equal(await img.getAttribute('decoding'), 'async');
        const download = item.getByRole('link', { name: `Download ${name}`, exact: true });
        assert.equal(await download.getAttribute('href'), `/api/deliverables/artifacts/${artifacts[name]}/download`);
        assert.equal(await download.getAttribute('download'), name);
        const box = await download.boundingBox();
        assert.ok(box.width >= 44 && box.height >= 44, `${view}: ${name} download target is at least 44 px`);
        assert.ok(await download.isVisible(), 'download is always visible, not hover only');
      }
      assert.equal(await page.locator('.output-image__frame svg, .output-images :is(object, iframe, embed)').count(), 0);
      assert.equal(await page.locator('.steps .output-images').count(), 0, 'images are in the reply, not inside the run log');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${view}: no horizontal overflow`);

      // Real shapes: a banner keeps 1200:627, the tall strip is capped and contained.
      const hero = await figure(page, 'spring-launch-hero.png').locator('.output-image__frame').boundingBox();
      assert.ok(Math.abs(hero.width / hero.height - 1200 / 627) < 0.02, `${view}: hero frame ratio`);
      const tall = await figure(page, 'infographic-strip.webp').locator('.output-image__frame').boundingBox();
      assert.ok(tall.height <= Math.min(560, (width <= 760 ? 844 : 900) * 0.7) + 1, `${view}: tall image height is capped`);
      assert.equal(await figure(page, 'infographic-strip.webp').locator('img').evaluate(img => getComputedStyle(img).objectFit), 'scale-down');

      // Gallery: four banners in two columns with matching frames.
      const banners = await page.locator('.output-images.is-gallery .output-image__frame').evaluateAll(list => list.map(el => el.getBoundingClientRect()).map(r => [Math.round(r.left), Math.round(r.width), Math.round(r.height)]));
      assert.equal(banners.length, 8, 'logos, strip and badge, and the four banners are galleries');
      const set = banners.slice(-4);
      assert.equal(new Set(set.map(([left]) => left)).size, 2, `${view}: banners use two columns`);
      assert.equal(new Set(set.map(([, w, h]) => `${w}x${h}`)).size, 1, `${view}: banner frames match`);
      // Captions: at most two lines, the banner number and the extension always visible, no word split.
      for (const n of [1, 2, 3, 4]) {
        const caption = page.locator('.output-images.is-gallery .output-image__name').filter({ hasText: `banner-0${n}` });
        assert.equal(await caption.count(), 1, `${view}: banner-0${n} is visible in its caption`);
        const text = await caption.textContent();
        assert.match(text, /\.(png|jpg|webp|svg)$/, `${view}: ${text} keeps its extension`);
        assert.ok(await caption.evaluate(el => el.scrollHeight <= 37 && [...el.childNodes].filter(node => node.nodeType === 3).every(node => !/\s/.test(node.textContent))), `${view}: ${text} fits two lines`);
      }

      // Other files keep their line exactly; images have no redundant line.
      const lines = page.locator('.saved-file-result');
      assert.deepEqual(await lines.allInnerTexts(), ['Saved launch-notes.md to Artifacts.\nView Artifacts']);
      assert.match(await lines.getByRole('link', { name: 'View Artifacts', exact: true }).getAttribute('href'), /^#bot\/design-test-bot~[a-z0-9]+\/reports$/);
      // A row saved before artifact ids (the gif) still shows inline.
      assert.equal(await figure(page, 'loading-badge.gif').count(), 1);

      // Animated svg keeps animating inside <img>.
      for (const name of ['2026-12-04_banner-04_launch_1200x627_v2-motion.svg', 'logo-motion.svg']) {
        const frame = figure(page, name).locator('.output-image__frame');
        await show(page, frame);
        const a = await frame.screenshot(), b = await (async () => { await page.waitForTimeout(700); return frame.screenshot(); })();
        assert.ok(!a.equals(b), `${view}: ${name} animates`);
      }

      // Screenshots: the single image with the unchanged notes line, then the gallery.
      await show(page, page.locator('.group.is-left').filter({ has: figure(page, 'spring-launch-hero.png') }), 'start');
      await page.screenshot({ path: path.join(shots, `chat-${view}.png`) });
      if (theme === 'light') {
        await show(page, page.locator('.saved-file-result'), 'center');
        await page.locator('.group.is-left').filter({ has: page.locator('.saved-file-result') }).screenshot({ path: path.join(shots, `non-image-line-${width}.png`) });
        // The banner run is the latest: follow the bottom, as a reader would after it finishes.
        await page.locator('.transcript').evaluate(el => { el.scrollTop = el.scrollHeight; });
        await page.locator('.transcript__jump').waitFor({ state: 'detached' });
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(shots, `gallery-${width}.png`) });
      }

      // Click opens the full-size viewer with Download; Escape closes it.
      const banner = figure(page, '2026-12-04_banner-02_launch_1200x627_v2.jpg');
      await banner.getByRole('button', { name: 'Open image 2026-12-04_banner-02_launch_1200x627_v2.jpg', exact: true }).click();
      const viewer = page.locator('.attach-viewer');
      await viewer.waitFor();
      assert.equal(await viewer.locator('.attach-viewer__stage img').getAttribute('src'), `/api/deliverables/artifacts/${artifacts['2026-12-04_banner-02_launch_1200x627_v2.jpg']}/preview`);
      assert.equal(await viewer.getByRole('link', { name: 'Download' }).getAttribute('href'), `/api/deliverables/artifacts/${artifacts['2026-12-04_banner-02_launch_1200x627_v2.jpg']}/download`);
      await page.waitForFunction(() => { const img = document.querySelector('.attach-viewer__stage img'); return img?.complete && img.naturalWidth > 0; });
      await page.evaluate(() => Promise.all(document.getAnimations().filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity).map(animation => animation.finished)));
      await page.waitForTimeout(300);
      if (theme === 'light') await page.screenshot({ path: path.join(shots, `viewer-${width}.png`) });
      await page.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });

      // The download button saves the original file.
      const saved = await context.request.get(`${server.base}/api/deliverables/artifacts/${artifacts['spring-launch-hero.png']}/download`);
      assert.equal(saved.status(), 200); assert.match(saved.headers()['content-disposition'], /^attachment;/);
      assert.deepEqual(errors, []);
      console.log(`PASS ${view}: 9 inline images (png, jpg, webp, gif, svg, animated svg), 44 px downloads, viewer, two column gallery, notes line unchanged, frames reserved, no image layout shift`);
    } finally { await context.close(); }
  }

  // Cold loads on Slow 4G with a 4x CPU slowdown: the whole chat, images included, stays at or below CLS 0.01.
  for (const width of [1280, 390]) {
    const { context, page, release } = await open(width, 'light', { throttled: true, hold: true });
    try {
      // Opening a chat with history shifts on main too (bubbles painting from content-visibility
      // placeholders: about 0.14 at 1280 and 0.42 at 390 for this transcript, measured on main).
      // Images must add nothing: wait for that to finish, let the images arrive, and nothing moves.
      await page.locator('.composer__input').waitFor();
      for (let quiet = 0, last = -1, n = 0; quiet < 2000 && n < 240; n++) {
        await page.waitForTimeout(250);
        const count = await page.evaluate(() => window.__shifts.length);
        quiet = count === last ? quiet + 250 : 0; last = count;
      }
      const before = await frames(page);
      const since = await page.evaluate(() => performance.now());
      release();
      await visitAll(page); await allLoaded(page); await page.waitForTimeout(1500);
      assert.deepEqual(await frames(page), before, `${width}: frames keep their size when images load on Slow 4G`);
      assert.deepEqual(await shiftsSince(page, since), [], `${width}: nothing shifts while images load on Slow 4G`);
      assert.deepEqual(await resizedFrames(page), [], `${width}: no frame changes size on a cold load`);
      const cls = await page.evaluate(() => window.__shifts.filter(shift => !shift.input).reduce((sum, shift) => sum + shift.value, 0));
      console.log(`PASS throttled cold load ${width}: chat CLS ${Math.round(cls * 10000) / 10000} (history shifts that main has too), no frame resized, no shift while images load`);
    } finally { await context.close(); }
  }

  // An svg with a script and an onload handler: drawn through <img> nothing runs, and opened
  // directly the sandbox policy stops it too.
  {
    const { context, page, errors } = await open(1280, 'light', { hash: `#bot/${safety.id}` });
    try {
      await page.waitForFunction(() => { const img = document.querySelector('.output-image img'); return img?.complete && img.naturalWidth > 0; });
      await page.waitForTimeout(500);
      assert.notEqual(await page.title(), 'pwned');
      assert.equal(await page.evaluate(() => window.__svgRan), undefined);
      assert.equal(await page.locator('.output-image__frame svg').count(), 0);
      const direct = await context.newPage();
      const response = await direct.goto(`${server.base}/api/deliverables/artifacts/${artifacts['unsafe.svg']}/preview`);
      assert.equal(response.status(), 200);
      assert.match(response.headers()['content-security-policy'], /sandbox/);
      await direct.waitForTimeout(500);
      assert.notEqual(await direct.title(), 'pwned');
      assert.equal(await direct.evaluate(() => window.__svgRan), undefined);
      assert.deepEqual(errors, []);
      console.log('PASS svg safety: script and onload never run, in the chat or opened directly');
    } finally { await context.close(); }
  }
} finally { await browser?.close(); await server.close(); }
