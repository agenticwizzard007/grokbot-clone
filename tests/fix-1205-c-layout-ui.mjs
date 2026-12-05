// FIX-C layout checks with a local server, mock model and Chrome only (no live sign in).
//  4. Chat header at 390, 600, 768, 1024, 1280, 1440: one subtitle line, ellipsis, no overlap.
//  6. Sidebar drawer at 390x844 and the sidebar at 1024x768 with Dashboards expanded: the last
//     Bot row is never covered, does not move after opening, and opens with a single tap.
//  7. The composer model pill names the plan the model really uses; Codex names use one spelling.
// Run after `npm run build -w web`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-fix-c-layout-'));
const shots = path.resolve('docs/design/fix-1205-c');
fs.mkdirSync(shots, { recursive: true });
const children = [], logs = []; let browser;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function port() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
function start(args, env = {}) { const p = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(p); p.stdout.on('data', d => logs.push(String(d))); p.stderr.on('data', d => logs.push(String(d))); return p; }
async function until(fn, label = 'condition', tries = 300) { for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(100); } throw new Error(`Timed out waiting for ${label}`); }

const plan = (id, name) => ({ id, name, short: name, author: id.startsWith('codex/') ? 'openai' : 'anthropic', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', reasoning: true, vision: true, context: 0, price: null, billing: 'plan' });
const codexModels = [plan('codex/gpt-6.1-sol', 'GPT-6.1-Sol'), plan('codex/gpt-6.1-terra', 'GPT-6.1 Terra'), plan('codex/gpt-5.6-terra', 'GPT-5.6-Terra')];
// A Codex plan account, and a Claude Max account that also connected Codex (the QA account shape).
const codexCatalog = { provider: 'codex-cli', billing: 'plan', plan: 'pro', canFast: false, defaultModel: 'codex/gpt-6.1-sol', favourites: [], plans: [], models: codexModels };
const claudeCatalog = { provider: 'claude-cli', billing: 'plan', plan: 'max', canFast: false, defaultModel: 'claude/opus', favourites: [], models: [plan('claude/opus', 'Opus 5.5')], plans: [{ provider: 'codex', models: codexModels, defaultModel: 'codex/gpt-6.1-sol' }] };

const apiPort = await port(), mockPort = await port();
const base = `http://127.0.0.1:${apiPort}`;
try {
  start(['tests/mock-provider.mjs', String(mockPort)]);
  start(['--import', 'tsx', 'server/src/index.ts'], { DB_PATH: path.join(tmp, 'app.db'), FILES_DIR: path.join(tmp, 'files'), SESSION_SECRET: 'fix-c-layout', COMPUTER_PROVIDER: 'local', DEV_LOGIN: '1', PORT: String(apiPort), APP_URL: base, SERVER_URL: base, DIRECT_API_KEY: 'mock-key', DIRECT_BASE_URL: `http://127.0.0.1:${mockPort}/v1`, OPENROUTER_API_KEY: '', COMPOSIO_API_KEY: '', LLM_PROVIDER: 'direct', SWARM_NO_SCHEDULER: '1', WHATSAPP_DISABLED: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0', ADMIN_EMAILS: '', INKBOX_TUNNEL: '0', UI_CUSTOMIZATION: 'on' });
  await until(() => fetch(base + '/api/health').then(r => r.ok).catch(() => false), 'server');
  const login = await fetch(base + '/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'fix-c-layout@example.test', name: 'Fixture account' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  async function api(url, method = 'GET', body, headers = {}) { const r = await fetch(base + '/api' + url, { method, headers: { cookie, origin: base, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); const text = await r.text(); assert.ok(r.ok, `${method} ${url}: ${r.status} ${text}`); return JSON.parse(text); }
  const primary = (await api('/bots')).bots.find(b => b.isPrimary);
  await api(`/bots/${primary.id}`, 'PATCH', { label: 'Chief of Staff', model: 'codex/gpt-6.1-sol', effort: 'medium' });
  for (const name of ['QA Test Bot', 'Brand Banner Studio']) { const { bot } = await api('/bots', 'POST', { name }); await api(`/bots/${bot.id}/setup/skip`, 'POST'); await sleep(10); }
  // Three dashboards, expanded by default, as on the QA account.
  const ui = await api('/ui/config');
  const doc = structuredClone(ui.doc);
  doc.dashboards = ['Sales pipeline', 'Operations', 'Weekly review'].map((name, i) => ({ id: `d_${String(i + 1).padStart(8, '0')}`, name, icon: 'layout-dashboard', widgets: [] }));
  await api('/ui/config', 'PUT', doc, { 'If-Match': `"${ui.revision}"` });

  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  async function open({ width, height, theme = 'light', catalog = codexCatalog, touch = false }) {
    const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: 'reduce', hasTouch: touch, isMobile: touch });
    await ctx.addCookies([{ name: 'swarm_session', value: cookie.slice(cookie.indexOf('=') + 1), url: base }]);
    await ctx.addInitScript(([id, theme]) => { localStorage.setItem('swarm.selectedBot', id); localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.detailsOpen', '0'); }, [primary.id, theme]);
    await ctx.route('**/api/models', r => r.fulfill({ json: catalog }));
    const page = await ctx.newPage(); page.setDefaultTimeout(15000);
    const errors = []; page.on('pageerror', e => errors.push(String(e)));
    await page.goto(`${base}/#bot/${primary.id}`);
    await page.locator('#shell-chat-header .bot-model-label').first().waitFor();
    return { ctx, page, errors };
  }

  // 4. Header: one line, truncation instead of wrapping, nothing runs into the buttons.
  for (const width of [390, 600, 768, 1024, 1280, 1440]) for (const theme of width === 768 || width === 1024 ? ['light', 'dark'] : ['light']) {
    const { ctx, page, errors } = await open({ width, height: 800, theme });
    const g = await page.evaluate(() => {
      const h = document.querySelector('#shell-chat-header .chat__header');
      const box = el => el && el.checkVisibility() ? el.getBoundingClientRect() : null;
      const sub = h.querySelector('.chat__subtitle'), title = h.querySelector('.chat__pill-name'), right = h.querySelector('.chat__header-right'), chip = h.querySelector('.chat__subtitle .bot-model-label');
      const s = box(sub), t = box(title), r = box(right), c = box(chip);
      return { sub: s && { top: s.top, bottom: s.bottom, right: s.right, height: s.height, line: parseFloat(getComputedStyle(sub).lineHeight) }, title: t && { bottom: t.bottom, right: t.right, height: t.height, line: parseFloat(getComputedStyle(title).lineHeight) }, right: r && { left: r.left }, chip: c && { left: c.left, right: c.right, top: c.top, bottom: c.bottom }, overflow: document.documentElement.scrollWidth > innerWidth, name: h.querySelector('.bot-model-label__name')?.textContent };
    });
    assert.equal(g.overflow, false, `${width}: no horizontal overflow`);
    assert.ok(g.sub.height <= g.sub.line + 2, `${width}: subtitle is one line (${g.sub.height}px)`);
    assert.ok(g.title.height <= g.title.line + 2, `${width}: title is one line (${g.title.height}px)`);
    assert.ok(g.chip.top >= g.title.bottom - 1, `${width}: model chip never sits under the title`);
    assert.ok(g.chip.right <= g.sub.right + 1 && g.sub.right <= g.right.left + 1 && g.title.right <= g.right.left + 1, `${width}: nothing runs into the header buttons ${JSON.stringify(g)}`);
    assert.equal(g.name, 'GPT-6.1-Sol');
    if (width === 768 || width === 1024) await page.screenshot({ path: path.join(shots, `chat-header-${width}-${theme}.png`), clip: { x: 0, y: 0, width, height: 120 } });
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  // 7. Plan name in the pill and one spelling for Codex names.
  {
    const { ctx, page } = await open({ width: 1280, height: 900, catalog: claudeCatalog });
    const pill = page.locator('.model-pill');
    await until(async () => /GPT-6\.1-Sol/.test(await pill.getAttribute('aria-label') ?? ''), 'pill label');
    const label = await pill.getAttribute('aria-label');
    assert.match(label, /Uses your Codex plan/, label);
    assert.doesNotMatch(label, /Claude/, label);
    await ctx.close();
    const codex = await open({ width: 1280, height: 900 });
    await codex.page.locator('.model-pill').click();
    const dialog = codex.page.getByRole('dialog');
    await dialog.getByText('GPT-6.1-Terra', { exact: true }).first().waitFor();
    assert.equal(await dialog.getByText('GPT-6.1 Terra', { exact: true }).count(), 0, 'no unhyphenated Codex name');
    assert.ok(await dialog.getByText('GPT-6.1-Sol', { exact: true }).count() > 0 && await dialog.getByText('GPT-5.6-Terra', { exact: true }).count() > 0);
    await codex.page.screenshot({ path: path.join(shots, 'model-picker-names-1280-light.png') });
    await codex.ctx.close();
  }

  // 6. The last Bot row: reachable, never covered, stable after opening, one tap opens it.
  for (const [width, height] of [[390, 844], [1024, 768]]) for (const theme of ['light', 'dark']) {
    const touch = width === 390;
    const { ctx, page, errors } = await open({ width, height, theme, touch });
    // The QA account's Usage card lists two connected plans and is taller than this fixture's
    // single API card; give the card that height so the last row meets its top edge, as it did there.
    if (touch) await page.addStyleTag({ content: '.sidebar__usage .sidebar-usage { min-height: 160px !important; height: 160px !important; }' });
    if (touch) await page.locator('.shell-menu').first().click();
    const sidebar = page.locator('.sidebar:visible');
    await sidebar.locator('.sidebar__dashboards').getByText('Weekly review').waitFor();
    assert.equal(await sidebar.locator('.sidebar__disclosure[aria-label="Dashboards"]').getAttribute('aria-expanded'), 'true', 'Dashboards expanded on first open');
    const row = sidebar.locator('.bot-row', { hasText: 'Brand Banner Studio' });
    const geometry = () => row.evaluate(el => {
      const scroll = el.closest('.sidebar__scroll, .sidebar__custom-scroll'), s = scroll.getBoundingClientRect(), r = el.getBoundingClientRect();
      const top = Math.max(r.top, s.top), bottom = Math.min(r.bottom, s.bottom);
      const x = r.left + r.width / 2, y = (top + bottom) / 2, hit = bottom > top ? document.elementFromPoint(x, y) : null;
      return { top: r.top, bottom: r.bottom, visible: Math.max(0, bottom - top), x, y, covered: !!hit && !el.contains(hit), transform: getComputedStyle(el).transform, scrollTop: scroll.scrollTop, max: scroll.scrollHeight - scroll.clientHeight };
    });
    await sleep(150);
    const first = await geometry();
    await sleep(1500);
    const later = await geometry();
    assert.equal(later.top, first.top, `${width}: the row does not move after opening`);
    assert.equal(first.transform, 'none', `${width}: the row is never moved out of place`);
    // A person scrolls the list until the row shows, as in the QA session: here it stops with
    // half of the row above the Usage card, where the row used to be moved out of view.
    await row.evaluate(el => {
      const scroll = el.closest('.sidebar__scroll, .sidebar__custom-scroll'), s = scroll.getBoundingClientRect(), r = el.getBoundingClientRect();
      const delta = r.top + r.height / 2 - s.bottom;
      if (delta > 0) scroll.scrollBy(0, Math.ceil(delta));
    });
    await sleep(200);
    const ready = await geometry();
    assert.ok(ready.visible >= 20, `${width}: part of the row is on screen ${JSON.stringify(ready)}`);
    assert.equal(ready.covered, false, `${width}: nothing covers the row ${JSON.stringify(ready)}`);
    assert.equal(ready.transform, 'none');
    if (theme === 'light' || touch) await page.screenshot({ path: path.join(shots, `sidebar-drawer-${width}-${theme}.png`) });
    if (touch) await page.touchscreen.tap(ready.x, ready.y); else await page.mouse.click(ready.x, ready.y);
    await until(async () => (await page.locator('#shell-chat-header .chat__pill-name').textContent().catch(() => '')) === 'Brand Banner Studio', `${width}: one tap opens the Bot`, 30);
    if (touch) assert.equal(await page.locator('.phone-drawer .sidebar').isVisible().catch(() => false), false, 'the drawer closes');
    assert.deepEqual(errors, []);
    await ctx.close();
  }
  console.log('PASS fix-1205-c layout: header one line at 390 to 1440, Codex plan in the pill label, one Codex spelling, last Bot row opens with one tap at 390x844 and 1024x768.');
} catch (e) { console.error(logs.join('').slice(-6000)); throw e; }
finally { await browser?.close(); for (const c of children) c.kill(); await sleep(300); fs.rmSync(tmp, { recursive: true, force: true }); }
