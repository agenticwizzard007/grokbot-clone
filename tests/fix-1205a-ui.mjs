// FIX-A chat runtime, end to end on a local app (run with: node --import tsx tests/fix-1205a-ui.mjs).
// The real API, agent loop, SSE hub and activity store run against a scripted local model that
// streams slowly, a fake Composio client and fixture controls (tests/fixtures/fix-1205a-server.mts).
// Covers: a no-login app connecting from its card without a sign-in window (bug 1), a failed sign-in
// start shown as a plain error with a working Retry (bug 1), the background job pill with the real
// job id and the time limit outcome in chat and Activity (bugs 2 and 3), a reply streaming in
// (bug 4), the heartbeat line naming the newest step (bug 5), the live run log tail with no layout
// shift, measured as CLS over a whole simulated run (bug 6), and MCP step labels (bug 7).
// FIXA_SCREENSHOTS=1 writes the PR screenshots to docs/design/fix-1205-a/.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { botSlug } from '../server/src/lib/user-routes.ts';

const root = process.cwd();
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fix-1205a-ui-'));
const shots = process.env.FIXA_SCREENSHOTS === '1' ? path.join(root, 'docs/design/fix-1205-a') : path.join(root, '.context/fix-1205-a');
const widths = (process.env.FIXA_WIDTHS ?? '390,768,1280').split(',').map(Number);
const themes = (process.env.FIXA_THEMES ?? 'light,dark').split(',');
await fs.mkdir(shots, { recursive: true });
async function port() { const s = http.createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const n = s.address().port; await new Promise(r => s.close(r)); return n; }
const apiPort = await port(), uiPort = await port(), modelPort = await port(), controlPort = await port();
const origin = `http://127.0.0.1:${uiPort}`;
const controlUrl = `http://127.0.0.1:${controlPort}`;
const env = {
  PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(tmp, 'db'), FILES_DIR: path.join(tmp, 'files'), CLI_PROFILES_DIR: path.join(tmp, 'profiles'), SESSION_SECRET: 'fix-1205a-local',
  COMPUTER_PROVIDER: 'local', PORT: String(apiPort), APP_URL: origin, SERVER_URL: origin, SWARM_API: `http://127.0.0.1:${apiPort}`,
  DIRECT_API_KEY: 'fixture', DIRECT_BASE_URL: `http://127.0.0.1:${modelPort}/v1`, LLM_PROVIDER: 'direct', OPENROUTER_API_KEY: '',
  COMPOSIO_API_KEY: 'fixture', INKBOX_TUNNEL: '0', WHATSAPP_DISABLED: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0',
  FIXTURE_MODEL_PORT: String(modelPort), FIXTURE_CONTROL_PORT: String(controlPort),
  SWARM_RUN_HEARTBEAT_MS: '15000', SWARM_RUN_STALL_MS: '120000',
  FIXTURE_MODEL_DELAY_MS: process.env.FIXTURE_MODEL_DELAY_MS ?? '900', FIXTURE_DELTA_DELAY_MS: process.env.FIXTURE_DELTA_DELAY_MS ?? '220',
};
const children = []; let log = ''; let browser, lastPage;
function start(args, cwd = root) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  for (const s of [child.stdout, child.stderr]) s.on('data', b => { log += b; });
  return child;
}
async function until(fn, label = 'condition', tries = 600) {
  for (let i = 0; i < tries; i++) { if (await fn()) return; await new Promise(r => setTimeout(r, 100)); }
  throw new Error(`Timed out waiting for ${label}`);
}
const control = async (route, data) => {
  const r = await fetch(`${controlUrl}${route}`, data ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) } : undefined);
  assert.equal(r.status, 200, `${route}: ${await r.clone().text()}`);
  return r.json();
};
const HEX_ID = /\b[0-9a-f]{12}\b|mcp_[0-9a-f]{6,}/;
const DASHES = /[\u2013\u2014]/;
const results = [];

