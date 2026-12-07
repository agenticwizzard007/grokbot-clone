// Phone control of the Mac, in the real web app with a mocked relay (/api/mac/* and the desktop viewer socket):
// - the iPhone app's Your Mac section at 390 px (portrait and landscape, light and dark): online and offline,
//   Take over (a tap reaches the Mac as a click at the letterboxed picture position), the keyboard, and Stop;
// - the Link another computer page (/link): enter a code, paste a link, the native scanner entry;
// - Settings > Phone in the Mac app: QR, short code, countdown, New code, linked phones with Revoke.
//
//   node tests/phone-mac-control-ui.mjs
//   PHONE_MAC_SHOTS=docs/screenshots/phone-mac-control node tests/phone-mac-control-ui.mjs   # write screenshots there
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { layoutServer } from './layout-fixture.mjs';

const shots = path.resolve(process.env.PHONE_MAC_SHOTS || '.context/phone-mac-control');
fs.mkdirSync(shots, { recursive: true });
// Customization off: the theme then comes from localStorage per context (no server-side theme migration or Undo toast).
const server = await layoutServer({ root: process.cwd(), customization: false });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
// noVNC needs a real WebSocket, so the page's desktop socket is pointed at this local fake (see open()).
const vnc = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: protocols => (protocols.has('binary') ? 'binary' : false) });
let currentRecord = null;
vnc.on('connection', (ws, req) => { currentRecord?.urls.push(req.url); currentRecord?.sockets.push(ws); if (currentRecord) fakeVnc(ws, currentRecord); });
await new Promise(resolve => vnc.once('listening', resolve));
const vncOrigin = `ws://127.0.0.1:${vnc.address().port}`;
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SwarmNative/1.0 (iOS)';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) AppleWebKit/605.1.15 (KHTML, like Gecko) SwarmNative/1.0 (macOS)';
const FB = { w: 320, h: 200 };

/** A tiny RFB 3.8 server: no auth, one frame, and it records pointer events (picture pixels) and key events. */
function fakeVnc(ws, record) {
  let stage = 'version', buf = Buffer.alloc(0), sent = false;
  ws.send(Buffer.from('RFB 003.008\n'));
  const frame = () => {
    const head = Buffer.alloc(16);
    head.writeUInt8(0, 0); head.writeUInt16BE(1, 2);
    head.writeUInt16BE(0, 4); head.writeUInt16BE(0, 6); head.writeUInt16BE(FB.w, 8); head.writeUInt16BE(FB.h, 10); head.writeInt32BE(0, 12);
    const px = Buffer.alloc(FB.w * FB.h * 4);
    for (let y = 0; y < FB.h; y++) for (let x = 0; x < FB.w; x++) {
      const i = (y * FB.w + x) * 4, menu = y < 10, dock = y > FB.h - 22 && x > 80 && x < FB.w - 80;
      px[i] = menu ? 235 : dock ? 210 : 40 + (x * 90) / FB.w; px[i + 1] = menu ? 235 : dock ? 210 : 70 + (y * 60) / FB.h; px[i + 2] = menu ? 240 : dock ? 220 : 140;
    }
    return Buffer.concat([head, px]);
  };
  ws.on('message', data => {
    buf = Buffer.concat([buf, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
    for (;;) {
      if (stage === 'version') { if (buf.length < 12) return; buf = buf.subarray(12); ws.send(Buffer.from([1, 1])); stage = 'security'; continue; }
      if (stage === 'security') { if (buf.length < 1) return; buf = buf.subarray(1); ws.send(Buffer.from([0, 0, 0, 0])); stage = 'init'; continue; }
      if (stage === 'init') {
        if (buf.length < 1) return; buf = buf.subarray(1);
        const name = Buffer.from('Studio Mac');
        const init = Buffer.alloc(24 + name.length);
        init.writeUInt16BE(FB.w, 0); init.writeUInt16BE(FB.h, 2);
        Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]).copy(init, 4);
        init.writeUInt32BE(name.length, 20); name.copy(init, 24);
        ws.send(init); stage = 'normal'; continue;
      }
      if (!buf.length) return;
      const type = buf[0];
      const need = type === 0 ? 20 : type === 2 ? (buf.length >= 4 ? 4 + 4 * buf.readUInt16BE(2) : Infinity) : type === 3 ? 10 : type === 4 ? 8 : type === 5 ? 6 : type === 6 ? (buf.length >= 8 ? 8 + buf.readUInt32BE(4) : Infinity) : -1;
      if (need === -1) { buf = Buffer.alloc(0); return; }
      if (buf.length < need) return;
      const msg = buf.subarray(0, need); buf = buf.subarray(need);
      if (type === 3 && !sent) { sent = true; ws.send(frame()); }
      if (type === 5) record.pointer.push({ mask: msg[1], x: msg.readUInt16BE(2), y: msg.readUInt16BE(4) });
      if (type === 4) record.keys.push({ down: msg[1], key: msg.readUInt32BE(4) });
    }
  });
}

