// Fix 1205-b in the real chat layout: images a Bot shows from its computer (show_image) and its computer screenshots
// render inline with download and full size view, also after a reload; the run log step shows the screenshot as a
// thumbnail instead of "[image]"; and while the Bot's browser on its cloud computer is in use the chat offers Watch /
// Take over, opening the viewer (full screen sheet on a phone), minimizable, with I'm done handing control back.
// Real server and app with a local seed and a fixture cloud computer; the viewer's screen is a minimal in-test VNC peer.
// Screenshots: docs/design/fix-1205-b/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { layoutServer } from './layout-fixture.mjs';

const out = path.resolve('docs/design/fix-1205-b'); fs.mkdirSync(out, { recursive: true });
const server = await layoutServer({ seed: 'tests/fixtures/fix-1205-b.seed.mts' });
const { bot, signer, chart, screen } = server.fixture;
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const screenPng = fs.readFileSync('tests/fixtures/fix-1205-b/screen.png');

// The fixture screen as raw RGBA for the VNC peer.
const decoder = await browser.newPage();
const rgba = Buffer.from(await decoder.evaluate(async (src) => {
  const img = new Image(); img.src = src; await img.decode();
  const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 }); const g = canvas.getContext('2d'); g.drawImage(img, 0, 0);
  const data = g.getImageData(0, 0, 1280, 720).data; let s = ''; for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000)); return btoa(s);
}, `data:image/png;base64,${screenPng.toString('base64')}`), 'base64');
await decoder.close();

/** A minimal VNC server: version, no security, ServerInit, then one raw framebuffer in the client's pixel format. */
function rfbPeer(socket) {
  const ws = { send: data => socket.send(data), onMessage: fn => socket.on('message', fn) };
  let stage = 'version', buf = Buffer.alloc(0), format = { bpp: 32, big: 0, rs: 16, gs: 8, bs: 0 }, sent = false;
  ws.send(Buffer.from('RFB 003.008\n'));
  const frame = () => {
    const pixels = Buffer.alloc(1280 * 720 * 4);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 4) {
      const v = (rgba[i] << format.rs) | (rgba[i + 1] << format.gs) | (rgba[i + 2] << format.bs);
      if (format.big) pixels.writeUInt32BE(v >>> 0, j); else pixels.writeUInt32LE(v >>> 0, j);
    }
    const head = Buffer.alloc(16); head.writeUInt8(0, 0); head.writeUInt16BE(1, 2); head.writeUInt16BE(0, 4); head.writeUInt16BE(0, 6); head.writeUInt16BE(1280, 8); head.writeUInt16BE(720, 10); head.writeInt32BE(0, 12);
    ws.send(Buffer.concat([head, pixels]));
  };
  ws.onMessage(message => {
    buf = Buffer.concat([buf, Buffer.from(message)]);
    for (;;) {
      if (stage === 'version') { if (buf.length < 12) return; buf = buf.subarray(12); stage = 'security'; ws.send(Buffer.from([1, 1])); continue; }
      if (stage === 'security') { if (buf.length < 1) return; buf = buf.subarray(1); ws.send(Buffer.from([0, 0, 0, 0])); stage = 'init'; continue; }
      if (stage === 'init') {
        if (buf.length < 1) return; buf = buf.subarray(1); stage = 'normal';
        const init = Buffer.alloc(24 + 5); init.writeUInt16BE(1280, 0); init.writeUInt16BE(720, 2);
        Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(init, 4); init.writeUInt32BE(5, 20); init.write('agent', 24); ws.send(init); continue;
      }
      if (!buf.length) return;
      const type = buf[0];
      if (type === 0) { if (buf.length < 20) return; format = { bpp: buf[4], big: buf[6], rs: buf[14], gs: buf[15], bs: buf[16] }; buf = buf.subarray(20); continue; }
      if (type === 2) { if (buf.length < 4) return; const n = buf.readUInt16BE(2); if (buf.length < 4 + 4 * n) return; buf = buf.subarray(4 + 4 * n); continue; }
      if (type === 3) { if (buf.length < 10) return; buf = buf.subarray(10); if (!sent) { sent = true; frame(); } continue; }
      if (type === 4) { if (buf.length < 8) return; buf = buf.subarray(8); continue; }
      if (type === 5) { if (buf.length < 6) return; buf = buf.subarray(6); continue; }
      if (type === 6) { if (buf.length < 8) return; const n = buf.readUInt32BE(4); if (buf.length < 8 + n) return; buf = buf.subarray(8 + n); continue; }
      buf = Buffer.alloc(0); return; // anything else (extensions) is ignored
    }
  });
}

