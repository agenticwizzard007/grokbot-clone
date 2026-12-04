// Sidebar Usage card, reference layout (usage v2): the two connected plans from the live report.
// Claude Code has a real reading; Codex shares no plan limits. Writes docs/design/usage-v2 screenshots.
// Run: node tests/usage-v2-sidebar-ui.mjs   (controlled summary responses; no provider login)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const out = 'docs/design/usage-v2';
fs.mkdirSync(out, { recursive: true });

function summary() {
  const now = Date.now();
  const plan = { name: 'API credits', billing: 'api', provider: null, periodStart: now - 86_400_000, periodEnd: now + 86_400_000, usedCents: 0,
    limitCents: null, percentUsed: null, unit: 'usd', resetsAt: null, estimatedCents: 0, unpricedRequests: 0 };
  const amounts = { usedCents: 0, requests: 0, estimatedCents: 0, unpricedRequests: 0, label: '' };
  return {
    plan, ownKeys: amounts, uncategorized: amounts, computedAt: now,
    week: { start: now - 7 * 86_400_000, end: now, planUsedCents: 0, ownKeysUsedCents: 0, uncategorizedCents: 0, days: [] },
    connections: [
      { id: 'claude-cli', provider: 'claude-cli', name: 'Claude Max plan', billing: 'plan', state: 'available', checkedAt: now - 20_000,
        currentUntil: now + 15 * 60_000, windows: [
          { label: 'Session limit', kind: 'session', percentUsed: 23, resetsAt: now + (3 * 60 + 10) * 60_000 - 30_000 },
          { label: 'Weekly limit', kind: 'weekly', percentUsed: 41, resetsAt: now + 6 * 86_400_000 },
        ] },
      { id: 'codex-cli', provider: 'codex-cli', name: 'Codex ChatGPT plan', billing: 'plan', state: 'unavailable', checkedAt: null, windows: [], reason: 'not-shared' },
    ],
  };
}

const server = await layoutServer({ customization: true });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [];
try {
  for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
    const mobile = width <= 760;
    const context = await browser.newContext({ viewport: { width, height: mobile ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce', serviceWorkers: 'block' });
    try {
      await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
      await context.addInitScript(theme => { localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.sidebarCollapsed', '0'); }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.route('**/*', route => new URL(route.request().url()).origin === server.base ? route.fallback() : route.abort());
      await page.route('**/api/usage/connections/refresh', route => route.fulfill({ status: 202, json: { ok: true } }));
      await page.route('**/api/usage/summary', route => route.fulfill({ json: summary() }));
      await page.goto(`${server.base}/#bots`);
      await page.locator('.shell-header').waitFor();
      await page.waitForFunction(async () => (await import('/src/customization/store.ts')).useCustomization.getState().status === 'ready');
      await page.evaluate(async mode => {
        const { patchUiConfig, dismissUndo } = await import('/src/customization/store.ts');
        if (!(await patchUiConfig([{ op: 'replace', path: '/theme/mode', value: mode }])).ok) throw new Error('theme');
        dismissUndo();
      }, theme);
      if (mobile) await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
      const card = page.locator('.sidebar-usage:visible');
      const claude = card.locator('[data-connection="claude-cli"]'), codex = card.locator('[data-connection="codex-cli"]');
      await claude.getByText('59% left', { exact: true }).waitFor();
      await claude.getByText('Claude Code', { exact: true }).waitFor();
      await claude.locator('.usage-connection__label').getByText('Usage', { exact: true }).waitFor();
      // The tightest window (Weekly, 41% used) is shown, with its relative reset.
      assert.equal(await claude.locator('.usage-connection__sub').innerText(), 'Weekly limit resets in 6 days');
      assert.equal(await claude.getByRole('progressbar').getAttribute('value'), '59');
      await codex.getByText('Codex · ChatGPT', { exact: true }).waitFor();
      await codex.getByText('Codex hasn’t shared its plan limits with Swarm.', { exact: true }).waitFor();
      assert.equal(await codex.getByRole('progressbar').count(), 0, 'no bar without a reading');
      assert.doesNotMatch(await card.innerText(), /\bUnavailable\b|\b0%/);
      const box = await card.boundingBox();
      await page.screenshot({ path: `${out}/sidebar-${width}-${theme}.png`, clip: mobile ? undefined : { x: 0, y: Math.max(0, box.y - 140), width: 280, height: Math.min(900 - Math.max(0, box.y - 140), box.height + 240) } });
      if (!mobile) {
        // Usage settings: every window with the same "NN% left" and reset phrase, blue remaining bars.
        await card.click();
        await page.waitForURL('**/#settings/usage');
        const details = page.locator('.usage-page .usage-connections');
        const claudeDetails = details.locator('[data-connection="claude-cli"]');
        await claudeDetails.getByText('77% left', { exact: true }).waitFor();
        await claudeDetails.getByText('Session limit resets in 3h 10m', { exact: true }).waitFor();
        await claudeDetails.getByText('Weekly limit resets in 6 days', { exact: true }).waitFor();
        await details.locator('[data-connection="codex-cli"]').getByText('Codex hasn’t shared its plan limits with Swarm.', { exact: true }).waitFor();
        await details.scrollIntoViewIfNeeded();
        await details.screenshot({ path: `${out}/settings-usage-${width}-${theme}.png` });
      }
      console.log(`PASS usage v2 sidebar ${width} ${theme}`);
    } catch (error) {
      failures.push(new Error(`${width} ${theme}`, { cause: error }));
    } finally { await context.close(); }
  }
} finally { await browser.close(); await server.close(); }
if (failures.length) throw new AggregateError(failures, 'usage v2 sidebar');
