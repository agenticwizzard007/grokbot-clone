// Usage rows (usage v2) in the sidebar card, Usage settings and the model picker's usage details.
// Reference layout: logo + plan name, "Usage" with "NN% left" or the honest status on the right, a full-width
// sub-line, and a blue remaining bar when a number is shown. No two text runs may share pixels and no text may
// be clipped, for short and long strings and every honest state, at 390, 768 and 1280, light and dark.
// Writes docs/design/usage-v2 screenshots. Run: node tests/usage-v2-sidebar-ui.mjs (controlled responses, no login)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
import { usageTextIssues } from './usage-text-geometry.mjs';

const out = 'docs/design/usage-v2';
fs.mkdirSync(out, { recursive: true });
const CODEX_SENTENCE = 'Codex hasn’t shared its plan limits with Swarm.';
const LONG_PLAN = 'Northwind Research Cooperative enterprise allowance for every shared workspace';
const LONG_WINDOW = 'Monthly allowance for the research and operations teams';
const LONG_MODEL_PLAN = 'an exceptionally long provider reported subscription name';

const hour = 3_600_000, day = 24 * hour;
const codex = extra => ({ id: 'codex-cli', provider: 'codex-cli', name: 'Codex ChatGPT plan', billing: 'plan', state: 'unavailable', checkedAt: null, windows: [], reason: 'not-shared', ...extra });
const CODEX_LONG_WINDOW = 'Weekly limit · GPT-5.3-Codex-Spark research preview';
// A real-looking Codex reading: primary 300 min (Session), secondary 10080 min (Weekly), classified by length.
const codexReading = (now, long = false) => codex({ state: 'available', reason: undefined, checkedAt: now - 30_000, currentUntil: now + 15 * 60_000, windows: [
  { label: 'Session limit', kind: 'session', percentUsed: 18, resetsAt: now + 80 * 60_000 - 30_000 },
  { label: 'Weekly limit', kind: 'weekly', percentUsed: 64, resetsAt: now + 4 * day },
  ...(long ? [{ label: CODEX_LONG_WINDOW, kind: 'weekly', percentUsed: 87, resetsAt: now + 6 * day + 5 * hour }] : []),
] });
const claude = extra => ({ id: 'claude-cli', provider: 'claude-cli', name: 'Claude Max plan', billing: 'plan', ...extra });
const claudeWindows = (now, session, weekly) => [
  { label: 'Session limit', kind: 'session', percentUsed: session, resetsAt: now + (3 * 60 + 10) * 60_000 - 30_000 },
  { label: 'Weekly limit', kind: 'weekly', percentUsed: weekly, resetsAt: now + 6 * day },
];
const modelUsage = (now, usage) => ({ available: true, checkedAt: now - 20_000, currentUntil: now + 15 * 60_000, ...usage });

