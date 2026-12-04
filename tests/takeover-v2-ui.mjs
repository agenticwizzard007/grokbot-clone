// Chat fixes v2 (t208u): the takeover card in the REAL chat layout (header, sidebar, transcript, composer; the
// card as the latest message with the live "Needs your input" row under it), "I'm done" on the card and in the
// viewer, and the minimized viewer. Real server and app with a local seed; the viewer's live screen comes from a
// minimal in-test VNC (RFB 3.8) peer. Screenshots: docs/design/chat-fixes/v2/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { layoutServer } from './layout-fixture.mjs';

const out = path.resolve('docs/design/chat-fixes/v2'); fs.mkdirSync(out, { recursive: true });
const server = await layoutServer({ seed: 'tests/fixtures/takeover.seed.mts' });
const { bot, cardSeq } = server.fixture;
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });

// The agent's screen: a sign-in page with coloured edges, so a cropped thumbnail would show.
const shot = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await shot.setContent(`<body style="margin:0;font:18px system-ui;background:#eef1f5;height:720px;box-sizing:border-box;border-left:8px solid #d33;border-right:8px solid #33d">
  <div style="height:48px;background:#dfe3ea;display:flex;align-items:center;padding:0 16px;color:#555">reports.example.test/login</div>
  <div style="width:420px;margin:110px auto;background:#fff;border-radius:12px;padding:32px;box-shadow:0 6px 24px rgba(0,0,0,.12)"><h2 style="margin:0 0 20px">Sign in to Reports</h2>
  <div style="border:1px solid #ccd;border-radius:8px;padding:12px;margin-bottom:12px;color:#889">Email</div><div style="border:1px solid #ccd;border-radius:8px;padding:12px;margin-bottom:20px;color:#889">Password</div>
  <div style="background:#2f6fed;color:#fff;border-radius:8px;padding:12px;text-align:center">Sign in</div></div></body>`);
const screenPng = await shot.screenshot();
const rgba = Buffer.from(await shot.evaluate(async (src) => {
  const img = new Image(); img.src = src; await img.decode();
  const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 }); const g = canvas.getContext('2d'); g.drawImage(img, 0, 0);
  const data = g.getImageData(0, 0, 1280, 720).data; let s = ''; for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000)); return btoa(s);
}, `data:image/png;base64,${screenPng.toString('base64')}`), 'base64');
await shot.close();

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

// The viewer's live screen: a real WebSocket server (noVNC needs a native socket), reached by redirecting only the
// /api/bots/:id/screen socket in the page. Each connection is recorded with its path and mode.
const screens = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: protocols => (protocols.has('binary') ? 'binary' : false) });
let connections = [];
screens.on('connection', (socket, request) => { connections.push(request.url); rfbPeer(socket); });
await new Promise(resolve => screens.once('listening', resolve));
const screenPort = screens.address().port;