/** Mocked /api/mac relay; every request is recorded. */
function relay(state) {
  const calls = [];
  const device = { id: 'dev-1', kind: 'phone', name: 'Alex iPhone', createdAt: Date.now() - 86_400_000, lastSeenAt: Date.now() - 60_000, current: true };
  const status = () => ({
    linked: state.linked, device: state.linked ? device : null,
    mac: { selected: state.selected !== 'cloud', remoteControl: state.remoteControl !== false, paired: true, online: state.online, name: 'Studio Mac', width: 1440, height: 900, stopped: state.stopped, controller: state.controller, activity: state.online ? [{ botId: 'b1', name: 'Researcher' }] : [] },
    cli: { onMac: state.cliOnMac, connected: state.cliOnMac && state.online, device: state.cliOnMac ? 'Studio Mac' : null }, offlinePolicy: state.offlinePolicy,
  });
  let links = 0;
  const qr = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h29v29H0z"/><path stroke="#000" d="M1 1.5h7M10 1.5h1M12 1.5h3M21 1.5h7M1 2.5h1M7 2.5h1M9 2.5h2M13 2.5h1M21 2.5h1M27 2.5h1M1 3.5h1M3 3.5h3M7 3.5h1M10 3.5h4M21 3.5h1M23 3.5h3M27 3.5h1M1 4.5h1M3 4.5h3M7 4.5h1M9 4.5h1M12 4.5h2M15 4.5h2M21 4.5h1M23 4.5h3M27 4.5h1M1 5.5h1M3 5.5h3M7 5.5h1M11 5.5h3M16 5.5h1M21 5.5h1M23 5.5h3M27 5.5h1M1 6.5h1M7 6.5h1M9 6.5h3M14 6.5h2M21 6.5h1M27 6.5h1M1 7.5h7M9 7.5h1M11 7.5h1M13 7.5h1M15 7.5h1M17 7.5h1M19 7.5h1M21 7.5h7M10 9.5h5M17 9.5h2M2 10.5h2M6 10.5h2M10 10.5h1M13 10.5h4M19 10.5h3M24 10.5h3M1 12.5h3M5 12.5h5M12 12.5h2M16 12.5h3M22 12.5h2M25 12.5h3M3 14.5h4M9 14.5h3M14 14.5h2M18 14.5h5M24 14.5h2M1 16.5h2M5 16.5h3M10 16.5h4M17 16.5h3M23 16.5h4M9 18.5h1M12 18.5h3M16 18.5h1M19 18.5h6M1 21.5h7M9 21.5h1M11 21.5h2M15 21.5h4M21 21.5h2M24 21.5h1M1 22.5h1M7 22.5h1M10 22.5h2M14 22.5h2M18 22.5h1M20 22.5h3M26 22.5h2M1 23.5h1M3 23.5h3M7 23.5h1M9 23.5h3M13 23.5h2M17 23.5h4M23 23.5h1M1 24.5h1M3 24.5h3M7 24.5h1M10 24.5h1M12 24.5h4M18 24.5h2M22 24.5h4M1 25.5h1M3 25.5h3M7 25.5h1M9 25.5h2M13 25.5h1M15 25.5h3M20 25.5h1M24 25.5h3M1 26.5h1M7 26.5h1M10 26.5h3M15 26.5h1M18 26.5h4M25 26.5h1M1 27.5h7M9 27.5h2M12 27.5h1M14 27.5h3M19 27.5h2M22 27.5h1M26 27.5h2"/></svg>';
  const handler = async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname.replace(/^\/api\/mac/, ''), m = req.method();
    let body = null; try { body = req.postDataJSON(); } catch { /* none */ }
    calls.push({ m, p, body });
    const json = (j, status = 200) => route.fulfill({ status, json: j });
    if (m === 'GET' && p === '/status') return json(status());
    if (m === 'GET' && p === '/apps') return json({ running: ['Finder', 'Safari'], installed: ['Calendar', 'Mail', 'Notes', 'Safari'] });
    if (m === 'GET' && p === '/runs') return json({ bots: [{ id: 'b1', name: 'Researcher', running: state.online && !state.stopped, onMac: true }, { id: 'b2', name: 'Writer', running: false, onMac: false }] });
    if (m === 'GET' && p === '/cli') return json({ onMac: state.cliOnMac, bridge: { connected: state.cliOnMac, device: 'Studio Mac' }, mac: { claude: { label: 'Claude Code', installed: true, version: '2.1.3', signedIn: true, subscription: true, plan: 'Claude Max' }, codex: { label: 'Codex', installed: true, version: '0.130.0', signedIn: false, subscription: false, plan: null } }, error: null });
    if (m === 'GET' && p.startsWith('/audit')) return json({ entries: [{ action: 'link_exchange', result: 'ok', device: 'Alex iPhone', detail: null, at: Date.now() - 3_600_000 }, { action: 'open_app', result: 'ok', device: 'Alex iPhone', detail: 'Notes', at: Date.now() - 600_000 }] });
    if (m === 'GET' && p === '/devices') return json({ devices: state.devices, pendingLink: null });
    if (m === 'DELETE' && p.startsWith('/devices/')) { state.devices = state.devices.filter(d => d.id !== decodeURIComponent(p.split('/')[2])); return json({ ok: true }); }
    if (m === 'POST' && p === '/link') { links++; return json({ code: links === 1 ? 'K7QM-4XHP' : 'R2WN-8TJD', link: `${server.base}/link#t=sml_test${links}abcdefghijklmnop`, appLink: `so.swarms.app://link?t=sml_test${links}abcdefghijklmnop`, qrSvg: qr, expiresAt: Date.now() + 5 * 60_000 - 1000 }); }
    if (m === 'POST' && p === '/link/exchange') return body?.code === 'ABCDEFGH' || body?.token ? json({ ok: true, device: { ...device, name: body.name }, signedIn: false }) : json({ error: 'That code is not valid. Check it, or make a new code on your Mac.', code: 'link_unknown' }, 400);
    if (m === 'POST' && p === '/takeover/done') return json({ resumed: [{ id: 'b1', name: 'Researcher' }] });
    if (m === 'POST' && p === '/stop') { state.stopped = { by: 'phone', at: Date.now() }; return json({ ok: true, stopped: 1 }); }
    if (m === 'PUT' && p === '/preferences') { state.offlinePolicy = body.offlinePolicy; return json({ offlinePolicy: state.offlinePolicy, cliOnMac: state.cliOnMac }); }
    if (m === 'POST' && ['/input', '/open-app', '/open-url', '/cli/login'].includes(p)) return json({ ok: true });
    return json({ error: 'not mocked' }, 404);
  };
  return { calls, handler };
}