/** Each variant: summary connections, picker catalogs, and the texts each surface must show. */
const variants = {
  short: {
    connections: now => [
      claude({ state: 'available', checkedAt: now - 20_000, currentUntil: now + 15 * 60_000, windows: claudeWindows(now, 23, 41) }),
      codexReading(now),
    ],
    pickers: now => [
      { provider: 'claude-cli', plan: 'max', usage: modelUsage(now, { windows: [{ label: 'Weekly limit', kind: 'weekly', usedPercent: 41, resetsAt: now + 6 * day }] }),
        expect: ['59% left', 'Weekly limit resets in 6 days'], bar: true },
      { provider: 'codex-cli', plan: 'plus', usage: modelUsage(now, { windows: [
        { label: 'Session limit', kind: 'session', usedPercent: 18, resetsAt: now + 80 * 60_000 - 30_000 },
        { label: 'Weekly limit', kind: 'weekly', usedPercent: 64, resetsAt: now + 4 * day },
      ] }), expect: ['82% left', 'Session limit resets in 1h 20m', '36% left', 'Weekly limit resets in 4 days'], bar: true },
    ],
    sidebar: { 'claude-cli': ['59% left', 'Weekly limit resets in 6 days'], 'codex-cli': ['36% left', 'Weekly limit resets in 4 days'] },
    settings: { 'claude-cli': ['77% left', 'Session limit resets in 3h 10m', '59% left', 'Weekly limit resets in 6 days'],
      'codex-cli': ['82% left', 'Session limit resets in 1h 20m', '36% left', 'Weekly limit resets in 4 days'] },
  },
  long: {
    connections: now => [
      { id: 'api-allowance', provider: 'swarm', name: LONG_PLAN, billing: 'api', state: 'available', usedCents: 99_960, limitCents: 100_000,
        windows: [{ label: LONG_WINDOW, percentUsed: 99.96, resetsAt: now + 23 * day }] },
      claude({ state: 'unavailable', checkedAt: null, windows: [], reason: 'read-failed' }),
      codexReading(now, true),
    ],
    pickers: now => [
      { provider: 'claude-cli', plan: LONG_MODEL_PLAN, usage: modelUsage(now, { windows: [
        { label: 'Weekly limit · An exceptionally long model display name', kind: 'weekly', usedPercent: 99.96, resetsAt: now + 6 * day },
        { label: 'Session limit', kind: 'session', usedPercent: 3, resetsAt: now + 4 * 60_000 - 30_000 },
      ] }), expect: ['0.04% left', 'Weekly limit · An exceptionally long model display name resets in 6 days', '97% left', 'Session limit resets in 4m'], bar: true },
      { provider: 'claude-cli', plan: 'max', usage: { available: false, checkedAt: 0, windows: [], reason: 'read-failed' }, expect: ['Couldn’t read Claude Code usage. Retrying soon.'], bar: false },
    ],
    sidebar: { 'api-allowance': ['0.04% left', `${LONG_WINDOW} resets in 23 days`, LONG_PLAN], 'claude-cli': ['Retrying', 'Couldn’t read Claude Code usage. Retrying soon.'],
      'codex-cli': ['13% left', `${CODEX_LONG_WINDOW} resets in 6 days`] },
    settings: { 'api-allowance': ['0.04% left', LONG_WINDOW, LONG_PLAN], 'claude-cli': ['Retrying', 'Couldn’t read Claude Code usage. Retrying soon.'],
      'codex-cli': ['13% left', CODEX_LONG_WINDOW, `Running low · ${CODEX_LONG_WINDOW} resets in 6 days`, '36% left'] },
  },
  checking: {
    connections: () => [claude({ state: 'unavailable', checkedAt: null, windows: [], reason: 'checking' }), codex({ reason: 'checking' })],
    pickers: () => [{ provider: 'codex-cli', plan: null, usage: { available: false, checkedAt: 0, windows: [], reason: 'checking' }, expect: ['Awaiting update'], bar: false }],
    sidebar: { 'claude-cli': ['Awaiting update', 'Checking usage…'], 'codex-cli': ['Awaiting update', 'Checking usage…'] },
    settings: { 'claude-cli': ['Awaiting update', 'Checking usage…'], 'codex-cli': ['Awaiting update', 'Checking usage…'] },
  },
  expired: {
    connections: now => [
      claude({ state: 'stale', reason: 'expired', checkedAt: now - 2 * hour - 60_000, currentUntil: now - 105 * 60_000, windows: claudeWindows(now, null, null) }),
      codex({ reason: 'read-failed' }),
    ],
    pickers: now => [{ provider: 'claude-cli', plan: 'max', usage: { available: true, checkedAt: now - 2 * hour, currentUntil: now - 105 * 60_000,
      windows: [{ label: 'Weekly limit', usedPercent: 41, resetsAt: now + 6 * day }] }, expect: ['Awaiting update'], bar: false },
      { provider: 'codex-cli', plan: null, usage: { available: false, checkedAt: 0, windows: [], reason: 'read-failed' }, expect: ['Couldn’t read Codex usage. Retrying soon.'], bar: false }],
    sidebar: { 'claude-cli': ['Awaiting update', 'Last checked 2h 1m ago'], 'codex-cli': ['Retrying', 'Couldn’t read Codex usage. Retrying soon.'] },
    settings: { 'claude-cli': ['Awaiting update', 'Last checked 2h 1m ago'], 'codex-cli': ['Retrying', 'Couldn’t read Codex usage. Retrying soon.'] },
  },
  reset: {
    connections: now => [
      claude({ state: 'stale', reason: 'reset', checkedAt: now - 5 * 60_000, currentUntil: now + 10 * 60_000,
        windows: [{ label: 'Session limit', kind: 'session', percentUsed: null, resetsAt: now - 60_000 }] }),
      codex(),
    ],
    pickers: now => [{ provider: 'claude-cli', plan: 'max', usage: modelUsage(now, { windows: [{ label: 'Session limit', usedPercent: 80, resetsAt: now - 60_000 }] }),
      expect: ['Awaiting update'], bar: false }],
    sidebar: { 'claude-cli': ['Awaiting update', 'Limit reset · Last checked 5m ago'], 'codex-cli': ['Not shared', CODEX_SENTENCE] },
    settings: { 'claude-cli': ['Awaiting update', 'Limit reset · Last checked 5m ago'], 'codex-cli': ['Not shared', CODEX_SENTENCE] },
  },
  // FIX-H: past its fresh period (freshUntil) the last real reading keeps its figures with its age; same row height.
  held: {
    connections: now => [
      claude({ state: 'available', checkedAt: now - 40 * 60_000, freshUntil: now - 25 * 60_000, currentUntil: now + 23 * hour, windows: claudeWindows(now, 10, 24) }),
      codexReading(now),
    ],
    pickers: now => [{ provider: 'claude-cli', plan: 'max', usage: { available: true, checkedAt: now - 40 * 60_000, currentUntil: now + 23 * hour,
      windows: [{ label: 'Weekly limit', kind: 'weekly', usedPercent: 24, resetsAt: now + 6 * day }] }, expect: ['76% left', 'Weekly limit resets in 6 days'], bar: true }],
    sidebar: { 'claude-cli': ['76% left', 'Last checked 40m ago'], 'codex-cli': ['36% left', 'Weekly limit resets in 4 days'] },
    settings: { 'claude-cli': ['90% left', 'Session limit resets in 3h 10m · Last checked 40m ago', '76% left', 'Weekly limit resets in 6 days'],
      'codex-cli': ['82% left', 'Session limit resets in 1h 20m', '36% left', 'Weekly limit resets in 4 days'] },
  },
};