async function open({ width, height, theme }) {
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: 'reduce' });
  await context.addCookies([{ name: 'swarm_session', value: 'takeover-test-token', url: server.base }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  connections = [];
  const state = { get sockets() { return connections; }, errors: [], done: [] };
  await page.addInitScript(port => {
    window.WebSocket = new Proxy(window.WebSocket, { construct(Target, [url, protocols]) {
      const target = new URL(url, location.href);
      return /\/api\/bots\/[^/]+\/screen$/.test(target.pathname) ? new Target(`ws://127.0.0.1:${port}${target.pathname}${target.search}`, protocols) : new Target(url, protocols);
    } });
  }, screenPort);
  page.on('pageerror', e => state.errors.push(e.message));
  page.on('request', r => { if (r.url().endsWith(`/api/bots/${bot.id}/takeover/done`)) state.done.push(r.postData()); });
  await page.route('**/api/computer', r => r.fulfill({ json: { computer: { status: 'running', orgoId: null, error: null, screens: [{ botId: bot.id, screenId: 'screen' }], provider: 'cloudvm' } } }));
  await page.route(/\/api\/bots\/[^/]+\/screenshot$/, r => r.fulfill({ status: 200, contentType: 'image/png', body: screenPng }));
  // The agent is waiting in wait_for_browser_access: the live row the chat pins under the card.
  await page.route('**/api/bots', async r => {
    const response = await r.fetch(); const body = await response.json();
    const waiting = JSON.stringify(body.bots ?? []).includes('"Needs you"') || true;
    if (waiting) body.live = [{ botId: bot.id, isRunning: true, startedAt: Date.now() - 9000, activity: { kind: 'waiting_for_you', since: Date.now() - 4000 }, awaiting: { reason: 'Please sign in to the reports site on my screen.', since: Date.now() - 4000 }, revision: Date.now() + 1e9 }];
    await r.fulfill({ response, json: body });
  });
  await page.goto(`${server.base}/#bot/${bot.id}`);
  await page.locator('[data-card="takeover"] img').waitFor();
  await page.waitForTimeout(400);
  return { context, page, state };
}

async function geometry(page) {
  return page.evaluate(() => {
    const box = el => { const r = el?.getBoundingClientRect(); return r ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } : null; };
    const card = document.querySelector('[data-card="takeover"]'), img = card?.querySelector('img');
    return { card: box(card), transcript: box(document.querySelector('.transcript')), column: box(document.querySelector('.transcript__col')), composer: box(document.querySelector('.composer')),
      buttons: [...(card?.querySelectorAll('.takeover-panel__actions .btn') ?? [])].map(b => ({ text: b.textContent, ...box(b) })), image: box(img), natural: img ? img.naturalWidth / img.naturalHeight : 0,
      cardScrolls: card ? card.scrollHeight > card.clientHeight + 1 : true, overflowX: document.documentElement.scrollWidth > innerWidth };
  });
}
function assertVisible(g, label) {
  const view = { top: g.transcript.top, bottom: Math.min(g.transcript.bottom, g.composer.top) };
  assert.ok(g.card.top >= view.top - 0.5 && g.card.bottom <= view.bottom + 0.5, `${label}: card ${g.card.top}-${g.card.bottom} inside the chat ${view.top}-${view.bottom}, above the composer`);
  assert.ok(g.card.left >= g.column.left - 0.5 && g.card.right <= g.column.right + 0.5 && g.card.right <= g.transcript.right, `${label}: card inside the chat column`);
  assert.deepEqual(g.buttons.map(b => b.text), ["I'm done", 'Take over'], `${label}: both buttons`);
  for (const b of g.buttons) assert.ok(b.top >= view.top && b.bottom <= view.bottom && b.height >= 44, `${label}: ${b.text} visible and at least 44 px`);
  assert.ok(Math.abs(g.image.width / g.image.height - g.natural) < 0.02, `${label}: whole screen at its real aspect ratio (${(g.image.width / g.image.height).toFixed(3)} vs ${g.natural.toFixed(3)})`);
  assert.ok(g.image.bottom <= view.bottom && g.image.top >= view.top, `${label}: whole thumbnail visible`);
  assert.equal(g.cardScrolls, false, `${label}: no scrolling inside the card`);
  assert.equal(g.overflowX, false, `${label}: no horizontal overflow`);
}

function rearm() {
  // Put the card back to waiting and drop what the previous "I'm done" added, so the next scenario starts clean.
  const db = new Database(server.dbPath);
  db.pragma('busy_timeout = 5000');
  db.prepare("UPDATE rows SET body=json_set(body,'$.status','waiting') WHERE bot_id=? AND seq=?").run(bot.id, cardSeq);
  db.prepare('DELETE FROM rows WHERE bot_id=? AND seq>?').run(bot.id, cardSeq);
  db.close();
}

