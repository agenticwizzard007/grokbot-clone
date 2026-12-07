// Owner report (deploy freeze 2): "every time we perform a longer workflow, the connection error
// fully breaks". A real app server is killed mid run and started again on the same database.
// The open chat must reconnect on its own, pick up the run the server resumes, show the final
// reply and drop the stale working state: no reload, no click. Runs on the web and with the
// Mac and iOS WKWebView shell user agents. Local processes and a scripted model only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = process.cwd();
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-reconnect-ui-'));
const shots = path.join(root, '.context/chat-reconnect');
await fs.mkdir(shots, { recursive: true });
async function port() { const s = http.createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const n = s.address().port; await new Promise(r => s.close(r)); return n; }
const apiPort = await port(), uiPort = await port(), modelPort = await port();
const origin = `http://127.0.0.1:${uiPort}`;
const RESUMED_LINE = 'Resumed after an app update and restart';
const FINAL = 'All three reports are merged into one summary. Revenue is up 12 percent and the two open risks are listed at the end.';

// ---------- scripted model, outside the server so it survives the restart ----------
// The first foreground call of each turn hangs (the server dies while it waits); any later call
// for that turn, which only the automatic resume can make, answers with the final reply.
const calls = new Map();
let modelCalls = 0;
let nextId = 0;
const id = prefix => `${prefix}_fixture${++nextId}`;
const model = http.createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url?.startsWith('/v1/models')) return json(200, { object: 'list', data: [{ id: 'openai/gpt-4.1', object: 'model' }] });
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/responses') || req.url.includes('compact')) return json(404, { error: { message: 'not mocked' } });
    const body = JSON.parse(raw || '{}');
    const input = Array.isArray(body.input) ? body.input : [];
    const foreground = Array.isArray(body.tools) && body.tools.length > 0 && !body.text?.format?.schema;
    let text = body.text?.format?.schema ? '{}' : 'Noted.';
    if (foreground) {
      const last = input.findLastIndex(item => item.role === 'user');
      const content = last >= 0 ? input[last].content : '';
      const prompt = typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join(' ');
      const key = prompt.match(/run (\w+)/)?.[1] ?? prompt;
      const count = (calls.get(key) ?? 0) + 1;
      calls.set(key, count); modelCalls++;
      if (count === 1) return; // hangs until the server process is killed
      text = FINAL;
    }
    const item = { type: 'message', id: id('msg'), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    const response = { id: id('resp'), object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model, status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } };
    if (!body.stream) return json(200, response);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    let seq = 0;
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
    ev('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    ev('response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } });
    for (let i = 0; i < text.length; i += 24) ev('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text.slice(i, i + 24) });
    ev('response.output_item.done', { output_index: 0, item });
    ev('response.completed', { response });
    res.end();
  });
}).listen(modelPort, '127.0.0.1');
await once(model, 'listening');

const env = {
  PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1',
  DB_PATH: path.join(tmp, 'db'), FILES_DIR: path.join(tmp, 'files'), CLI_PROFILES_DIR: path.join(tmp, 'profiles'), SESSION_SECRET: 'chat-reconnect-local',
  COMPUTER_PROVIDER: 'local', PORT: String(apiPort), APP_URL: origin, SERVER_URL: origin, SWARM_API: `http://127.0.0.1:${apiPort}`,
  DIRECT_API_KEY: 'fixture', DIRECT_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_PROVIDER: 'direct', OPENROUTER_API_KEY: '',
  COMPOSIO_API_KEY: '', INKBOX_TUNNEL: '0', WHATSAPP_DISABLED: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0',
};
let log = '', server, vite, browser;
function startServer() {
  server = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/chat-reconnect-server.mts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  for (const s of [server.stdout, server.stderr]) s.on('data', b => { log += b; });
}
async function routineEvent(botId) {
  const request = id('control');
  const reply = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { server.off('message', receive); reject(new Error('Fixture control timed out')); }, 5000);
    const receive = message => { if (message.id === request) { clearTimeout(timeout); server.off('message', receive); resolve(message.row); } };
    server.on('message', receive);
  });
  server.send({ id: request, command: 'routine-event', botId });
  return reply;
}
async function until(fn, label, ms = 40_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); }
  throw new Error(`Timed out waiting for ${label}\n${log.slice(-4000)}`);
}
const healthy = () => fetch(`http://127.0.0.1:${apiPort}/api/health`).then(r => r.ok, () => false);