function summary(connections) {
  const now = Date.now();
  const plan = { name: 'API credits', billing: 'api', provider: null, periodStart: now - day, periodEnd: now + day, usedCents: 0,
    limitCents: null, percentUsed: null, unit: 'usd', resetsAt: null, estimatedCents: 0, unpricedRequests: 0 };
  const amounts = { usedCents: 0, requests: 0, estimatedCents: 0, unpricedRequests: 0, label: '' };
  return { plan, ownKeys: amounts, uncategorized: amounts, computedAt: now, connections: connections(now),
    week: { start: now - 7 * day, end: now, planUsedCents: 0, ownKeysUsedCents: 0, uncategorizedCents: 0, days: [] } };
}

function modelCatalog(picker) {
  const id = `${picker.provider.replace('-cli', '')}/default`;
  const model = { id, name: 'Plan default', short: 'Plan default', author: picker.provider === 'codex-cli' ? 'openai' : 'anthropic', efforts: [], defaultEffort: null,
    vision: true, reasoning: false, context: 0, billing: 'plan' };
  return { provider: picker.provider, billing: 'plan', canFast: false, models: [model], favourites: [id], defaultModel: id, plan: picker.plan, usage: picker.usage, plans: [] };
}

async function expectTexts(scope, texts, where) {
  for (const text of texts) await scope.getByText(text, { exact: true }).first().waitFor().catch(error => { throw new Error(`${where}: missing ${JSON.stringify(text)}`, { cause: error }); });
}

async function noIssues(page, selector, where) {
  const issues = await usageTextIssues(page, selector);
  assert.deepEqual(issues, [], `${where}: text overlaps or is clipped`);
}

