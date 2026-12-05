// FIX-C end to end: a Bot uses a custom MCP tool that needs approval. Local server, mock model,
// local MCP fixture and Chrome only; no live sign in and no external services.
// Checks: human labels (approval card, waiting reason, sidebar working state, Tasks list),
// the Tasks badge count through two approvals and completion, a stable sidebar order across
// reloads, and no 4xx responses on normal loads. Run after `npm run build -w web`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-fix-c-'));
const shots = path.resolve('docs/design/fix-1205-c');
fs.mkdirSync(shots, { recursive: true });
const children = [], logs = []; let browser;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function port() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
function start(args, env = {}) { const p = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(p); p.stdout.on('data', d => logs.push(String(d))); p.stderr.on('data', d => logs.push(String(d))); return p; }
async function until(fn, label = 'condition', tries = 400) { for (let i = 0; i < tries; i++) { const v = await fn(); if (v) return v; await sleep(100); } throw new Error(`Timed out waiting for ${label}`); }
const RAW = /mcp_[0-9a-f]{6,}|:bot:|\bbot_[A-Za-z0-9]{6,}|[0-9a-f]{12}/;

const apiPort = await port(), mockPort = await port(), mcpPort = await port();
const base = `http://127.0.0.1:${apiPort}`;
const fixtureFetch = path.join(tmp, 'fixture-fetch.mjs');
fs.writeFileSync(fixtureFetch, `const realFetch=globalThis.fetch;
globalThis.fetch=(input,init)=>{
 const request=new Request(input,init),url=new URL(request.url);
 if(url.origin!=='https://mcp-fixture.example')return realFetch(input,init);
 return realFetch('http://127.0.0.1:${mcpPort}'+url.pathname+url.search,{method:request.method,headers:request.headers,body:['GET','HEAD'].includes(request.method)?undefined:request.body,signal:request.signal,redirect:'error',duplex:'half'});
};`);

