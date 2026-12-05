// FIX-D local fixture: the production web build served by vite preview, the real server on a temporary
// database seeded by tests/fixtures/fix-d.seed.mts, and a signed-in browser context. Local only: every
// non-local request is aborted. No live account, provider or network.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { build } from '../web/node_modules/vite/dist/node/index.js';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

export const root = path.resolve(new URL('..', import.meta.url).pathname);
export const shots = path.join(root, 'docs/design/fix-1205-d');

export async function fixDServer(evidence, { seed = 'tests/fixtures/fix-d.seed.mts' } = {}) {
  await mkdir(evidence, { recursive: true });
  await mkdir(shots, { recursive: true });
  const dist = path.relative(root, path.join(evidence, 'dist'));
  await build({ root: path.join(root, 'web'), logLevel: 'warn', build: { outDir: path.join(root, dist), emptyOutDir: true } });
  const server = await layoutServer({ root, seed, dist });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  return { server, browser, close: async () => { await browser.close(); await server.close(); } };
}

/** A plan usage summary with Claude and Codex readings, as the server sends once both have reported. */
export function planSummary(base, overrides = {}) {
  const now = Date.now();
  const window = (label, percentUsed, hours) => ({ label, percentUsed, resetsAt: now + hours * 3_600_000 });
  return { ...base, computedAt: now, connections: [
    { id: 'claude-cli', provider: 'claude-cli', name: 'Claude plan', billing: 'plan', state: 'available', checkedAt: now, windows: [window('5-hour session', 42, 2), window('Weekly limit', 82.5, 90)], ...overrides.claude },
    { id: 'codex-cli', provider: 'codex-cli', name: 'Codex plan', billing: 'plan', state: 'available', checkedAt: now, windows: [window('5-hour window', 62, 4), window('Weekly window', 31, 120)], ...overrides.codex },
  ] };
}

/**
 * A signed-in page. The layout-shift observer is installed before any app code runs, so the
 * measurement covers the whole first load (the same observer the live QA used).
 */
export async function fixDPage(env, { width, height = width <= 760 ? 844 : 900, theme = 'light', botId, usage = true, usageDelay = 400, summary } = {}) {
  const context = await env.browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: 'reduce' });
  await context.addCookies([{ name: 'swarm_session', value: 'fixd-token', url: env.server.base }]);
  await context.addInitScript(({ theme, botId }) => {
    if (location.origin === 'null') return;
    localStorage.setItem('swarm.theme', theme);
    localStorage.setItem('swarm.detailsOpen', '0');
    if (botId) localStorage.setItem('swarm.selectedBot', botId);
    window.__cls = { value: 0, entries: [] };
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue;
        window.__cls.value += entry.value;
        window.__cls.entries.push({ value: entry.value, at: Math.round(entry.startTime), sources: entry.sources.map(source => {
          const node = source.node?.nodeType === 1 ? source.node : source.node?.parentElement;
          return `${node?.tagName?.toLowerCase() ?? '?'}.${String(node?.className?.baseVal ?? node?.className ?? '').split(' ')[0]}`;
        }) });
      }
    }).observe({ type: 'layout-shift', buffered: true });
  }, { theme, botId });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === env.server.base ? route.continue() : route.abort());
  if (usage) await page.route('**/api/usage/summary', async route => {
    const response = await route.fetch();
    const base = await response.json();
    await new Promise(resolve => setTimeout(resolve, usageDelay));
    await route.fulfill({ json: summary ? summary(base) : planSummary(base) });
  });
  return { context, page, errors };
}

export const cls = page => page.evaluate(() => window.__cls);