try {
  start(['--import', 'tsx', 'tests/fixtures/fix-1205a-server.mts']);
  await until(() => fetch(`http://127.0.0.1:${apiPort}/api/health`).then(r => r.ok, () => false), 'API');
  await until(() => fetch(`${controlUrl}/authorize-calls`).then(r => r.ok, () => false), 'fixture controls');
  start(['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'], path.join(root, 'web'));
  await until(() => fetch(origin).then(r => r.ok, () => false), 'Vite');
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });

  async function account(width, theme, name) {
    const context = await browser.newContext({ viewport: { width, height: width < 761 ? 844 : 900 }, colorScheme: theme });
    assert.equal((await context.request.post(`${origin}/api/auth/dev`, { data: { email: `${name}-${width}-${theme}@example.test`, name: 'Fixture account' } })).status(), 200);
    const { bots } = await (await context.request.get(`${origin}/api/bots`)).json();
    const bot = bots.find(b => b.isPrimary);
    await context.request.patch(`${origin}/api/bots/${bot.id}`, { data: { name: 'Ops Bot' } });
    bot.name = 'Ops Bot';
    return { context, bot };
  }
  async function open(context, bot, theme) {
    const page = await context.newPage(); page.setDefaultTimeout(30000); lastPage = page;
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(({ id, theme }) => { localStorage.setItem('swarm.selectedBot', id); localStorage.setItem('swarm.detailsOpen', '0'); localStorage.setItem('swarm.theme', theme); }, { id: bot.id, theme });
    await page.route('**/*', route => { const url = route.request().url(); return url === 'about:blank' || new URL(url).origin === origin ? route.continue() : route.abort(); });
    await page.goto(`${origin}/#bot/${encodeURIComponent(botSlug(bot))}`);
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await page.locator('.transcript').waitFor();
    return { page, errors };
  }
    const rows = async (context, bot) => (await (await context.request.get(`${origin}/api/bots/${bot.id}/rows`)).json()).rows ?? [];
  const replies = async (context, bot) => (await rows(context, bot)).filter(r => r.body.type === 'message' && r.body.role === 'assistant' && !r.body.streaming && r.body.text.trim()).length;
  const settled = page => page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))));
  const fits = async (page, label) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${label}: no horizontal overflow`);
  const shot = async (page, name) => { await settled(page); await page.screenshot({ path: path.join(shots, `${name}.png`) }); };
  const screenshots = (width, theme) => width !== 768 && (theme === 'light' || process.env.FIXA_DARK_SHOTS !== '0');

  for (const width of widths) for (const theme of themes) {
    const label = `${width} ${theme}`;
    const keep = screenshots(width, theme);
    const { context, bot } = await account(width, theme, 'fixa');
    await control('/seed-history', { botId: bot.id });
    const { page, errors } = await open(context, bot, theme);
    await page.locator('.bubble', { hasText: 'delivery dates for the next quarter' }).waitFor();
    // Let the loaded history finish formatting (fonts, markdown) before the run is measured.
    await page.evaluate(() => document.fonts.ready);
    await settled(page);
    await page.waitForTimeout(1200);

    // ---------- bug 6 (and 4, 5): a simulated run with seven steps and a streamed reply ----------
    // CLS over the whole run, from the first step to the saved reply, without any user input.
    await page.evaluate(() => {
      window.__debugMutations = true;
      window.__cls = 0; window.__shifts = [];
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          if (entry.hadRecentInput) continue;
          window.__cls += entry.value;
          if (entry.value < 0.0001) continue;
          window.__shifts.push({ value: entry.value, at: Math.round(entry.startTime), text: window.__debugMutations ? [...document.querySelectorAll('.bubble.is-agent')].at(-1)?.textContent.length : undefined, nodes: (entry.sources ?? []).map(s => `${typeof s.node?.className === 'string' ? s.node.className : s.node?.nodeName ?? '?'} ${Math.round(s.previousRect.y)}+${Math.round(s.previousRect.height)}>${Math.round(s.currentRect.y)}+${Math.round(s.currentRect.height)}`) });
        }
      }).observe({ type: 'layout-shift', buffered: false });
      if (window.__debugMutations) { let last = ''; const frame = () => { const wrap = [...document.querySelectorAll('.bubble-wrap.is-left')].at(-1); const key = wrap ? `${Math.round(wrap.getBoundingClientRect().height)} ${wrap.textContent.length} ${wrap.style.contentVisibility || '-'} ${wrap.querySelector('.bubble')?.className} copy:${wrap.querySelector('.bubble__copy')?.className}:${Math.round(wrap.querySelector('.bubble__copy')?.getBoundingClientRect().height ?? -1)}:${wrap.querySelector('.bubble__copy') ? getComputedStyle(wrap.querySelector('.bubble__copy')).position : ''}` : ''; if (key !== last) { last = key; window.__shifts.push({ at: Math.round(performance.now()), frame: key }); } requestAnimationFrame(frame); }; requestAnimationFrame(frame); }
      if (window.__debugMutations) new MutationObserver(list => { for (const m of list) for (const [kind, nodes] of [['+', m.addedNodes], ['-', m.removedNodes]]) for (const node of nodes) if (node.nodeType === 1 && (node.matches('.steps, .group, .first-response, .steps__chev, .bubble, .ho-finished-message') || node.querySelector?.('.steps'))) window.__shifts.push({ at: Math.round(performance.now()), mutation: `${kind}${node.className} ${Math.round(node.getBoundingClientRect().y)}+${Math.round(node.getBoundingClientRect().height)}` }); }).observe(document.body, { childList: true, subtree: true });
    });
    // Sent from the composer like a person would: the sent message itself is the user's input.
    const composer = page.getByRole('textbox', { name: /message/i }).first();
    await composer.fill('run log demo: check my routines, helpers and triggers');
    await composer.press('Enter');
    const toggle = page.locator('.steps__toggle').last();
    await toggle.waitFor();
    const counts = [];
    let tailShot = false, heartbeatChecked = false, streamShot = false;
    const live = page.locator('.steps__live').last();
    const beats = [];
    await until(async () => {
      // One synchronous read of the run log, its live tail and the heartbeat line.
      const view = await page.evaluate(() => {
        const steps = [...document.querySelectorAll('.steps')].at(-1);
        const tail = steps?.querySelector('.steps__live');
        return {
          n: Number(/(\d+) steps?/.exec(steps?.querySelector('.steps__toggle')?.textContent ?? '')?.[1] ?? 0),
          tail: !!tail, slots: tail?.querySelectorAll('.steps__live-slot').length ?? 0,
          labels: [...(tail?.querySelectorAll('.step--live .step__label') ?? [])].map(el => el.textContent.trim()),
          beat: [...document.querySelectorAll('.heartbeat-line')].at(-1)?.textContent ?? '',
        };
      });
      const { n } = view;
      if (n && counts.at(-1) !== n) counts.push(n);
      if (view.tail) {
        assert.ok(view.labels.length <= 3, `${label}: the live tail shows at most 3 steps (${view.labels.length})`);
        assert.equal(view.slots, 3, `${label}: three slots are reserved from the first step`);
        assert.equal(view.labels.length, Math.min(n, 3), `${label}: the tail shows the newest ${Math.min(n, 3)} of ${n} steps`);
        // Bug 5: the heartbeat line names the newest step the run log shows.
        if (view.beat.includes('Last step:')) {
          beats.push({ beat: view.beat, newest: view.labels.at(-1) });
          if (view.labels.length && view.beat.toLowerCase().includes(view.labels.at(-1).toLowerCase())) heartbeatChecked = true;
        }
        if (keep && !tailShot && n >= 4) {
          tailShot = true;
          await page.screenshot({ path: path.join(shots, `run-log-live-${width}-${theme}.png`) });
        }
      }
      // Bug 4: the reply grows in place before its saved row exists.
      const streaming = page.locator('.bubble.is-streaming').last();
      if (await streaming.count()) {
        const text = (await streaming.innerText().catch(() => '')).trim();
        if (text.length > 40 && text.length < 150 && !streamShot) {
          streamShot = true;
          assert.equal(await replies(context, bot), 5, `${label}: the streamed text shows before the reply is saved`);
          if (keep) await page.screenshot({ path: path.join(shots, `streaming-reply-${width}-${theme}.png`) });
        }
      }
      return (await replies(context, bot)) >= 6;
    }, `${label}: run finished`, 900);
    await page.locator('.bubble.is-streaming').waitFor({ state: 'detached' });
    await page.waitForTimeout(600);
    const { cls, shifts } = await page.evaluate(() => ({ cls: window.__cls, shifts: window.__shifts }));
    assert.ok(streamShot, `${label}: the reply streamed in`);
    assert.ok(heartbeatChecked, `${label}: the heartbeat line names the newest step ${JSON.stringify(beats.slice(-4))}`);
    assert.deepEqual(counts, [...new Set(counts)].sort((a, b) => a - b), `${label}: the step count only grows`);
    assert.ok(counts.at(-1) === 7, `${label}: seven steps counted (${counts.join(',')})`);
    assert.ok(cls < 0.05, `${label}: CLS ${cls.toFixed(4)} during the run must stay under 0.05 ${JSON.stringify(shifts)}`);
    if (process.env.FIXA_DEBUG) console.log(JSON.stringify(shifts));
    results.push(`${label}: CLS ${cls.toFixed(4)} over a 7 step run with a streamed reply; counts ${counts.join(',')}`);
    // Expanding shows every step.
    await toggle.click();
    assert.equal(await page.locator('.steps').last().locator('.steps__list .step').count(), 7, `${label}: expanding shows all steps`);
    await toggle.click();
    await fits(page, label);

    if (width === 768) { assert.deepEqual(errors, []); await context.close(); continue; }

    // ---------- bug 1: a no-login app connects from its card; a failed sign-in start can be retried ----------
    const before = (await control('/authorize-calls')).calls.length;
    await control('/connect-cards', { botId: bot.id });
    const hn = page.locator('.card', { hasText: 'Hacker News' }).last();
    const trello = page.locator('.card', { hasText: 'Trello' }).last();
    await hn.getByRole('button', { name: 'Connect', exact: true }).waitFor();
    const popups = [];
    context.on('page', p => popups.push(p));
    await hn.getByRole('button', { name: 'Connect', exact: true }).click();
    await hn.getByText('Hacker News connected').waitFor();
    assert.equal(popups.length, 0, `${label}: no sign-in window for a no-login app`);
    await hn.getByText('No login needed').waitFor();
    assert.doesNotMatch(await hn.innerText(), /unavailable/i, `${label}: no empty account details for a no-login app`);
    assert.equal((await control('/authorize-calls')).calls.length, before, `${label}: no-login apps never start an authorization`);
    await hn.scrollIntoViewIfNeeded();
    if (keep) await shot(page, `connect-noauth-connected-${width}-${theme}`);
    const connectRequests = [];
    page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/api/apps/trello/connect')) connectRequests.push(request.url()); });
    const statuses = [];
    page.on('response', response => { if (response.url().includes('/api/apps/trello/connect')) statuses.push(response.status()); });
    await trello.getByRole('button', { name: 'Connect', exact: true }).click();
    const alert = trello.getByRole('alert');
    await alert.waitFor();
    assert.equal(await alert.innerText(), 'Could not start connecting Trello. Try again.', `${label}: plain error`);
    assert.doesNotMatch(await alert.innerText(), /pr_fixture|ak_fixture|Auth_Config|500/, `${label}: no provider details`);
    const retry = trello.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor();
    for (const p of popups.splice(0)) await p.close().catch(() => {});
    await trello.scrollIntoViewIfNeeded();
    if (keep) await shot(page, `connect-error-retry-${width}-${theme}`);
    await retry.click();
    await until(() => connectRequests.length === 2 && statuses.length === 2, `${label}: Retry sends a new connect request`);
    assert.deepEqual(statuses, [422, 422], `${label}: a provider 4xx is a clear 4xx, never a 500`);
    await alert.waitFor();
    for (const p of popups.splice(0)) await p.close().catch(() => {});
    await until(async () => (await replies(context, bot)) >= 7, `${label}: the turn continues after the no-login connect`);

    // ---------- bugs 2 and 3: the real job id in the pill; a time limit is not a failure ----------
    const job = await control('/job-timeout', { botId: bot.id });
    assert.match(job.id, /^bgjob_[A-Za-z0-9]{12}$/);
    assert.equal(job.status, 'timed_out');
    const started = page.locator('.system-event', { hasText: 'Background job started' }).last();
    await started.waitFor();
    assert.equal((await started.innerText()).trim(), `Background job started: Serve bar chart locally (${job.id})`, `${label}: the pill shows the real job id`);
    const stopped = page.locator('.system-event', { hasText: 'time limit' }).last();
    await stopped.waitFor();
    assert.equal((await stopped.innerText()).trim(), 'Background job stopped at its time limit: Serve bar chart locally (3 min)');
    assert.equal(await page.locator('.system-event', { hasText: /Background job failed/ }).count(), 0, `${label}: not shown as a failure`);
    await stopped.scrollIntoViewIfNeeded();
    if (keep) await shot(page, `job-timeout-pill-${width}-${theme}`);

    // ---------- bug 7: MCP steps read "DeepWiki: ask_wiki_question" ----------
    await control('/mcp-steps', { botId: bot.id });
    await page.locator('.bubble', { hasText: 'Replies stream through the server event channel' }).waitFor();
    const mcpLog = page.locator('.steps').last();
    await mcpLog.locator('.steps__toggle').click();
    await mcpLog.locator('.step__label', { hasText: 'DeepWiki: ask_wiki_question' }).waitFor();
    await mcpLog.locator('.step__label', { hasText: 'DeepWiki: read_wiki_structure' }).waitFor();
    const transcript = await page.locator('.transcript').innerText();
    assert.doesNotMatch(transcript, /Using a custom MCP tool/, `${label}: no generic MCP label`);
    assert.doesNotMatch(transcript, HEX_ID, `${label}: no hex ids in the transcript`);
    assert.doesNotMatch(transcript, DASHES, `${label}: no dashes in UI copy`);
    await mcpLog.scrollIntoViewIfNeeded();
    if (keep) await shot(page, `mcp-step-label-${width}-${theme}`);
    await fits(page, label);

    // ---------- Activity: the job row says "Stopped at time limit"; MCP rows name the server ----------
    await page.goto(`${origin}/#bot/${encodeURIComponent(botSlug(bot))}/details/activity`);
    const jobRow = page.locator('.pb-feed-row', { hasText: 'Serve bar chart locally' }).first();
    await jobRow.waitFor();
    assert.match(await jobRow.innerText(), /Stopped at time limit · 3 min limit/);
    assert.doesNotMatch(await jobRow.innerText(), /Failed|exit code/);
    assert.equal(await jobRow.locator('.pb-status-icon--neutral').count(), 1, `${label}: neutral icon`);
    await page.locator('text=ask_wiki_question >> visible=true').first().waitFor();
    const activityText = await page.locator('body').innerText();
    assert.match(activityText, /DeepWiki\s+ask_wiki_question/, `${label}: Activity names the MCP server and tool`);
    assert.doesNotMatch(activityText, /Using a custom MCP tool/);
    assert.doesNotMatch(activityText, HEX_ID, `${label}: no hex ids in Activity`);
    await jobRow.scrollIntoViewIfNeeded();
    if (keep) await shot(page, `job-timeout-activity-${width}-${theme}`);
    await fits(page, `${label} activity`);

    assert.deepEqual(errors, [], `${label}: no page errors`);
    results.push(`${label}: connect cards, job pill and Activity row, MCP labels pass`);
    await context.close();
  }
  console.log(results.join('\n'));
  console.log('fix-1205a-ui: ok');
} catch (error) {
  if (lastPage) await lastPage.screenshot({ path: path.join(tmp, 'failure.png') }).catch(() => {});
  console.error(error);
  console.error(`failure screenshot: ${path.join(tmp, 'failure.png')}`);
  console.error(log.split('\n').filter(line => !/^\s*$/.test(line)).slice(-60).join('\n'));
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  for (const child of children) child.kill('SIGTERM');
}
