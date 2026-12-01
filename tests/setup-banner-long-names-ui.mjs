// QA N07: real local auth and SQLite, Vite UI, mocked model/toolkit backends.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'setup-banner-long-names-'));
const evidence = path.join(root, '.context/setup-banner-long-names');
await fs.mkdir(evidence, { recursive: true });
async function freePort() {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}
const apiPort = await freePort(), uiPort = await freePort(), modelPort = await freePort();
const base = `http://127.0.0.1:${uiPort}`, apiBase = `http://127.0.0.1:${apiPort}`;
const modelBase = `http://127.0.0.1:${modelPort}`;
// Do not inherit provider credentials or database settings from the caller.
const env = {
  PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'),
  CLI_PROFILES_DIR: path.join(temp, 'profiles'), SESSION_SECRET: 'setup-banner-long-names-fixture',
  PORT: String(apiPort), APP_URL: base, SERVER_URL: base, COMPUTER_PROVIDER: 'local',
  SWARM_NO_SCHEDULER: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0', WHATSAPP_DISABLED: '1', INKBOX_TUNNEL: '0',
  LLM_PROVIDER: 'direct', DIRECT_API_KEY: 'fixture-only', DIRECT_BASE_URL: `${modelBase}/v1`,
  OPENROUTER_BASE_URL: `${modelBase}/v1`, COMPOSIO_API_KEY: 'fixture-only',
};
const preload = path.join(temp, 'mock-backends.mjs');
await fs.writeFile(preload, `
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init);
  if (url.hostname === 'backend.composio.dev') return Response.json({ items: [], next_cursor: null });
  if (url.hostname === 'openrouter.ai' && url.pathname.endsWith('/models')) return Response.json({ data: [] });
  throw new Error('Unexpected external request: ' + url.origin + url.pathname);
};
`);
const children = [], logs = [];
let browser;
function start(args, cwd = root, extra = {}) {
  const child = spawn(process.execPath, args, { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => logs.push(String(data)));
  return child;
}
async function ready(url, child) {
  for (let attempt = 0; attempt < 300; attempt++) {
    assert.equal(child.exitCode, null, logs.join(''));
    if (await fetch(url).then(response => response.ok, () => false)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Local server did not start: ${logs.join('')}`);
}

async function setupGeometry(surface, controlSelector) {
  return surface.evaluate((element, selector) => {
    const rect = node => {
      const { left, right, top, bottom } = node.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    const heading = element.querySelector('h2, h3');
    const transcript = element.closest('.transcript');
    const range = document.createRange();
    range.selectNodeContents(heading);
    return {
      surface: rect(element), heading: rect(heading), transcript: transcript && rect(transcript),
      lines: [...range.getClientRects()].map(({ left, right, top, bottom }) => ({ left, right, top, bottom })),
      controls: [...element.querySelectorAll(selector)].map(control => {
        const { left, right, top, bottom } = rect(control);
        return { left, right, top, bottom, label: control.getAttribute('aria-label') || control.textContent,
          hit: control.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) };
      }),
      overflow: element.scrollWidth > element.clientWidth,
      pageOverflow: document.documentElement.scrollWidth > innerWidth,
    };
  }, controlSelector);
}

function assertSetupLayout(geometry, viewport, surface) {
  const contains = (outer, inner) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5
    && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
  const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
  const bounds = { left: 0, top: 0, right: viewport.width, bottom: viewport.height };
  if (surface === 'dialog') assert.ok(contains(bounds, geometry.surface), 'Dialog fits inside the viewport');
  else {
    const card = geometry.surface;
    const transcript = geometry.transcript;
    assert.ok(card.left >= Math.max(0, transcript.left) - 0.5 && card.right <= Math.min(viewport.width, transcript.right) + 0.5,
      'Card fits horizontally inside the transcript and viewport');
  }
  assert.equal(geometry.overflow, false, `${surface} has no horizontal overflow`);
  assert.equal(geometry.pageOverflow, false, 'Page has no horizontal overflow');
  for (const line of geometry.lines) {
    assert.ok(contains(geometry.heading, line), `Every name line stays inside the ${surface} heading`);
    for (const control of geometry.controls) assert.equal(overlaps(line, control), false, `Name does not paint over ${control.label}`);
  }
  for (const [index, control] of geometry.controls.entries()) {
    assert.ok(contains(geometry.surface, control), `${control.label} stays inside the ${surface}`);
    assert.ok(control.hit, `${control.label} receives pointer input`);
    for (const other of geometry.controls.slice(index + 1)) assert.equal(overlaps(control, other), false, `${control.label} and ${other.label} do not overlap`);
  }
}

try {
  await ready(`${modelBase}/v1/models`, start(['tests/mock-provider.mjs', String(modelPort)]));
  await ready(`${apiBase}/api/health`, start(['--import', preload, '--import', 'tsx', 'server/src/index.ts']));
  await ready(base, start(['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'], path.join(root, 'web'), { SWARM_API: apiBase }));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const failures = [];
  const viewports = [1280, 1024, 768, 390].map(width => ({ width, height: 900 }));
  viewports.push({ width: 390, height: 460 });
  for (const viewport of viewports) for (const name of ['W'.repeat(60), 'Notes Bot']) {
    const label = `${viewport.width}x${viewport.height}-${name.length === 60 ? 'long' : 'ordinary'}`;
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block' });
    const api = async (pathname, method = 'GET', data) => {
      const response = await context.request.fetch(`${base}/api${pathname}`, { method, data });
      assert.ok(response.ok(), `${method} ${pathname}: ${response.status()}`);
      return response.json();
    };
    await api('/auth/dev', 'POST', { email: `banner-${label}@example.test`, name: 'QA account' });
    const { bot } = await api('/bots', 'POST', { name });
    assert.equal(bot.onboarding.status, 'interviewing', 'Fixture is legitimately still in setup');
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === base) return route.continue();
      errors.push('External browser request attempted');
      return route.abort();
    });
    await page.addInitScript(botId => {
      localStorage.setItem('swarm.selectedBot', botId);
      localStorage.setItem('swarm.theme', 'light');
    }, bot.id);
    try {
      await page.goto(`${base}/#bot/${encodeURIComponent(bot.id)}`);
      const card = page.getByRole('article', { name: `${name} setup`, exact: true });
      const cardTitle = card.getByRole('heading', { name, exact: true });
      const continueSetup = card.getByRole('button', { name: `Continue setup: ${name}`, exact: true });
      await cardTitle.waitFor();
      await page.evaluate(() => document.fonts.ready);
      await cardTitle.scrollIntoViewIfNeeded();
      const titleVisible = await cardTitle.evaluate(heading => {
        const { left, right, top, bottom } = heading.getBoundingClientRect();
        return heading.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
      });
      await continueSetup.scrollIntoViewIfNeeded();
      const cardLayout = await setupGeometry(card, 'button');
      await page.screenshot({ path: path.join(evidence, `${label}-card.png`) });
      await continueSetup.click();

      const dialog = page.getByRole('dialog', { name: `Set up ${name}`, exact: true });
      await dialog.getByRole('heading', { name, exact: true }).waitFor();
      const dialogLayout = await setupGeometry(dialog, '.setup-review__close, [role="tab"], .setup-review__footer button');
      await fs.writeFile(path.join(evidence, `${label}.json`), JSON.stringify({ card: cardLayout, dialog: dialogLayout }, null, 2) + '\n');
      const disclosure = dialog.getByText('Start with a basic setup instead', { exact: true });
      const skip = dialog.getByRole('button', { name: 'Skip setup', exact: true });
      assert.equal(await skip.isVisible(), false, 'Skip setup is inside the collapsed disclosure');
      await disclosure.click();
      await skip.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(evidence, `${label}-dialog.png`) });
      assert.equal((await api(`/bots/${bot.id}/setup`)).onboarding.status, 'interviewing', 'Opening setup and the basic setup disclosure preserves pending setup');
      await skip.click();
      await dialog.waitFor({ state: 'detached' });
      await card.waitFor({ state: 'detached' });
      assert.equal((await api(`/bots/${bot.id}/setup`)).onboarding.status, 'active', 'Skip activates only the local fixture');
      assertSetupLayout(dialogLayout, viewport, 'dialog');
      assertSetupLayout(cardLayout, viewport, 'card');
      assert.ok(titleVisible, 'The card heading can be scrolled into view');
      assert.deepEqual(errors, [], 'No browser errors or external requests');
      console.log(`PASS N07 ${label}: contained names, usable card and dialog controls, and basic skip activation`);
    } catch (error) {
      failures.push(`${label}: ${error.message}`);
      await page.screenshot({ path: path.join(evidence, `${label}-failure.png`) });
    } finally { await context.close(); }
  }
  assert.deepEqual(failures, [], 'Shared setup contains names and keeps the controls usable');
} catch (error) {
  await fs.writeFile(path.join(evidence, 'server.log'), logs.join(''));
  throw error;
} finally {
  await browser?.close();
  for (const child of children.reverse()) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGTERM'); await exited;
    }
  }
  await fs.rm(temp, { recursive: true, force: true });
}