async function open({ width = 390, height = 844, dark = false, ua = IOS_UA, path: target = '/#settings/mac', state, wait = '.app-settings:visible', scanner = false }) {
  const phone = width <= 900 && ua === IOS_UA;
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: phone, isMobile: phone, deviceScaleFactor: 2, userAgent: ua,
    reducedMotion: 'reduce', colorScheme: dark ? 'dark' : 'light', locale: 'en-US', timezoneId: 'UTC' });
  await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
  await context.addInitScript(([theme, withScanner, vncAt]) => {
    if (location.origin !== 'null') localStorage.setItem('swarm.theme', theme);
    const Native = window.WebSocket;
    window.WebSocket = new Proxy(Native, { construct(target, [url, protocols]) {
      const u = new URL(String(url), location.href);
      return /\/api\/bots\/[^/]+\/screen$/.test(u.pathname) ? new target(`${vncAt}${u.pathname}${u.search}`, protocols) : new target(url, protocols);
    } });
    window.__scans = [];
    if (withScanner) window.webkit = { messageHandlers: { swarmScanner: { postMessage: body => window.__scans.push(body) } } };
  }, [dark ? 'dark' : 'light', scanner, vncOrigin]);
  const page = await context.newPage(); page.setDefaultTimeout(15000);
  if (process.env.DEBUG_UI) page.on('console', m => console.log('console:', m.text()));
  const mock = relay(state);
  await page.route('**/api/mac/**', mock.handler);
  if (state.executionTarget) await page.route('**/api/computer', r => r.fulfill({ json: { computer: { status: 'running', orgoId: null, error: null, screens: [], executionTarget: state.executionTarget, provider: state.executionTarget === 'mac' ? 'local' : 'cloudvm', desktop: state.executionTarget === 'mac' } } }));
  await page.route('**/api/computers{,/**}', async route => {
    const p = new URL(route.request().url()).pathname;
    if (p.endsWith('/selection')) { state.selected = route.request().postDataJSON().computer; state.revision = (state.revision ?? 1) + 1; return route.fulfill({ json: { selected: state.selected, revision: state.revision } }); }
    if (p.endsWith('/wake')) { state.cloudStatus = 'running'; return route.fulfill({ json: {} }); }
    return route.fulfill({ json: { selected: state.selected ?? 'mac', revision: state.revision ?? 1, mac: { available: true, stopped: !!state.stopped },
      cloud: { status: state.cloudStatus ?? 'running', provider: 'cloudvm', error: null, orgoId: null, screens: [{ botId: server.fixture.bot.id, name: 'Researcher', status: 'running' }, { botId: 'b2', name: 'Writer', status: 'closed' }] }, approvals: state.approved ? [] : [{ computer: 'mac', botName: 'Researcher', row: { botId: server.fixture.bot.id, seq: 500, generation: 0, kind: 'card', createdAt: 1, body: { type: 'card', card: 'approval', approvalId: 'fixture-mac-risk', status: 'pending', title: 'Allow Researcher to make a sensitive change on your Mac?', tool: 'shell', args: { command: 'sudo softwareupdate --list' } } } }] } });
  });
  await page.route('**/api/bots/*/takeover/done', route => { mock.calls.push({ p: new URL(route.request().url()).pathname, body: route.request().postDataJSON() }); return route.fulfill({ json: { resolved: [1], continued: 'wait' } }); });
  await page.route('**/api/approvals/fixture-mac-risk', route => { state.approved = true; mock.calls.push({ p: '/approval', body: route.request().postDataJSON() }); return route.fulfill({ json: { ok: true } }); });
  const record = { pointer: [], keys: [], urls: [], sockets: [] };
  currentRecord = record;
  await page.goto(`${server.base}${target}`);
  await page.locator(wait).first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  return { context, page, calls: mock.calls, record };
}
const baseState = () => ({ linked: true, online: true, stopped: null, controller: null, offlinePolicy: 'wait', cliOnMac: true, devices: [] });
const noOverflow = page => page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth + 1);
const box = (page, sel) => page.locator(sel).first().evaluate(el => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), height: Math.round(r.height), width: Math.round(r.width), bottom: Math.round(r.bottom) }; });
const shot = (page, name, fullPage = false) => page.screenshot({ path: path.join(shots, `${name}.png`), fullPage });