try {
  startServer();
  await until(healthy, 'API');
  vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'], { cwd: path.join(root, 'web'), env: { ...process.env, SWARM_API: env.SWARM_API }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [vite.stdout, vite.stderr]) s.on('data', b => { log += b; });
  await until(() => fetch(origin).then(r => r.ok, () => false), 'Vite');
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });

  for (const scenario of [
    { name: 'web', width: 1280 },
    { name: 'Mac shell', width: 1280, native: 'macOS' },
    { name: 'iOS shell', width: 390, native: 'iOS' },
  ]) {
    const context = await browser.newContext({ viewport: { width: scenario.width, height: scenario.width < 761 ? 844 : 900 },
      ...(scenario.native ? { userAgent: `Mozilla/5.0 AppleWebKit/605.1.15 SwarmNative/1.0 (${scenario.native})` } : {}) });
    assert.equal((await context.request.post(`${origin}/api/auth/dev`, { data: { email: `reconnect-${scenario.name.replace(/\W/g, '')}@example.test`, name: 'Fixture account' } })).status(), 200);
    const { bots } = await (await context.request.get(`${origin}/api/bots`)).json();
    const bot = bots.find(b => b.isPrimary);
    await context.request.patch(`${origin}/api/bots/${bot.id}`, { data: { name: 'Quinn' } });
    const page = await context.newPage(); page.setDefaultTimeout(30_000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    page.on('console', message => { if (message.text().startsWith('forbidden copy')) console.log(message.text()); });
    await page.addInitScript(botId => { localStorage.setItem('swarm.selectedBot', botId); localStorage.setItem('swarm.detailsOpen', '0'); }, bot.id);
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    let documents = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) documents++; });
    await page.goto(`${origin}/#bot/${encodeURIComponent(bot.id)}`);
    await page.locator('.composer__input').first().waitFor();
    const loadsBefore = documents;
    const initialEvent = await routineEvent(bot.id);
    await until(async () => await page.locator(`.system-event[data-row-seq="${initialEvent.seq}"]`).count() === 1, 'one routine event after duplicate live deliveries');
    assert.equal(await page.locator('.system-event', { hasText: 'Running routine: Fixture check' }).count(), 1);
    let holdEvents = false, releaseEvents;
    const eventBarrier = new Promise(resolve => { releaseEvents = resolve; });
    await page.route('**/api/events', async route => { if (holdEvents) await eventBarrier; await route.continue(); });
    let failCatchup = false, failedCatchups = 0;
    await page.route(`**/api/bots/${bot.id}/rows*`, async route => {
      if (failCatchup) { failCatchup = false; failedCatchups++; await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Restarting fixture"}' }); }
      else await route.continue();
    });

    const reads = [];
    page.on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/')) reads.push({ path: url.pathname, at: Date.now() }); });
    const prompt = `Merge the quarterly reports, run ${scenario.name.replace(/\W/g, '')}`;
    const before = modelCalls;
    assert.equal((await context.request.post(`${origin}/api/bots/${bot.id}/messages`, { data: { text: prompt } })).status(), 200);
    await until(() => modelCalls > before, 'the run to reach the model');
    // The run is working, as the user sees it.
    await page.getByText(prompt, { exact: true }).waitFor();
    const working = page.locator('.live-step:visible, .activity-line:visible');
    await working.first().waitFor();
    // CB-C2 F2/F3: during a transient restart the page says Reconnecting... and nothing else.
    // Record any of these, however briefly, from here to the end of the scenario.
    const modelLabel = page.locator('.composer .model-pill').first();
    const label = (await modelLabel.innerText()).trim();
    assert.ok(label && !/unavailable/i.test(label), `model label before the restart: ${label}`);
    await page.evaluate(() => {
      window.__forbidden = [];
      window.__forbiddenTimer = setInterval(() => {
        const text = document.body.innerText;
        for (const phrase of ['Loading Bots', 'Showing the last update', 'Models unavailable', "Couldn't load", 'Connection lost']) {
          if (text.includes(phrase) && !window.__forbidden.includes(phrase)) {
            window.__forbidden.push(phrase);
            const node = [...document.querySelectorAll('body *')].reverse().find(element => element.textContent?.includes(phrase));
            console.log(`forbidden copy: ${phrase} in ${node?.closest('[class]')?.outerHTML.slice(0, 600)}`);
          }
        }
      }, 50);
    });

    // Hard restart in the middle of the run, as a crash or a machine replacement does. Behind the
    // dev proxy the event stream stays open and silent, the hard case: nothing tells the page.
    holdEvents = true;
    server.kill('SIGKILL'); await once(server, 'exit');
    const killedAt = Date.now();
    const reconnecting = page.locator('.connection-feedback', { hasText: 'Reconnecting...' });
    await reconnecting.waitFor({ timeout: 30_000 });
    assert.equal(await page.getByText(prompt, { exact: true }).count(), 1, 'the last messages stay on screen');
    const detectedMs = Date.now() - killedAt;
    assert.ok(detectedMs < 25_000, `the lost server is noticed within one missed ping and a check (${detectedMs} ms)`);
    if (scenario.name === 'web') await page.screenshot({ path: path.join(shots, 'during-restart.png') });
    startServer();
    await until(healthy, 'API after restart');
    const upAt = Date.now();
    // A different scheduled slot has the same text but a different durable identity. It is
    // written while disconnected and must survive a failed first snapshot after SSE reopens.
    const missedEvent = await routineEvent(bot.id);
    failCatchup = true;
    holdEvents = false; releaseEvents();

    // No reload, no click: the chat reconnects, resyncs and shows the reply of the resumed run.
    await page.getByText(FINAL, { exact: true }).waitFor({ timeout: 30_000 });
    const recoveredMs = Date.now() - upAt;
    await until(async () => await reconnecting.count() === 0, 'the Reconnecting notice to clear');
    await until(async () => await working.count() === 0, 'the working line to finish');
    assert.equal(await page.getByText('Preparing model context').count(), 0, 'no stale model context spinner');
    assert.equal(await page.getByText('Waiting for model response').count(), 0, 'no stale model wait');
    // #467: once the resumed run starts, its notice is one quiet line with no Retry (RESUMED_LINE in
    // server/src/agent/checkpoints.ts). This run has no tool calls, so it stands alone, not in a run log.
    await until(async () => await page.locator('[data-resumed-note]').count() === 1, 'the resumed line');
    assert.equal(await page.getByText(RESUMED_LINE, { exact: true }).count(), 1, 'the resumed line shows once');
    assert.equal(await page.locator('.transcript').getByRole('button', { name: /Retry/ }).count(), 0, 'no Retry for a run that resumed');
    assert.equal(await page.getByText(/Paused for an app update/).count(), 0, 'the pause notice collapsed into the resumed line');
    assert.equal(await page.getByText(FINAL, { exact: true }).count(), 1, 'the reply shows once, never duplicated by the resume');
    await until(async () => await page.locator(`.system-event[data-row-seq="${missedEvent.seq}"]`).count() === 1, 'the missed routine event after snapshot retry');
    assert.equal(failedCatchups, 1, 'the first catch-up really failed');
    for (const row of [initialEvent, missedEvent]) assert.equal(await page.locator(`.system-event[data-row-seq="${row.seq}"]`).count(), 1, 'each durable event renders once');
    assert.equal(await page.locator('.system-event', { hasText: 'Running routine: Fixture check' }).count(), 2, 'distinct slots with the same text remain visible');
    assert.equal(documents, loadsBefore, 'the page was never reloaded');
    assert.deepEqual(await page.evaluate(() => { clearInterval(window.__forbiddenTimer); return window.__forbidden; }), [], 'no roster, model or connection error copy at any point');
    assert.equal((await modelLabel.innerText()).trim(), label, 'the model label and selection are kept');
    for (const path of ['/api/bots', '/api/computer', `/api/bots/${bot.id}/rows`]) {
      assert.ok(reads.some(read => read.path === path && read.at >= upAt), `resync read ${path} after the restart`);
    }
    if (scenario.name === 'web') await page.screenshot({ path: path.join(shots, 'after-restart.png') });
    assert.deepEqual(errors.filter(message => !/ResizeObserver loop/.test(message)), []);
    await context.close();
    console.log(`PASS ${scenario.name}: restart mid run noticed in ${detectedMs} ms, final reply ${recoveredMs} ms after the server was back, missed routine event recovered after failed catch-up, replay deduped, no reload or click`);
  }
} catch (error) {
  console.error(log.slice(-3000));
  throw error;
} finally {
  await browser?.close();
  server?.kill('SIGKILL'); vite?.kill();
  model.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