const sockets = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: protocols => (protocols.has('binary') ? 'binary' : false) });
let connections = [];
sockets.on('connection', (socket, request) => { connections.push(request.url); rfbPeer(socket); });
await new Promise(resolve => sockets.once('listening', resolve));
const screenPort = sockets.address().port;

const cloud = (active, status) => ({ computer: { status, orgoId: null, error: null, screens: active ? [{ botId: bot.id, screenId: 'screen' }] : [], provider: 'cloudvm' } });

/**
 * Open the chat. active: the Bot is browsing right now and its browser on its cloud computer is open. asleep: the
 * same live run, but the computer reports asleep, so there is nothing to watch (the layout baseline for the control).
 */
async function open({ width, height = width < 500 ? 844 : 800, theme, active, asleep = false }) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: 'reduce' });
  await context.addCookies([{ name: 'swarm_session', value: 'fixb-test-token', url: server.base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  connections = [];
  const state = { errors: [], done: [] };
  await page.addInitScript(port => {
    window.WebSocket = new Proxy(window.WebSocket, { construct(Target, [url, protocols]) {
      const target = new URL(url, location.href);
      return /\/api\/bots\/[^/]+\/screen$/.test(target.pathname) ? new Target(`ws://127.0.0.1:${port}${target.pathname}${target.search}`, protocols) : new Target(url, protocols);
    } });
  }, screenPort);
  page.on('pageerror', e => state.errors.push(e.message));
  page.on('request', r => { if (r.url().endsWith(`/api/bots/${bot.id}/takeover/done`)) state.done.push(r.postData()); });
  await page.route('**/api/computer', r => r.fulfill({ json: cloud(active, asleep ? 'suspended' : 'running') }));
  if (active) await page.route('**/api/bots', async r => {
    const response = await r.fetch(); const body = await response.json();
    body.live = [{ botId: bot.id, isRunning: true, startedAt: Date.now() - 9000, activity: { kind: 'browsing_web', since: Date.now() - 2000 }, awaiting: null, revision: Date.now() + 1e9 }];
    await r.fulfill({ response, json: body });
  });
  await page.goto(`${server.base}/#bot/${bot.id}`);
  await page.locator('.output-image').nth(1).waitFor();
  await page.waitForTimeout(400);
  return { context, page, state };
}

/** Every inline image in view has loaded from the owner-only preview route with real pixels. */
async function loaded(page, id) {
  const img = page.locator(`.output-image[data-artifact-id="${id}"] img`);
  await img.scrollIntoViewIfNeeded();
  await page.waitForFunction(el => el.complete && el.naturalWidth > 0, await img.elementHandle());
  return img.evaluate(el => ({ natural: [el.naturalWidth, el.naturalHeight], src: new URL(el.src).pathname }));
}

async function openRunLog(page, index) {
  const steps = page.locator('.steps').nth(index);
  if (!(await steps.evaluate(el => el.classList.contains('is-open')))) await steps.locator('.steps__toggle').click();
  return steps;
}

try {
  // 1) Inline images: the chart from show_image and the computer screenshot, with download and full size view.
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const { context, page, state } = await open({ width, theme, active: false });
    assert.equal(await page.locator('.output-image').count(), 2, 'one chart and one screenshot inline');
    const c = await loaded(page, chart);
    assert.deepEqual(c, { natural: [320, 220], src: `/api/deliverables/artifacts/${chart}/preview` });
    await page.locator(`.output-image[data-artifact-id="${chart}"]`).evaluate(el => el.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(out, `inline-image-${width}-${theme}.png`) });
    const s = await loaded(page, screen);
    assert.deepEqual(s.natural, [1280, 720]);
    assert.equal(await page.locator(`.output-image[data-artifact-id="${screen}"] .output-image__download`).getAttribute('href'), `/api/deliverables/artifacts/${screen}/download`);
    await page.locator(`.output-image[data-artifact-id="${screen}"]`).evaluate(el => el.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(out, `inline-screenshot-${width}-${theme}.png`) });
    // Full size view with download.
    await page.locator(`.output-image[data-artifact-id="${screen}"] .output-image__frame`).click();
    const viewer = page.locator('.attach-viewer');
    await viewer.waitFor();
    await page.waitForFunction(() => { const i = document.querySelector('.attach-viewer img'); return i && i.complete && i.naturalWidth === 1280; });
    assert.equal(await viewer.getByRole('link', { name: 'Download' }).count(), 1);
    await viewer.getByRole('button', { name: 'Close image' }).click();
    await viewer.waitFor({ state: 'detached' });
    // No literal "Saved ... to Artifacts" line for inline images, no Watch / Take over while the browser is closed.
    assert.equal(await page.locator('.saved-file-result').count(), 0);
    assert.equal(await page.locator('.computer-live').count(), 0);
    assert.deepEqual(state.errors, []);
    await context.close();
    console.log(`PASS ${width} ${theme}: show_image chart and computer screenshot inline, full size view with download`);
  }

  // 2) After a reload the images are still there; the run log step shows the screenshot thumbnail, not "[image]".
  for (const width of [390, 1280]) {
    const { context, page, state } = await open({ width, theme: 'light', active: false });
    await page.reload();
    await page.locator('.output-image').nth(1).waitFor();
    await loaded(page, chart); await loaded(page, screen);
    const steps = await openRunLog(page, 1);
    const step = steps.locator('.step').filter({ hasText: 'Looking at the screen' });
    await step.locator('.tool-detail > summary').click();
    const thumb = step.locator('.tool-detail__image img');
    await thumb.scrollIntoViewIfNeeded();
    await page.waitForFunction(el => el.complete && el.naturalWidth === 1280, await thumb.elementHandle());
    const result = await step.locator('.tool-detail__pre[aria-label="Result"]').innerText();
    assert.doesNotMatch(result, /\[image\]/, 'no literal [image]');
    assert.match(result, /Current screen\. Screen is 1280x720px\./);
    assert.match(result, /\[Screenshot: shown above\]/);
    await step.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(out, `run-log-thumbnail-${width}-light.png`) });
    await step.locator('.tool-detail__image').click();
    await page.locator('.attach-viewer').waitFor();
    await page.locator('.attach-viewer').getByRole('button', { name: 'Close image' }).click();
    assert.deepEqual(state.errors, []);
    await context.close();
    console.log(`PASS ${width}: images after reload, screenshot thumbnail in the run log details`);
  }

  // 3) Watch / Take over while the browser is in use: present, no layout shift, opens the viewer, minimize, I'm done.
  for (const width of [390, 768, 1280]) for (const theme of ['light', 'dark']) {
    const measure = page => page.evaluate(() => {
      const t = document.querySelector('.transcript'); t.scrollTop = 0;
      return { col: document.querySelector('.transcript__col').getBoundingClientRect().height, bubbles: [...document.querySelectorAll('.bubble')].map(b => Math.round(b.getBoundingClientRect().top)) };
    });
    const idle = await open({ width, theme, active: true, asleep: true });
    const before = await measure(idle.page);
    assert.equal(await idle.page.locator('.computer-live').count(), 0);
    await idle.context.close();

    const { context, page, state } = await open({ width, theme, active: true });
    const pill = page.locator('.computer-live');
    await pill.waitFor();
    assert.match(await pill.innerText(), /Using its browser/);
    const after = await measure(page);
    // FIX-G: the pill has its own slot above the scroll area (never over a message), so scrolled to the very top the
    // history starts exactly one slot lower; opening and closing it in place moves nothing (tests/fix-1205-g-ui.mjs).
    // FIX-I: the slot's band fades into the scroll area, which keeps that fade's 20 px as padding.
    const slot = await page.evaluate(() => { const t = document.querySelector('.transcript'); return t.clientTop + parseFloat(getComputedStyle(t).paddingTop); });
    assert.equal(slot, 73, `${width} ${theme}: the pill's slot and fade are reserved`);
    assert.deepEqual(after, { col: before.col, bubbles: before.bubbles.map(top => top + slot) }, `${width} ${theme}: the history starts below the pill's slot`);
    const g = await page.evaluate(() => {
      const box = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height }; };
      return { pill: box(document.querySelector('.computer-live')), transcript: box(document.querySelector('.transcript')), header: box(document.querySelector('.chat__header')),
        buttons: [...document.querySelectorAll('.computer-live__btn')].map(b => ({ text: b.textContent, ...box(b) })), overflowX: document.documentElement.scrollWidth > innerWidth };
    });
    assert.ok(g.pill.top >= g.header.bottom - 0.5 && g.pill.left >= 0 && g.pill.right <= width, `${width}: the pill sits inside the chat, under the header`);
    assert.deepEqual(g.buttons.map(b => b.text), ['Watch', 'Take over']);
    for (const b of g.buttons) assert.ok(b.height >= 32, `${b.text} at least 32 px tall`);
    assert.equal(g.overflowX, false);
    if (width !== 768) await page.screenshot({ path: path.join(out, `take-over-button-${width}-${theme}.png`) });

    // The run log's latest browser step offers the same, and only that step.
    const steps = await openRunLog(page, 1);
    assert.equal(await page.locator('.step__computer').count(), 1);
    assert.equal(await steps.locator('.step').filter({ hasText: 'Looking at the screen' }).locator('.step__computer[data-active="true"]').count(), 1);

    // Take over: the viewer in control mode. On a phone it is a full screen sheet.
    await pill.getByRole('button', { name: `Take over ${bot.name}'s browser` }).click();
    const viewer = page.locator('.viewer');
    await viewer.getByText("You're in control").waitFor();
    await page.waitForFunction(() => !!document.querySelector('.viewer__screen canvas'));
    await page.waitForTimeout(400);
    assert.ok(connections.length === 1 && /\/screen\?mode=control$/.test(connections[0]), `control socket: ${connections}`);
    if (width === 390) {
      const v = await viewer.evaluate(el => { const r = el.getBoundingClientRect(); return { top: r.top, left: r.left, width: r.width, height: r.height }; });
      assert.ok(v.top <= 0.5 && v.left <= 0.5 && v.width >= 389.5 && v.height >= 843.5, `phone: full screen sheet ${JSON.stringify(v)}`);
    }
    if (width !== 768) await page.screenshot({ path: path.join(out, `viewer-open-${width}-${theme}.png`) });
    await viewer.getByRole('button', { name: 'Minimize computer' }).click();
    const mini = page.locator('.viewer.is-mini');
    await mini.waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.computer-live').count(), 0, 'the viewer carries the controls while it is open, also minimized');
    const m = await page.evaluate(() => { const r = el => el.getBoundingClientRect(); const v = r(document.querySelector('.viewer.is-mini')), c = r(document.querySelector('.composer')); return { bottom: v.bottom, left: v.left, right: v.right, width: v.width, composer: c.top }; });
    assert.ok(m.bottom <= m.composer && m.left >= 0 && m.right <= width && m.width < width * 0.75, `${width}: a small floating window clear of the composer`);
    if (width !== 768) await page.screenshot({ path: path.join(out, `viewer-minimized-${width}-${theme}.png`) });
    // I'm done hands control back (no takeover card was waiting, so nothing else is resumed).
    await mini.getByRole('button', { name: "I'm done", exact: true }).click();
    await mini.locator('.viewer__mini-title').getByText(`${bot.name}'s computer`).waitFor();
    assert.equal(await mini.getByRole('button', { name: "I'm done" }).count(), 0, 'control mode ended');
    assert.deepEqual(state.done, [], 'no card to resolve');
    await mini.getByRole('button', { name: 'Close computer' }).click();
    await mini.waitFor({ state: 'detached' });
    await pill.waitFor();

    // Watch from the run log step opens the viewer in Watch.
    connections = [];
    await steps.locator('.step__computer').getByRole('button', { name: 'Watch' }).click();
    await page.locator('.viewer').getByText('Watching').waitFor();
    assert.ok(/\/screen\?mode=watch$/.test(connections.at(-1)), `watch socket: ${connections}`);
    assert.deepEqual(state.errors, []);
    await context.close();
    console.log(`PASS ${width} ${theme}: Watch / Take over shown while the browser is in use (no layout shift), viewer, minimize, I'm done, run log Watch`);
  }

  // 4) The run log step keeps its space while the browser is closed, so the control never reflows the step.
  {
    const idle = await open({ width: 390, theme: 'light', active: false });
    const s1 = await openRunLog(idle.page, 1);
    const step = s1.locator('.step').filter({ hasText: 'Looking at the screen' });
    const hidden = await step.locator('.step__computer').evaluate(el => ({ visibility: getComputedStyle(el).visibility, height: el.closest('.step').getBoundingClientRect().height }));
    assert.equal(hidden.visibility, 'hidden');
    await idle.context.close();
    const active = await open({ width: 390, theme: 'light', active: true });
    const s2 = await openRunLog(active.page, 1);
    const shown = await s2.locator('.step').filter({ hasText: 'Looking at the screen' }).locator('.step__computer').evaluate(el => ({ visibility: getComputedStyle(el).visibility, height: el.closest('.step').getBoundingClientRect().height }));
    assert.equal(shown.visibility, 'visible');
    assert.equal(shown.height, hidden.height, 'same step height either way');
    await active.context.close();
    console.log('PASS run log step: control space reserved, no reflow');
  }

  // 5) A takeover card already waiting offers Take over itself: no second control over the chat.
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    await context.addCookies([{ name: 'swarm_session', value: 'fixb-test-token', url: server.base }]);
    const page = await context.newPage();
    await page.route('**/api/computer', r => r.fulfill({ json: { computer: { status: 'running', orgoId: null, error: null, screens: [{ botId: signer.id, screenId: 'screen' }], provider: 'cloudvm' } } }));
    await page.goto(`${server.base}/#bot/${signer.id}`);
    await page.locator('[data-card="takeover"]').getByRole('button', { name: 'Take over', exact: true }).waitFor();
    await page.waitForTimeout(400);
    assert.equal(await page.locator('.computer-live').count(), 0, 'no duplicate Take over while the card waits');
    await context.close();
    console.log('PASS waiting takeover card: the card is the only Take over');
  }
} finally { await browser.close(); sockets.close(); await server.close(); }