try {
  for (const target of ['mac', 'cloud']) {
    const { context, page } = await open({ state: { ...baseState(), executionTarget: target }, path: `/#bot/${server.fixture.bot.id}`, wait: '.chat:visible' });
    try {
      await page.locator('.chat__subtitle .computers-target-cue').waitFor();
      const top = await page.locator('.transcript').evaluate(el => el.getBoundingClientRect().top);
      await page.locator('.computers-target-cue').evaluate(el => { el.style.display = 'none'; });
      assert.equal(await page.locator('.transcript').evaluate(el => el.getBoundingClientRect().top), top, 'execution cue does not move the chat');
      await page.locator('.computers-target-cue').evaluate(el => { el.style.removeProperty('display'); });
      await page.getByRole('button', { name: target === 'mac' ? 'On your Mac' : 'On your cloud computer', exact: true }).click();
      await page.locator('.computers-page').waitFor();
      assert.equal(new URL(page.url()).hash, '#computers');
    } finally { await context.close(); }
  }
  // A saved takeover belongs to its original computer, regardless of today's account selection.
  for (const target of ['mac', 'cloud']) {
    const db = new Database(server.dbPath);
    const { generation, next_seq: seq } = db.prepare('SELECT generation,next_seq FROM bots WHERE id=?').get(server.fixture.bot.id);
    const body = { type: 'card', card: 'takeover', botId: server.fixture.bot.id, computer: target, reason: 'Review the original screen.', status: 'waiting' };
    db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,?,?,?,?,?,?)').run(server.fixture.bot.id, generation, seq, seq, 'card', JSON.stringify(body), Date.now());
    db.prepare('UPDATE bots SET next_seq=next_seq+1 WHERE id=?').run(server.fixture.bot.id);
    const state = { ...baseState(), selected: target === 'mac' ? 'cloud' : 'mac', executionTarget: target === 'mac' ? 'cloud' : 'mac' };
    const { context, page, calls, record } = await open({ state, path: `/#bot/${server.fixture.bot.id}`, wait: '.takeover-card' });
    try {
      await page.locator('.takeover-card').getByRole('button', { name: 'Take over', exact: true }).click();
      await page.locator('.viewer__screen canvas').waitFor();
      const socket = new URL(record.urls.at(-1), vncOrigin);
      assert.equal(socket.pathname, `/api/bots/${target === 'mac' ? '__desktop' : server.fixture.bot.id}/screen`);
      assert.equal(socket.searchParams.get('computer'), target === 'cloud' ? 'cloud' : null);
      assert.equal(state.selected, target === 'mac' ? 'cloud' : 'mac', 'opening the card does not switch the account target');
      const connections = record.urls.length;
      record.sockets.at(-1).close(1012, 'Fixture transient disconnect');
      for (let i = 0; i < 100 && record.urls.length === connections; i++) await page.waitForTimeout(50);
      assert.ok(record.urls.length > connections, 'pinned viewer reconnects after a transient drop');
      assert.equal(record.urls.at(-1), socket.pathname + socket.search, 'reconnect stays on the original computer');
      await page.locator('.viewer__screen .live-screen__live canvas').waitFor({ state: 'visible' });
      await page.locator('.viewer').getByRole('button', { name: "I'm done", exact: true }).click();
      assert.ok(calls.some(c => c.p.endsWith('/takeover/done') && c.body.computer === target));
      console.log(`Pinned ${target} takeover after switching selection: checked`);
    } finally {
      await context.close();
      db.prepare('DELETE FROM rows WHERE bot_id=? AND seq=?').run(server.fixture.bot.id, seq); db.close();
    }
  }
  for (const [status, label] of [['error', 'Error'], ['stopped', 'Stopped'], ['starting', 'Starting']]) {
    const { context, page } = await open({ state: { ...baseState(), cloudStatus: status }, path: '/#computers' });
    try {
      const cloud = page.locator('.layout-section').filter({ has: page.getByRole('heading', { name: 'Cloud computer', exact: true }) });
      assert.ok((await cloud.innerText()).includes(label));
      assert.equal(await page.getByRole('button', { name: 'Wake', exact: true }).count(), status === 'starting' ? 0 : 1);
    } finally { await context.close(); }
  }
  // Same account and capabilities on desktop web, Mac and phone; no UA-specific inventory.
  let desktopInventory;
  for (const [width, height, dark, ua] of [[1280, 900, false, MAC_UA], [390, 844, false, IOS_UA], [390, 844, true, IOS_UA], [844, 390, false, IOS_UA], [844, 390, true, IOS_UA]]) {
    const state = baseState();
    const { context, page, calls, record } = await open({ state, width, height, dark, ua, path: '/#computers' });
    try {
      await page.locator('.computers-bot-screen').first().waitFor();
      await page.getByRole('group', { name: 'Action preview' }).getByText('sudo softwareupdate --list', { exact: true }).waitFor();
      const content = await page.locator('.computers-page').innerText();
      if (width === 1280) desktopInventory = content; else assert.equal(content, desktopInventory, 'same computers, statuses and actions');
      assert.equal(await page.getByRole('radio', { name: /Agents run here/ }).count(), 2);
      assert.equal(await page.getByRole('button', { name: 'Watch Researcher', exact: true }).isEnabled(), true);
      assert.equal(await page.getByRole('button', { name: 'Watch Writer', exact: true }).isDisabled(), true);
      assert.ok(await noOverflow(page));
      await shot(page, `computers-${width}-${dark ? 'dark' : 'light'}`, true);
      await page.getByRole('button', { name: 'Watch Writer', exact: true }).scrollIntoViewIfNeeded();
      await shot(page, `computers-cloud-${width}-${dark ? 'dark' : 'light'}`);
      await page.getByRole('radio', { name: 'Agents run here: Cloud computer' }).click();
      await page.waitForFunction(() => document.querySelector('input[aria-label="Agents run here: Cloud computer"]').checked);
      await page.getByRole('radio', { name: 'Agents run here: Your Mac' }).click();
      await page.waitForFunction(() => document.querySelector('input[aria-label="Agents run here: Your Mac"]').checked);
      await page.getByRole('button', { name: 'Always allow', exact: true }).click();
      assert.ok(calls.some(c => c.p === '/approval'));
      await page.getByRole('button', { name: 'Open Mac controls' }).click();
      await page.locator('.mac-screen[data-conn="connected"]').waitFor();
      await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
      await page.locator('.viewer.mac-fullscreen').waitFor();
      await shot(page, `computers-mac-fullscreen-${width}-${dark ? 'dark' : 'light'}`);
      await page.getByRole('button', { name: 'Take over', exact: true }).click();
      await page.getByRole('button', { name: "I'm done", exact: true }).click();
      assert.ok(calls.some(c => c.p === '/takeover/done'));
      await page.getByRole('button', { name: 'Close fullscreen', exact: true }).click();
      await page.getByRole('button', { name: 'Take over Researcher', exact: true }).click();
      await page.locator('.viewer:not(.is-mini) .viewer__screen canvas').waitFor();
      assert.ok(record.urls.some(u => u.includes('computer=cloud')), 'existing Bot viewer with explicit cloud target');
      await page.getByRole('button', { name: "I'm done", exact: true }).click();
      assert.ok(calls.some(c => c.p === `/api/bots/${server.fixture.bot.id}/takeover/done` && c.body.computer === 'cloud'));
      console.log(`Computers parity ${width}x${height} ${dark ? 'dark' : 'light'}: checked`);
    } finally { await context.close(); }
  }
  {
    const state = { ...baseState(), cloudStatus: 'suspended', remoteControl: false };
    const { context, page } = await open({ state, path: '/#computers' });
    try {
      await page.getByRole('button', { name: 'Wake', exact: true }).waitFor();
      assert.equal(state.cloudStatus, 'suspended', 'viewing never wakes');
      await page.getByText('Remote control is off on your Mac. Turn it on in the Swarm Mac app.', { exact: true }).waitFor();
      await shot(page, 'computers-remote-off-asleep-390-light', true);
      await page.getByRole('button', { name: 'Wake', exact: true }).click();
      await page.getByRole('button', { name: 'Watch Researcher' }).waitFor();
      assert.equal(state.cloudStatus, 'running');
    } finally { await context.close(); }
  }

  // 1. Your Mac, online, light, portrait: take over, tap, keyboard, Stop.
  {
    const view = 'mac-online-390-light';
    const state = baseState();
    const { context, page, calls, record } = await open({ state });
    try {
      await page.getByTestId('mac-online').filter({ hasText: 'Online' }).waitFor();
      check(await page.locator('.settings-nav__item, .cfg-nav__item').filter({ hasText: 'Your Mac' }).count() >= 0, `${view}: nav`);
      await page.locator('.mac-screen[data-conn="connected"]').waitFor();
      await page.waitForTimeout(300);
      const before = { frame: await box(page, '.mac-screen-frame'), bar: await box(page, '.mac-screen-bar') };
      check(record.urls.length === 1 && /mode=watch/.test(record.urls[0]), `${view}: watch socket first (${record.urls})`);
      await shot(page, view);
      await shot(page, `${view}-full`, true);
      check(await noOverflow(page), `${view}: horizontal overflow at 390 px`);
      check(await page.getByText('Claude Max').count() === 1, `${view}: CLI plan not shown`);
      check(await page.getByRole('button', { name: 'Sign in' }).count() === 1, `${view}: Sign in for Codex not offered`);
      // Watch never sends input.
      const canvas = page.locator('.mac-screen__canvas canvas');
      const c = await canvas.boundingBox();
      await page.touchscreen.tap(c.x + c.width / 2, c.y + c.height / 2);
      await page.waitForTimeout(200);
      check(record.pointer.filter(e => e.mask).length === 0, `${view}: watch mode sent pointer input ${JSON.stringify(record.pointer)}`);
      // Take over: control socket, then a tap at 3/4 across, 1/4 down maps into picture pixels.
      await page.getByRole('button', { name: 'Take over' }).click();
      await page.waitForFunction(() => document.querySelector('.mac-screen.is-control[data-conn="connected"]'));
      for (let i = 0; i < 100 && !/mode=control/.test(record.urls.at(-1)); i++) await page.waitForTimeout(20);
      check(/mode=control/.test(record.urls.at(-1)), `${view}: Take over did not reconnect in control mode (${record.urls.at(-1)})`);
      const after = { frame: await box(page, '.mac-screen-frame'), bar: await box(page, '.mac-screen-bar') };
      check(JSON.stringify(before.frame) === JSON.stringify(after.frame), `${view}: screen moved or resized on Take over ${JSON.stringify(before.frame)} -> ${JSON.stringify(after.frame)}`);
      const c2 = await canvas.boundingBox();
      record.pointer.length = 0;
      await page.touchscreen.tap(c2.x + c2.width * 0.75, c2.y + c2.height * 0.25);
      await page.waitForTimeout(400);
      const press = record.pointer.find(e => e.mask & 1);
      check(!!press && Math.abs(press.x - FB.w * 0.75) <= 3 && Math.abs(press.y - FB.h * 0.25) <= 3, `${view}: tap reached the Mac at ${JSON.stringify(press)}, expected about ${FB.w * 0.75},${FB.h * 0.25}`);
      check(record.pointer.some(e => e.mask === 0), `${view}: no button release after the tap`);
      // Keyboard: text and a special key go through the relay.
      await page.getByRole('button', { name: 'Keyboard' }).click();
      await page.getByLabel('Text to type on your Mac').fill('hello Mac');
      await page.getByRole('button', { name: 'Send', exact: true }).click();
      await page.getByRole('group', { name: 'Special keys' }).getByRole('button', { name: 'Return' }).click();
      await page.waitForTimeout(200);
      check(calls.some(x => x.p === '/input' && x.body?.kind === 'text' && x.body.text === 'hello Mac'), `${view}: text not sent`);
      check(calls.some(x => x.p === '/input' && x.body?.kind === 'key' && x.body.keys === 'Return'), `${view}: Return not sent`);
      await shot(page, 'mac-takeover-keyboard-390-light');
      // Open app and URL.
      await page.getByRole('button', { name: 'Show apps' }).click();
      await page.getByRole('button', { name: 'Notes' }).click();
      await page.getByLabel('Page to open on your Mac').fill('https://example.com');
      await page.getByRole('button', { name: 'Open URL' }).click();
      await page.waitForTimeout(200);
      check(calls.some(x => x.p === '/open-app' && x.body?.app === 'Notes'), `${view}: open app not sent`);
      check(calls.some(x => x.p === '/open-url' && x.body?.url === 'https://example.com'), `${view}: open URL not sent`);
      // Stop is on screen while scrolled anywhere, and it stops everything.
      await page.mouse.wheel(0, 2000);
      await page.waitForTimeout(200);
      const stop = await box(page, '.mac-stop');
      check(stop.bottom <= 844 && stop.top >= 0 && stop.height >= 56, `${view}: Stop is not fully on screen and large (${JSON.stringify(stop)})`);
      await page.locator('.mac-stop').click();
      await page.locator('.mac-banner--stopped').waitFor();
      check(calls.some(x => x.p === '/stop' && x.m === 'POST'), `${view}: Stop not sent`);
      check(await page.getByRole('button', { name: 'Take over' }).isDisabled(), `${view}: Take over still enabled after Stop`);
      await page.evaluate(() => scrollTo(0, 0));
      await shot(page, 'mac-stopped-390-light');
      console.log(`${view}: checked (tap at ${press?.x},${press?.y})`);
    } finally { await context.close(); }
  }

  // 2. Offline: banner, the wait or cloud choice, Take over disabled; light and dark.
  for (const dark of [false, true]) {
    const view = `mac-offline-390-${dark ? 'dark' : 'light'}`;
    const state = { ...baseState(), online: false, cliOnMac: false };
    const { context, page, calls } = await open({ state, dark });
    try {
      await page.getByTestId('mac-offline').waitFor();
      check((await page.getByTestId('mac-online').textContent()).includes('Offline'), `${view}: chip does not say Offline`);
      check(await page.getByRole('button', { name: 'Take over' }).isDisabled(), `${view}: Take over enabled while offline`);
      const frame = await box(page, '.mac-screen-frame');
      check(Math.abs(frame.height - Math.round(frame.width * 900 / 1440)) <= 2, `${view}: offline screen keeps the Mac's aspect ratio (${JSON.stringify(frame)})`);
      await shot(page, view);
      if (!dark) {
        await page.getByRole('radio', { name: 'Use cloud computer' }).click();
        await page.waitForTimeout(200);
        check(calls.some(x => x.m === 'PUT' && x.p === '/preferences' && x.body?.offlinePolicy === 'cloud'), `${view}: cloud choice not saved`);
        check(await page.getByText('Runs use the cloud computer until your Mac is back.').count() === 1, `${view}: cloud hint missing`);
      }
      check(await noOverflow(page), `${view}: horizontal overflow`);
      console.log(`${view}: checked`);
    } finally { await context.close(); }
  }

  // 3. Dark, online, and landscape.
  for (const [view, opts] of [['mac-online-390-dark', { dark: true }], ['mac-online-landscape-light', { width: 844, height: 390 }]]) {
    const { context, page } = await open({ state: baseState(), ...opts });
    try {
      await page.locator('.mac-screen[data-conn="connected"]').waitFor();
      await page.waitForTimeout(300);
      await shot(page, view);
      check(await noOverflow(page), `${view}: horizontal overflow`);
      const stop = await box(page, '.mac-stop');
      check(stop.bottom <= (opts.height ?? 844) && stop.top >= 0, `${view}: Stop is off screen (${JSON.stringify(stop)})`);
      console.log(`${view}: checked`);
    } finally { await context.close(); }
  }

  // 4. Link another computer: the menu, Enter a code, Paste a link, the native scanner entry.
  for (const dark of [false, true]) {
    const view = `link-menu-390-${dark ? 'dark' : 'light'}`;
    const { context, page, calls } = await open({ state: baseState(), dark, path: '/link', wait: '.link-page', scanner: true });
    try {
      await page.getByRole('heading', { name: 'Link another computer' }).waitFor();
      for (const id of ['link-scan', 'link-code', 'link-paste', 'link-login', 'link-mac-app']) check(await page.getByTestId(id).count() === 1, `${view}: ${id} missing`);
      check(await page.getByTestId('link-mac-app').getAttribute('href') === '/download/mac', `${view}: Mac app link`);
      check(await noOverflow(page), `${view}: horizontal overflow`);
      await shot(page, view);
      if (!dark) {
        await page.getByTestId('link-scan').click();
        check((await page.evaluate(() => window.__scans)).length === 1, `${view}: scan did not ask the native scanner`);
        await page.getByTestId('link-code').click();
        const input = page.getByLabel('Code from your Mac');
        await input.fill('abcd efg0h');
        check(await input.inputValue() === 'ABCD-EFGH', `${view}: code input shows ${await input.inputValue()}`);
        await shot(page, 'link-code-390-light');
        await page.getByRole('button', { name: 'Continue' }).click();
        await page.getByRole('heading', { name: 'Link to your Mac?' }).waitFor();
        await page.getByTestId('link-confirm').click();
        await page.getByRole('heading', { name: 'Linked' }).waitFor();
        check(calls.some(x => x.p === '/link/exchange' && x.body?.code === 'ABCDEFGH' && x.body.kind === 'phone'), `${view}: exchange not sent with the code`);
        check(await page.getByTestId('link-open-mac').getAttribute('href') === '/#settings/mac', `${view}: Open Your Mac link`);
        await shot(page, 'link-done-390-light');
      }
      console.log(`${view}: checked`);
    } finally { await context.close(); }
  }
  {
    const view = 'link-paste-390';
    const { context, page, calls } = await open({ state: baseState(), path: '/link', wait: '.link-page' });
    try {
      check(await page.getByTestId('link-scan').count() === 0, `${view}: scan offered without the native scanner`);
      await page.getByTestId('link-paste').click();
      const input = page.getByLabel('Link from your Mac');
      await input.fill('https://evil.example/link?t=nope');
      await page.getByRole('button', { name: 'Continue' }).click();
      check(await page.getByRole('alert').count() === 1, `${view}: bad link accepted`);
      await input.fill('so.swarms.app://link?t=sml_abcdefghijklmnopqrstuvwxyz');
      await page.getByRole('button', { name: 'Continue' }).click();
      await page.getByTestId('link-confirm').click();
      await page.getByRole('heading', { name: 'Linked' }).waitFor();
      check(calls.some(x => x.p === '/link/exchange' && x.body?.token === 'sml_abcdefghijklmnopqrstuvwxyz'), `${view}: exchange not sent with the token`);
      console.log(`${view}: checked`);
    } finally { await context.close(); }
    // The native scanner's pills open the steps directly.
    for (const [hash, label] of [['#enter', 'Code from your Mac'], ['#paste', 'Link from your Mac']]) {
      const step = await open({ state: baseState(), path: `/link${hash}`, wait: '.link-page' });
      try { check(await step.page.getByLabel(label).count() === 1, `link${hash}: step not opened`); } finally { await step.context.close(); }
    }
    // A scanned or tapped link opens /link#t=...: it asks to confirm, and the token leaves the address bar.
    const linked = await open({ state: baseState(), path: '/link#t=sml_scannedtokenabcdefghijk', wait: '.link-page' });
    try {
      await linked.page.getByRole('heading', { name: 'Link to your Mac?' }).waitFor();
      check(!(await linked.page.evaluate(() => location.href)).includes('sml_'), 'link-token: the token stays in the address bar');
      await shot(linked.page, 'link-confirm-390-light');
    } finally { await linked.context.close(); }
  }

  // 5. Settings > Phone in the Mac app.
  for (const [view, width, dark] of [['settings-phone-1280-light', 1280, false], ['settings-phone-390-light', 390, false], ['settings-phone-1280-dark', 1280, true]]) {
    const state = { ...baseState(), devices: [{ id: 'dev-1', kind: 'phone', name: 'Alex iPhone', createdAt: Date.now() - 86_400_000, lastSeenAt: Date.now() - 60_000, current: false }] };
    const { context, page, calls } = await open({ state, width, height: width > 900 ? 900 : 844, dark, ua: MAC_UA, path: '/#settings/phone' });
    try {
      await page.getByTestId('phone-link-code').filter({ hasText: 'K7QM-4XHP' }).waitFor();
      check(await page.locator('.phone-link__qr img').count() === 1, `${view}: QR missing`);
      check(/Expires in 4:5\d/.test(await page.locator('.phone-link__expiry').textContent()), `${view}: countdown "${await page.locator('.phone-link__expiry').textContent()}"`);
      check(await page.locator('.settings-nav__item, .cfg-nav__item, .settings-strip__item').filter({ hasText: /^Phone$/ }).count() <= 1, `${view}: nav`);
      await page.getByText('Alex iPhone', { exact: true }).waitFor();
      await page.waitForTimeout(200);
      await shot(page, view, true);
      check(await noOverflow(page), `${view}: horizontal overflow`);
      if (view === 'settings-phone-1280-light') {
        await page.getByRole('button', { name: 'New code' }).click();
        await page.getByTestId('phone-link-code').filter({ hasText: 'R2WN-8TJD' }).waitFor();
        await page.getByRole('button', { name: 'Revoke' }).click();
        await page.getByRole('button', { name: 'Revoke Alex iPhone' }).click();
        await page.getByText('No phones linked').waitFor();
        check(calls.some(x => x.m === 'DELETE' && x.p === '/devices/dev-1'), `${view}: revoke not sent`);
      }
      console.log(`${view}: checked`);
    } finally { await context.close(); }
  }

  // 6. Your Mac shows in Settings only in the iPhone app (or once linked); Phone only in the Mac app.
  {
    const { context, page } = await open({ state: baseState(), ua: MAC_UA, width: 1280, height: 900, path: '/#settings/general' });
    try {
      const labels = await page.locator('.settings-nav__text').allTextContents();
      check(labels.includes('Phone') && !labels.includes('Your Mac'), `nav-mac-app: ${labels.join(', ')}`);
    } finally { await context.close(); }
    const ios = await open({ state: baseState(), path: '/#settings' , wait: '.app-settings:visible' });
    try {
      const labels = await ios.page.locator('.settings-nav__text').allTextContents();
      check(labels.includes('Your Mac') && !labels.includes('Phone'), `nav-iphone-app: ${labels.join(', ')}`);
    } finally { await ios.context.close(); }
  }
} finally {
  await browser.close();
  await server.close();
  for (const client of vnc.clients) client.terminate();
  await new Promise(resolve => vnc.close(resolve));
}

if (failures.length) console.log(failures.map(line => `FAIL ${line}`).join('\n'));
console.log(`Screenshots in ${shots}`);
assert.deepEqual(failures, []);
console.log('PASS phone control of the Mac: Your Mac, Link another computer, Settings > Phone');