try {
  // 1) Visibility in the real chat layout, including short heights.
  for (const [width, height] of [[375, 553], [390, 600], [390, 700], [390, 844], [768, 1024], [1024, 600], [1280, 560], [1280, 800], [1440, 640]]) for (const theme of ['light', 'dark']) {
    const { context, page, state } = await open({ width, height, theme });
    const g = await geometry(page);
    assertVisible(g, `${width}x${height} ${theme}`);
    assert.deepEqual(state.errors, []);
    const named = { '390x844': 390, '768x1024': 768, '1280x800': 1280 }[`${width}x${height}`];
    if (named) await page.screenshot({ path: path.join(out, `takeover-chat-${named}-${theme}.png`) });
    if (width === 375) await page.screenshot({ path: path.join(out, `takeover-chat-375x553-short-${theme}.png`) });
    await context.close();
    console.log(`PASS ${width}x${height} ${theme}: card fully visible as the latest message above the composer`);
  }

  // 2) Take over, the viewer in control mode with I'm done, minimize, chat usable, restore.
  for (const [width, height] of [[390, 844], [1280, 800]]) for (const theme of ['light', 'dark']) {
    const { context, page, state } = await open({ width, height, theme });
    await page.locator('[data-card="takeover"]').getByRole('button', { name: 'Take over', exact: true }).click();
    const viewer = page.locator('.viewer');
    await viewer.getByText("You're in control").waitFor();
    await page.waitForFunction(() => !!document.querySelector('.viewer__screen canvas'));
    await page.waitForTimeout(500);
    assert.ok(state.sockets.length === 1 && /\/screen\?mode=control$/.test(state.sockets[0]), `control socket: ${state.sockets}`);
    assert.equal(await viewer.getByRole('button', { name: "I'm done", exact: true }).count(), 1);
    await page.screenshot({ path: path.join(out, `viewer-control-${width}-${theme}.png`) });
    await viewer.getByRole('button', { name: 'Minimize computer' }).click();
    const mini = page.locator('.viewer.is-mini');
    await mini.waitFor();
    await page.waitForTimeout(300);
    const m = await page.evaluate(() => { const r = el => el.getBoundingClientRect(); const v = r(document.querySelector('.viewer.is-mini')), c = r(document.querySelector('.composer')); const canvas = document.querySelector('.viewer.is-mini canvas'); return { v: { top: v.top, bottom: v.bottom, left: v.left, right: v.right, width: v.width }, c: { top: c.top }, canvas: canvas ? canvas.getBoundingClientRect().width : 0 }; });
    assert.ok(m.v.bottom <= m.c.top, `${width}: the mini window does not cover the composer (${m.v.bottom} <= ${m.c.top})`);
    assert.ok(m.v.right <= width && m.v.left >= 0 && m.v.width < width * 0.75, `${width}: a small window inside the screen`);
    assert.ok(m.canvas > 50, 'the live screen keeps showing in the mini window');
    assert.equal(state.sockets.length, 1, 'minimizing keeps the same live connection (no reconnect)');
    assert.equal(await mini.getByRole('button', { name: "I'm done", exact: true }).count(), 1, "I'm done reachable on the mini window");
    assert.match(await mini.innerText(), /In control of Operator/, 'control mode kept');
    // The chat underneath stays usable: type in the composer while the mini window floats.
    const input = page.locator('.composer textarea, .composer [contenteditable="true"]').first();
    await input.click();
    await input.fill('Typing while the screen floats');
    assert.equal(await input.inputValue().catch(() => input.innerText()), 'Typing while the screen floats');
    await page.screenshot({ path: path.join(out, `viewer-minimized-${width}-${theme}.png`) });
    await input.fill('');
    await mini.getByRole('button', { name: 'Restore computer' }).click();
    await page.locator('.viewer:not(.is-mini)').getByText("You're in control").waitFor();
    assert.equal(state.sockets.length, 1, 'restoring keeps the live connection');
    assert.deepEqual(state.errors, []);
    await context.close();
    console.log(`PASS ${width} ${theme}: viewer in control with I'm done, minimize (live, control kept, clear of the composer, chat usable), restore`);
  }

  // 3) I'm done on the card: the real endpoint resolves the card; the agent continues (a user "I'm done" turn).
  {
    const { context, page, state } = await open({ width: 390, height: 844, theme: 'light' });
    const card = page.locator('[data-card="takeover"]');
    await card.getByRole('button', { name: "I'm done", exact: true }).click();
    await card.and(page.locator('[data-status="done"]')).waitFor();
    await card.getByText(/Done\. Control is back with Operator/).waitFor();
    assert.equal(await card.getByRole('button', { name: "I'm done" }).count(), 0, 'buttons replaced by the done note');
    assert.deepEqual(state.done.map(body => JSON.parse(body)), [{ seq: cardSeq }]);
    await page.reload(); await card.waitFor();
    assert.equal(await card.getAttribute('data-status'), 'done', 'the server marked the card done');
    await page.locator('.transcript').getByText("I'm done", { exact: true }).first().waitFor();
    await page.screenshot({ path: path.join(out, 'takeover-chat-390-light-done.png') });
    await context.close();
    console.log("PASS card I'm done: resolved on the server, card done, agent continues");
  }

  // 4) I'm done in the minimized viewer: hands control back and resolves the card.
  rearm();
  {
    const { context, page, state } = await open({ width: 1280, height: 800, theme: 'light' });
    await page.locator('[data-card="takeover"]').getByRole('button', { name: 'Take over', exact: true }).click();
    await page.locator('.viewer').getByText("You're in control").waitFor();
    await page.locator('.viewer').getByRole('button', { name: 'Minimize computer' }).click();
    const mini = page.locator('.viewer.is-mini');
    await mini.getByRole('button', { name: "I'm done", exact: true }).click();
    await mini.locator('.viewer__mini-title').getByText("Operator's computer").waitFor();
    assert.equal(await mini.getByRole('button', { name: "I'm done" }).count(), 0, 'control mode ended');
    assert.deepEqual(state.done.map(body => JSON.parse(body)), [{}]);
    await page.locator('[data-card="takeover"][data-status="done"]').waitFor();
    await context.close();
    console.log("PASS viewer I'm done: control handed back, card done");
  }
} finally { await browser.close(); screens.close(); await server.close(); }