const server = await layoutServer({ customization: true });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [];
let checks = 0;
try {
  for (const width of [1280, 768, 390]) for (const theme of ['light', 'dark']) {
    const mobile = width <= 760;
    const height = mobile ? 844 : 900;
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: 'reduce', serviceWorkers: 'block' });
    try {
      await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
      await context.addInitScript(theme => { localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.sidebarCollapsed', '0'); }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      let variant = variants.short, picker = variant.pickers(Date.now())[0];
      const rowHeights = {};
      await page.route('**/*', route => new URL(route.request().url()).origin === server.base ? route.fallback() : route.abort());
      await page.route('**/api/usage/connections/refresh', route => route.fulfill({ status: 202, json: { ok: true } }));
      await page.route('**/api/usage/summary', route => route.fulfill({ json: summary(variant.connections) }));
      await page.route('**/api/models', route => route.fulfill({ json: modelCatalog(picker) }));
      await page.goto(`${server.base}/#bots`);
      await page.locator('.shell-header').waitFor();
      await page.waitForFunction(async () => (await import('/src/customization/store.ts')).useCustomization.getState().status === 'ready');
      await page.evaluate(async mode => {
        const { patchUiConfig, dismissUndo } = await import('/src/customization/store.ts');
        if (!(await patchUiConfig([{ op: 'replace', path: '/theme/mode', value: mode }])).ok) throw new Error('theme');
        dismissUndo();
      }, theme);

      for (const [name, current] of Object.entries(variants)) {
        variant = current;
        const where = `${width} ${theme} ${name}`;
        // Sidebar card.
        await page.goto(`${server.base}/#bots`);
        await page.reload();
        await page.locator('.shell-header').waitFor();
        if (mobile) await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
        const card = page.locator('.sidebar-usage:visible');
        for (const [id, texts] of Object.entries(variant.sidebar)) await expectTexts(card.locator(`[data-connection="${id}"]`), texts, `${where} sidebar ${id}`);
        await noIssues(page, '.sidebar-usage .usage-connection', `${where} sidebar`);
        // A held reading (figures with their age) is exactly as tall as a fresh one: aging never moves the rows.
        const claudeHeight = (await card.locator('[data-connection="claude-cli"]').boundingBox())?.height;
        if (name === 'short') rowHeights.fresh = claudeHeight;
        if (name === 'held') assert.equal(claudeHeight, rowHeights.fresh, `${where}: a held reading keeps the fresh row height`);
        // Bars only with a number; the number's bar is blue unless running low.
        for (const id of Object.keys(variant.sidebar)) {
          const row = card.locator(`[data-connection="${id}"]`);
          const shown = /\d% left/.test(await row.innerText());
          assert.equal(await row.getByRole('progressbar').count(), shown ? 1 : 0, `${where} sidebar ${id} bar`);
        }
        if (name === 'short') {
          const bar = card.locator('[data-connection="claude-cli"] progress');
          const color = await bar.evaluate(el => getComputedStyle(el.parentElement).getPropertyValue('--usage-remaining-color').trim());
          assert.match(color, /^#(?:1e6ff2|5b9bff)$/i, `${where}: the remaining share is blue`);
          assert.doesNotMatch(await card.innerText(), /\bUnavailable\b/);
        }
        if (name === 'short' || name === 'long') {
          const box = await card.boundingBox();
          const top = Math.max(0, box.y - 140);
          await page.screenshot({ path: `${out}/sidebar${name === 'long' ? '-long' : ''}-${width}-${theme}.png`,
            clip: mobile ? undefined : { x: 0, y: top, width: 290, height: Math.min(height - top, box.height + 240) } });
        }
        checks++;

        // Usage settings.
        await page.goto(`${server.base}/#settings/usage`);
        const details = page.locator('.usage-page .usage-connections');
        for (const [id, texts] of Object.entries(variant.settings)) await expectTexts(details.locator(`[data-connection="${id}"]`), texts, `${where} settings ${id}`);
        await noIssues(page, '.usage-page .usage-connection', `${where} settings`);
        if (name === 'long') {
          await details.scrollIntoViewIfNeeded();
          await details.screenshot({ path: `${out}/settings-usage-${width}-${theme}.png` });
        }
        checks++;

        // Model picker usage details, for each catalog of this variant.
        for (const [index, next] of variant.pickers(Date.now()).entries()) {
          picker = next;
          await page.goto(`${server.base}/#bot/${server.fixture.bot.id}`);
          await page.reload();
          const pill = page.locator('.composer .model-pill');
          await pill.click();
          await page.getByRole('dialog', { name: 'Model and effort', exact: true }).getByRole('button', { name: 'Usage', exact: true }).click();
          const panel = page.locator('.model-menu .usage-mode__panel');
          await panel.waitFor();
          await expectTexts(panel, picker.expect, `${where} picker ${index}`);
          assert.equal(await panel.getByRole('progressbar').count() > 0, picker.bar, `${where} picker ${index} bar`);
          await noIssues(page, '.model-menu .usage-mode__panel > *', `${where} picker ${index}`);
          if (name === 'long' && index === 0) await page.screenshot({ path: `${out}/model-usage-long-${width}-${theme}.png` });
          await page.keyboard.press('Escape');
          checks++;
        }
      }
      console.log(`PASS usage rows ${width} ${theme}: sidebar, settings and picker, ${Object.keys(variants).length} variants, no overlap or clipping`);
    } catch (error) {
      failures.push(new Error(`${width} ${theme}`, { cause: error }));
      console.error(`FAIL ${width} ${theme}: ${error.message}`);
    } finally { await context.close(); }
  }
} finally { await browser.close(); await server.close(); }
if (failures.length) throw new AggregateError(failures, 'usage v2 rows');
console.log(`PASS ${checks} surface checks`);