try {
  start(['tests/mock-provider.mjs', String(mockPort)]);
  start(['tests/fixtures/mcp-server.mjs', String(mcpPort)], { MCP_FIXTURE_WIKI: '1' });
  start(['--import', fixtureFetch, '--import', 'tsx', 'server/src/index.ts'], { DB_PATH: path.join(tmp, 'app.db'), FILES_DIR: path.join(tmp, 'files'), SESSION_SECRET: 'fix-c-test', COMPUTER_PROVIDER: 'local', DEV_LOGIN: '1', PORT: String(apiPort), APP_URL: base, SERVER_URL: base, DIRECT_API_KEY: 'mock-key', DIRECT_BASE_URL: `http://127.0.0.1:${mockPort}/v1`, OPENROUTER_API_KEY: '', COMPOSIO_API_KEY: '', LLM_PROVIDER: 'direct', SWARM_NO_SCHEDULER: '1', WHATSAPP_DISABLED: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0', ADMIN_EMAILS: '', INKBOX_TUNNEL: '0', UI_CUSTOMIZATION: 'on' });
  await until(() => fetch(base + '/api/health').then(r => r.ok).catch(() => false), 'server');
  const login = await fetch(base + '/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'fix-c@example.test', name: 'Fixture account' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  async function api(url, method = 'GET', body) { const r = await fetch(base + '/api' + url, { method, headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); const text = await r.text(); assert.ok(r.ok, `${method} ${url}: ${r.status} ${text}`); return JSON.parse(text); }

  // Two Bots created in a known order. The later one gets the user's most recent message,
  // which used to move it above the other on the next load.
  const qa = (await api('/bots', 'POST', { name: 'QA Test Bot' })).bot;
  await sleep(20);
  const studio = (await api('/bots', 'POST', { name: 'Brand Banner Studio' })).bot;
  for (const bot of [qa, studio]) await api(`/bots/${bot.id}/setup/skip`, 'POST');
  const server = (await api('/mcp/servers', 'POST', { name: 'DeepWiki', transport: 'http', url: 'https://mcp-fixture.example/mcp', bearerToken: 'secret-fixture-token', headers: { 'X-Fixture': 'header-secret' }, botIds: null })).server;
  await api(`/mcp/servers/${server.id}/test`, 'POST');
  const wiki = (await api('/mcp/servers')).servers[0].tools.find(t => t.name === 'ask_wiki_question').toolName;
  assert.match(wiki, /^mcp_[0-9a-f]{12}_\d+_ask_wiki_question_[0-9a-f]{8}$/);
  // The chat script names the tool by its readable name; the mock model maps it to the generated one.
  await fetch(`http://127.0.0.1:${mockPort}/_aliases`, { method: 'POST', body: JSON.stringify({ 'mcp:ask_wiki_question': wiki }) });

  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addCookies([{ name: 'swarm_session', value: cookie.slice(cookie.indexOf('=') + 1), url: base }]);
  await ctx.addInitScript(id => { if (!localStorage.getItem('swarm.selectedBot')) localStorage.setItem('swarm.selectedBot', id); localStorage.setItem('swarm.detailsOpen', '0'); }, qa.id);
  const page = await ctx.newPage(); page.setDefaultTimeout(20000);
  const errors = [], failures = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('response', r => { if (r.status() >= 400 && r.url().startsWith(base)) failures.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}${new URL(r.url()).search}`); });
  const theme = async mode => { await page.evaluate(m => { document.documentElement.dataset.theme = m; }, mode); await sleep(150); };
  const shoot = async name => { for (const mode of ['light', 'dark']) { await theme(mode); await page.screenshot({ path: path.join(shots, `${name}-${mode}.png`), animations: 'disabled' }); } await theme('light'); };

  // Item 5: a normal load makes no failing requests.
  await page.goto(base);
  await page.locator('.composer textarea, .composer [contenteditable]').first().waitFor();
  await sleep(1500);
  assert.deepEqual(failures, [], 'normal load must not produce 4xx responses');

  // Item 3: sidebar order is identical across reloads, regardless of recent messages.
  const order = () => page.locator('.sidebar .bot-row .bot-row__name, .sidebar .pinned__name').allTextContents();
  const first = await order();
  await api(`/bots/${studio.id}/messages`, 'POST', { text: 'mock: say Hello from the studio' });
  await sleep(500);
  await page.reload(); await page.locator('.composer textarea, .composer [contenteditable]').first().waitFor();
  const second = await order();
  await page.reload(); await page.locator('.composer textarea, .composer [contenteditable]').first().waitFor();
  const third = await order();
  assert.deepEqual(second, first, 'sidebar order changed on reload');
  assert.deepEqual(third, first, 'sidebar order changed on the second reload');
  assert.ok(first.indexOf('QA Test Bot') < first.indexOf('Brand Banner Studio'), `older Bot first: ${first.join(', ')}`);
  const roster = (await api('/bots')).bots.map(b => b.name);
  assert.deepEqual(first.filter(name => roster.includes(name)), roster.filter(name => first.includes(name)), 'server and sidebar agree on the order');
  await shoot('sidebar-order');
  assert.deepEqual(failures, [], 'reloads must not produce 4xx responses');

  // Items 1 and 2: two approvals for the custom tool, then a slow call, then the reply.
  const badge = page.locator('.sidebar-island', { hasText: 'Tasks' }).locator('.sidebar-island__count');
  const badgeValue = async () => { const text = (await badge.textContent().catch(() => '') ?? '').trim(); return /^\d+$/.test(text) ? Number(text) : 0; };
  const seen = [];
  let watching = true;
  const watcher = (async () => { while (watching) { const v = await badgeValue().catch(() => -1); if (seen.at(-1) !== v) seen.push(v); await sleep(50); } })();
  const message = (await api(`/bots/${qa.id}/messages`, 'POST', { text: `mock: mcp:ask_wiki_question {"message":"first"} | mcp:ask_wiki_question {"message":"__slow_cancel__"} | say Done with DeepWiki` })).row;
  const pendingCards = async () => (await api(`/bots/${qa.id}/rows`)).rows.filter(r => r.seq > message.seq && r.body.card === 'approval' && r.body.status === 'pending');
  await until(async () => (await pendingCards()).length === 1, 'first approval');
  const card = page.locator('.approval-card').filter({ hasText: 'ask_wiki_question' }).last();
  await card.waitFor();
  await page.getByText('Allow QA Test Bot to use ask_wiki_question on DeepWiki?', { exact: true }).last().waitFor();
  const waiting = page.locator('.activity-line.is-waiting');
  await waiting.getByText('DeepWiki: ask_wiki_question', { exact: true }).waitFor();
  await until(async () => await badgeValue() === 1, 'badge 1 for the first approval');
  assert.doesNotMatch(await waiting.innerText(), RAW, 'waiting reason shows no internal ids');
  assert.doesNotMatch(await card.innerText(), RAW, 'approval card shows no internal ids');
  await shoot('approval-chat');

  // The Tasks list shows the same approval once, with a human title.
  await page.locator('.sidebar-island', { hasText: 'Tasks' }).click();
  const item = page.locator('.task-card.is-attention').filter({ hasText: 'ask_wiki_question' });
  await item.first().waitFor();
  assert.equal(await item.count(), 1, 'one Tasks entry per approval');
  assert.match(await item.innerText(), /Allow QA Test Bot to use ask_wiki_question on DeepWiki\?/);
  assert.doesNotMatch(await page.locator('.tasks-view, main').first().innerText(), RAW, 'Tasks view shows no internal ids');
  await item.first().scrollIntoViewIfNeeded();
  await shoot('approvals-tasks');
  await page.locator('.sidebar .bot-row', { hasText: 'QA Test Bot' }).first().click();
  await card.waitFor();

  await card.getByRole('button', { name: 'Allow', exact: true }).click();
  await until(async () => (await pendingCards()).length === 1 && (await pendingCards())[0].body.args?.message === '__slow_cancel__', 'second approval');
  await until(async () => await badgeValue() === 1, 'badge 1 for the second approval');
  await page.locator('.approval-card').filter({ hasText: 'ask_wiki_question' }).last().getByRole('button', { name: 'Allow', exact: true }).click();
  await until(async () => await badgeValue() === 0, 'badge clears once answered');

  // While the slow call runs the sidebar row names the server and the tool.
  const working = page.locator('.sidebar .bot-row', { hasText: 'QA Test Bot' }).locator('.sidebar-working');
  await working.waitFor();
  await until(async () => /DeepWiki: ask_wiki_question/.test(await working.innerText()), 'sidebar working label');
  assert.doesNotMatch((await working.innerText()).replace(/\d+s$/, ''), RAW, 'sidebar working state shows no internal ids');
  assert.match(await working.getAttribute('title'), /^Calling DeepWiki: ask_wiki_question$/);
  await shoot('sidebar-working');

  const reply = await until(async () => (await api(`/bots/${qa.id}/rows`)).rows.find(r => r.seq > message.seq && r.body.role === 'assistant' && !r.body.streaming), 'final reply', 600);
  assert.match(reply.body.text, /Done with DeepWiki/);
  await sleep(1000);
  watching = false; await watcher;
  assert.equal(await badgeValue(), 0, 'badge is empty after everything is answered and done');
  assert.ok(!seen.includes(2), `badge never double counts one approval: ${seen.join(' -> ')}`);
  const needs = (await api('/needs-you')).items;
  assert.deepEqual(needs, [], 'nothing waits on the user');
  await shoot('tasks-badge-done');

  // Run log and activity feed use the same human names.
  const activity = (await api(`/activity?botId=${qa.id}`).catch(() => ({ events: [] }))).events ?? [];
  for (const event of activity.filter(e => e.tool === wiki)) {
    assert.equal(event.app, 'DeepWiki'); assert.equal(event.action, 'ask_wiki_question'); assert.equal(event.stepText, 'Calling DeepWiki: ask_wiki_question');
  }

  // 390: the approval label is readable on a phone too.
  await page.setViewportSize({ width: 390, height: 844 });
  const phone = (await api(`/bots/${qa.id}/messages`, 'POST', { text: `mock: mcp:ask_wiki_question {"message":"phone"} | say Phone done` })).row;
  await until(async () => (await api(`/bots/${qa.id}/rows`)).rows.some(r => r.seq > phone.seq && r.body.card === 'approval' && r.body.status === 'pending'), 'phone approval');
  await page.getByText('Allow QA Test Bot to use ask_wiki_question on DeepWiki?', { exact: true }).last().waitFor();
  await page.locator('.activity-line.is-waiting').getByText('DeepWiki: ask_wiki_question', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow at 390');
  await shoot('approval-chat-390');
  await page.locator('.approval-card').filter({ hasText: 'ask_wiki_question' }).last().getByRole('button', { name: "Don't allow", exact: true }).click();
  await until(async () => (await api('/needs-you')).items.length === 0, 'declined approval leaves Tasks');

  assert.deepEqual(failures, [], 'no 4xx responses during the session');
  assert.deepEqual(errors, []);
  console.log(`PASS fix-1205-c: human MCP labels, Tasks badge ${seen.join(' -> ')}, stable sidebar order (${first.join(', ')}), no 4xx.`);
} catch (e) { console.error(logs.join('').slice(-8000)); throw e; }
finally { await browser?.close(); for (const c of children) c.kill(); await sleep(300); fs.rmSync(tmp, { recursive: true, force: true }); }
