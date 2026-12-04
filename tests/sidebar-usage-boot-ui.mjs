// Run with node tests/sidebar-usage-boot-ui.mjs against the isolated local layout fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
import { readableWords } from './paper-label-geometry.mjs';
import { usageTextIssues } from './usage-text-geometry.mjs';

const evidence = '.context/usage-condensed';
fs.mkdirSync(evidence, { recursive: true });

const tokensPerRequest = { input: 120, output: 55, cached: 20, reasoning: 10 };

async function checkLedgerSummary(browser, server) {
  const db = new Database(server.dbPath);
  const { events } = JSON.parse(fs.readFileSync(new URL('./fixtures/usage-summary.json', import.meta.url), 'utf8'));
  events.push({ id: 'native-whole', keyKind: 'native', cost: 12.29, source: 'provider' });
  let directCents;
  try {
    const insert = db.prepare(`INSERT INTO usage_events
      (user_id,bot_id,kind,provider,model,cost_usd,cost_source,key_kind,request_id,created_at,input_tokens,output_tokens,cached_tokens,reasoning_tokens)
      VALUES (@userId,@botId,'chat','openrouter','openai/gpt-4.1',@cost,@source,@keyKind,@id,@now,@input,@output,@cached,@reasoning)`);
    const now = Date.now();
    for (const event of events) insert.run({ ...event, ...tokensPerRequest, now, userId: server.fixture.userId, botId: server.fixture.bot.id });
    directCents = db.prepare("SELECT cost_usd FROM usage_events WHERE user_id=? AND key_kind='native'").all(server.fixture.userId)
      .reduce((sum, row) => sum + (row.cost_usd === null ? 0 : Math.round(row.cost_usd * 100)), 0);
  } finally {
    db.close();
  }
  const context = await browser.newContext();
  try {
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    const response = await context.request.get(`${server.base}/api/usage/summary`);
    assert.equal(response.status(), 200);
    const summary = await response.json();
    assert.equal(directCents, 1234);
    assert.equal(summary.plan.usedCents, directCents);
    const batch = await context.request.post(`${server.base}/api/ui/data`, { data: { requests: [
      { key: 'week', source: 'usage.summary', params: { range: '7d' } },
      { key: 'days', source: 'usage.series', params: { range: '7d', metric: 'cost' } },
      { key: 'meter', source: 'usage.windows', params: {} },
    ] } });
    const body = await batch.json();
    assert.equal(batch.status(), 200, JSON.stringify(body));
    const results = body.results;
    assert.equal(results.week.value.costUsd * 100, summary.week.planUsedCents);
    assert.equal(Math.round(results.days.rows.reduce((sum, day) => sum + day.value, 0) * 100), summary.week.planUsedCents);
    assert.deepEqual(results.meter.value.plan, summary.plan);
    assert.deepEqual(results.meter.value.ownKeys, summary.ownKeys);
    console.log('PASS API summary and three widget sources reconcile to the ledger');
    return { summary, requests: events.length };
  } finally {
    await context.close();
  }
}

async function checkTokenLedger(browser, server, requests) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const db = new Database(server.dbPath);
  try {
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.route('**/*', route => new URL(route.request().url()).origin === server.base ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const coverage = [
      { name: 'complete', requestCount: requests, knownInput: requests, knownOutput: requests, partial: 0, unavailable: 0 },
      { name: 'partial', requestCount: requests, knownInput: requests - 1, knownOutput: requests - 2, partial: 1, unavailable: 1 },
      { name: 'unavailable', requestCount: requests, knownInput: 0, knownOutput: 0, partial: 0, unavailable: requests },
      { name: 'empty', requestCount: 0, knownInput: 0, knownOutput: 0, partial: 0, unavailable: 0 },
    ];
    const setCoverage = db.prepare('UPDATE usage_events SET usage_status=?, token_fields=? WHERE user_id=? AND request_id=?');
    const format = value => value.toLocaleString('en-US');
    for (const { name, requestCount, knownInput, knownOutput, partial, unavailable } of coverage) {
      if (name === 'partial') {
        setCoverage.run('partial', '["input_tokens"]', server.fixture.userId, 'native-a');
        setCoverage.run('unavailable', '[]', server.fixture.userId, 'native-b');
      }
      if (name === 'unavailable') {
        db.prepare("UPDATE usage_events SET usage_status='unavailable', token_fields='[]' WHERE user_id=?").run(server.fixture.userId);
      }
      if (name === 'empty') {
        db.prepare('DELETE FROM usage_events WHERE user_id=?').run(server.fixture.userId);
      }
      // The browser reads the real authenticated report produced from SQLite.
      const read = page.waitForRequest(request => {
        const url = new URL(request.url());
        return url.pathname === '/api/usage' && url.searchParams.get('range') === '7d' && url.searchParams.get('scope') === 'me';
      });
      if (name === 'complete') await page.goto(`${server.base}/#settings/usage`);
      else if (name === 'unavailable') {
        // A usage event refreshes the quota observation, which invalidates the open token report.
        await page.evaluate(() => window.dispatchEvent(new CustomEvent('swarm:event', { detail: { type: 'usage' } })));
      } else {
        await page.locator('.usage-page').getByRole('button', { name: 'Refresh', exact: true }).click();
      }
      const response = await (await read).response();
      assert.equal(response.status(), 200);
      const { totals } = await response.json();
      assert.deepEqual(
        [totals.requests, totals.knownInputRequests, totals.knownOutputRequests, totals.knownTokenRequests, totals.partialUsageRequests, totals.unavailableUsageRequests],
        [requestCount, knownInput, knownOutput, knownInput, partial, unavailable],
      );
      assert.equal(totals.inputTokens, knownInput * tokensPerRequest.input);
      assert.equal(totals.outputTokens, knownOutput * tokensPerRequest.output);
      assert.equal(totals.cachedTokens, knownOutput * tokensPerRequest.cached);
      assert.equal(totals.reasoningTokens, knownOutput * tokensPerRequest.reasoning);
      const figure = name === 'unavailable' ? 'Unavailable' : `${format(totals.inputTokens + totals.outputTokens)}${partial ? ' known' : ''}`;
      const tokenSummary = page.locator('.usage-page .usage-token-summary');
      await tokenSummary.getByText(/^(?:Known tokens|Tokens) used in Swarm$/).waitFor().catch(async error => {
        await page.screenshot({ path: `${evidence}/tokens-${name}-failure.png` });
        throw error;
      });
      await tokenSummary.locator('.usage-tile__value').and(tokenSummary.getByText(figure, { exact: true })).waitFor();
      const cached = totals.cachedTokens ? ` · ${format(totals.cachedTokens)} cached input` : '';
      const split = name === 'unavailable' ? 'Unavailable in · Unavailable out'
        : `${format(totals.inputTokens)} in · ${format(totals.outputTokens)} out${cached}`;
      await tokenSummary.getByText(split, { exact: true }).waitFor();
      if (partial || unavailable) {
        await tokenSummary.getByRole('status').and(tokenSummary.getByText(`Token counts are incomplete for ${partial + unavailable} requests; totals include only reported tokens.`, { exact: true })).waitFor();
      } else {
        assert.equal(await tokenSummary.getByRole('status').count(), 0);
      }
      if (name === 'empty') {
        await page.locator('.usage-page').getByText('No requests recorded for this period.', { exact: true }).waitFor();
        assert.equal(await page.locator('.usage-page .settings-usage-chart').count(), 0);
      }
      assert.equal(await tokenSummary.locator('xpath=ancestor::details').count(), 0, 'token total is visible before expanding report details');
      await tokenSummary.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${evidence}/tokens-${name}.png` });
      console.log(`PASS real report and prominent token summary with ${name} coverage: ${figure}`);
    }
  } finally {
    db.close();
    await context.close();
  }
}

const api = 'api-allowance';
const claude = 'claude-cli';
const codex = 'codex-cli';
const names = { [api]: 'API allowance', [claude]: 'Claude Code', [codex]: 'Codex · ChatGPT' };
const nameAndQuota = (id, value) => `${names[id]}: ${value}% remaining`;
const connection = (surface, id) => surface.locator(`[data-connection="${id}"]`);

function fixtureSummary(summary) {
  const now = Date.now();
  const window = (label, percentUsed, hours) => ({ label, percentUsed, resetsAt: now + hours * 3_600_000 });
  return { ...summary, computedAt: now, connections: [
    { id: api, provider: 'swarm', name: 'API credits', billing: 'api', state: 'available', usedCents: 1234, limitCents: 5000,
      windows: [window('Monthly allowance', 24.68, 720)] },
    { id: claude, provider: claude, name: 'Claude plan', billing: 'plan', state: 'available',
      windows: [window('5-hour session', 42, 2), window('Weekly limit', 82.5, 90)] },
    { id: codex, provider: codex, name: 'Codex plan', billing: 'plan', state: 'available',
      windows: [window('5-hour window', 62, 4), window('Weekly window', 31, 120)] },
  ] };
}

const catalogue = {
  provider: 'openrouter', billing: 'api', canFast: false, favourites: [],
  defaultModel: 'openai/gpt-4.1',
  models: [
    { id: 'openai/gpt-4.1', short: 'GPT-4.1', author: 'openai' },
    { id: 'anthropic/claude-sonnet-4', short: 'Sonnet 4', author: 'anthropic' },
  ].map(model => ({ ...model, billing: 'api', name: model.short, efforts: [], defaultEffort: null, reasoning: true, vision: true, context: 0 })),
};

async function checkProgress(surface, id, label, remaining, level = 'normal') {
  const row = connection(surface, id);
  await row.getByText(names[id], { exact: true }).waitFor();
  const progress = row.getByRole('progressbar', { name: `${names[id]} ${label} remaining`, exact: true });
  const suffix = level === 'critical' ? ', limit reached' : level === 'warning' ? ', running low' : '';
  await progress.and(row.locator(`[aria-valuetext="${remaining}% remaining${suffix}"]`)).waitFor();
  assert.equal(Number(await progress.getAttribute('value')), remaining);
  assert.equal(await progress.getAttribute('max'), '100');
  assert.equal(await progress.locator('..').getAttribute('data-level'), level);
  return progress;
}

const compactWindows = [
  [api, 'Monthly allowance', 75.3], [claude, 'Weekly limit', 17.5, 'warning'], [codex, '5-hour window', 38],
];
const allWindows = [...compactWindows, [claude, '5-hour session', 58], [codex, 'Weekly window', 69]];

// Reference row: logo + plan name, "Usage", "<window> resets in …" (relative), "NN% left", blue remaining bar.
const resetPhrase = label => new RegExp(`^${label} resets in (?:\\d+m|\\d+h(?: \\d+m)?|\\d+ days?)$`);
async function checkCompact(surface) {
  await surface.locator('.usage-card__heading').getByText('Usage', { exact: true }).waitFor();
  await surface.getByText('Remaining', { exact: true }).waitFor();
  assert.equal(await surface.locator('.usage-card__heading .lucide-arrow-up-right').count(), 1);
  assert.equal(await surface.locator('[data-connection]').count(), 3);
  for (const [id, label, remaining, level] of compactWindows) {
    const progress = await checkProgress(surface, id, label, remaining, level);
    const row = connection(surface, id);
    await row.getByText(`${remaining}% left`, { exact: true }).waitFor();
    await row.locator('.usage-connection__label').getByText('Usage', { exact: true }).waitFor();
    assert.match(await row.locator('.usage-connection__sub').innerText(), resetPhrase(label));
    assert.equal(await row.locator('.usage-connection__name svg, .usage-connection__name img').count(), 1, 'provider logo');
    assert.ok((await progress.boundingBox()).height <= 6, 'sidebar progress bars are compact');
    assert.equal(await row.getByRole('progressbar').count(), 1);
    if (level !== 'warning') {
      const color = await progress.evaluate(el => getComputedStyle(el).getPropertyValue('--usage-remaining-color').trim() || getComputedStyle(el.parentElement).getPropertyValue('--usage-remaining-color').trim());
      assert.match(color, /^#(?:1e6ff2|5b9bff)$/i, 'the remaining share is blue');
    }
    assert.ok((await surface.getAttribute('aria-label')).includes(`${nameAndQuota(id, remaining)}${level === 'warning' ? ', running low' : ''}`));
  }
  assert.deepEqual(await usageTextIssues(surface.page(), '.sidebar-usage .usage-connection'), [], 'sidebar usage text never overlaps or clips');
  const { height } = await surface.boundingBox();
  assert.ok(height <= 280, `three-connection card is at most 280px, got ${height}px`);
  assert.doesNotMatch(await surface.innerText(), /\$|\bTokens\b|Running low|Limit reached|View all usage|Coordinator|Sonnet 4|GPT-4\.1/);
  assert.doesNotMatch(await surface.getAttribute('aria-label'), /Coordinator|Sonnet 4|GPT-4\.1/);
  return height;
}

async function checkWidth(surface) {
  await readableWords(surface);
  const issues = await surface.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return {
      viewport: document.documentElement.scrollWidth > innerWidth,
      outside: rect.left < -1 || rect.right > innerWidth + 1,
      overflow: el.scrollWidth > el.clientWidth + 1,
    };
  });
  assert.deepEqual(issues, { viewport: false, outside: false, overflow: false }, 'usage fits the viewport without horizontal clipping');
}

async function checkDetails(page) {
  await page.waitForURL('**/#settings/usage');
  assert.equal(await page.locator('.phone-drawer').count(), 0);
  await page.getByText('Connected usage', { exact: true }).waitFor();
  const details = page.locator('.usage-page .usage-connections');
  for (const [id, label, remaining, level] of allWindows) {
    const progress = await checkProgress(details, id, label, remaining, level);
    const window = progress.locator('..');
    await window.getByText(label, { exact: true }).waitFor();
    await window.getByText(`${remaining}% left`, { exact: true }).waitFor();
    await window.getByText(new RegExp(`${label} resets in \\d`)).waitFor();
    if (level === 'warning') await window.getByText(/Running low/).waitFor();
  }
  assert.equal(await details.getByRole('progressbar').count(), allWindows.length);
  assert.deepEqual(await usageTextIssues(page, '.usage-page .usage-connection'), [], 'Usage settings text never overlaps or clips');
  await checkWidth(details);
  return details;
}

async function checkShortViewport(page, meter, width, theme, mobile) {
  const height = mobile ? 420 : 500;
  await page.setViewportSize({ width, height });
  const lastBar = connection(meter, codex).getByRole('progressbar');
  const { x, y, width: cardWidth, height: cardHeight } = await meter.boundingBox();
  const visibleTop = Math.max(0, y);
  const visibleBottom = Math.min(height, y + cardHeight);
  assert.ok(visibleTop < visibleBottom, 'some of the usage card is visible before scrolling');
  await page.mouse.move(x + cardWidth / 2, (visibleTop + visibleBottom) / 2);
  await page.mouse.wheel(0, Math.ceil(cardHeight));
  const state = el => {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    return {
      inViewport: rect.top >= 0 && rect.bottom <= innerHeight + 1,
      hit: el.closest('button').contains(document.elementFromPoint(x, y)),
      scrolled: !!el.closest('.sidebar__usage').scrollTop || !!el.closest('.sidebar').scrollTop || !!el.closest('.phone-drawer')?.scrollTop,
      x, y,
    };
  };
  const lastBarElement = await lastBar.elementHandle();
  const reached = await page.waitForFunction(el => {
    const rect = el.getBoundingClientRect();
    const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return rect.top >= 0 && rect.bottom <= innerHeight + 1 && el.closest('button').contains(target);
  }, lastBarElement, { timeout: 3000 }).then(() => true, () => false);
  const geometry = await lastBar.evaluate(state);
  await page.screenshot({ path: `${evidence}/sidebar-short-${width}-${theme}.png` });
  assert.ok(reached, `short viewport last provider bar can be reached: ${JSON.stringify(geometry)}`);
  await page.mouse.click(geometry.x, geometry.y);
  await checkDetails(page);

  if (mobile) {
    await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: 'App navigation', exact: true });
    const account = drawer.getByRole('button', { name: /Account & settings$/ });
    // Scroll the drawer from outside the card's own scroll area.
    await drawer.getByRole('button', { name: /^Search\b/ }).hover();
    await page.mouse.wheel(0, height);
    const hit = await page.waitForFunction(el => {
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (rect.top < 0 || rect.bottom > innerHeight + 1 || !el.contains(document.elementFromPoint(x, y))) return false;
      return { x, y };
    }, await account.elementHandle(), { timeout: 3000 });
    const { x, y } = await hit.jsonValue();
    await page.screenshot({ path: `${evidence}/account-short-${width}-${theme}.png` });
    await page.mouse.click(x, y);
    await drawer.getByRole('menuitem', { name: /^Settings\b/ }).waitFor();
  }
}

async function exercise(browser, server, original, width, theme) {
  const mobile = width <= 760;
  const context = await browser.newContext({
    viewport: { width, height: mobile ? 844 : 900 },
    colorScheme: theme, reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  let release;
  try {
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(({ theme, botId }) => {
      localStorage.setItem('swarm.theme', theme);
      localStorage.setItem('swarm.sidebarCollapsed', '0');
      localStorage.setItem('swarm.selectedBot', botId);
      const streams = new Set();
      window.EventSource = class {
        static CLOSED = 2;
        constructor() { streams.add(this); setTimeout(() => this.onopen?.(), 0); }
        close() { streams.delete(this); }
      };
      window.emitUsageFixture = detail => {
        if (!streams.size) throw new Error('Fixture EventSource is not connected');
        streams.forEach(stream => stream.onmessage?.({ data: JSON.stringify(detail) }));
      };
    }, { theme, botId: server.fixture.bot.id });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let snapshot = fixtureSummary(original), fail = false, gate;
    const hold = () => { gate = new Promise(resolve => { release = resolve; }); };
    const resume = () => { gate = undefined; release?.(); release = undefined; };
    hold();
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === server.base) return route.fallback();
      errors.push(`External request to ${url.origin}`);
      return route.abort();
    });
    await page.route('**/api/models', route => route.fulfill({ json: catalogue }));
    await page.route('**/api/usage/connections/refresh', route => route.fulfill({ status: 202, json: { ok: true } }));
    await page.route('**/api/usage/summary', async route => {
      if (gate) await gate;
      return fail ? route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } }) : route.fulfill({ json: snapshot });
    });
    let providerReads = 0;
    await page.route('**/api/usage/provider', route => {
      providerReads++;
      return route.fulfill({ json: { provider: 'openrouter', openrouter: null } });
    });

    const emit = detail => page.evaluate(detail => window.emitUsageFixture(detail), detail);
    const refresh = async () => {
      const requested = page.waitForRequest('**/api/usage/summary', { timeout: 5000 });
      await emit({ type: 'usage' });
      await requested;
    };
    const openDrawer = async () => {
      if (mobile) await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
    };

    await page.goto(`${server.base}/#bots`);
    await page.locator('.shell-header').waitFor();
    await page.waitForFunction(async () => (await import('/src/customization/store.ts')).useCustomization.getState().status === 'ready');
    await page.evaluate(async mode => {
      const { patchUiConfig, dismissUndo } = await import('/src/customization/store.ts');
      const result = await patchUiConfig([{ op: 'replace', path: '/theme/mode', value: mode }]);
      if (!result.ok) throw new Error('Theme fixture did not apply');
      dismissUndo();
    }, theme);
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
    await openDrawer();
    const meter = page.locator('.sidebar-usage:visible');
    await meter.getByText('Loading usage…', { exact: true }).waitFor();
    assert.equal(await meter.getByRole('progressbar').count(), 0);

    if (width === 1280 && theme === 'light') {
      fail = true;
      resume();
      await meter.getByText('Usage unavailable. Click to retry.', { exact: true }).waitFor();
      assert.equal(await meter.getByRole('progressbar').count(), 0);
      assert.equal(providerReads, 0, 'sidebar does not request the provider billing report');
      fail = false;
      await meter.click();
      await checkDetails(page);
      await page.goto(`${server.base}/#bots`);
    } else {
      resume();
    }
    await meter.getByRole('progressbar').first().waitFor();
    const cardHeight = await checkCompact(meter);
    if (width !== 1280 || theme !== 'light') assert.equal(providerReads, 0, 'sidebar does not request the provider billing report');

    await checkWidth(meter);
    await page.screenshot({ path: `${evidence}/sidebar-${width}-${theme}.png` });

    if (width === 1280 && theme === 'light') {
      const stable = snapshot;
      snapshot = structuredClone(stable);
      snapshot.connections[1].state = 'unavailable';
      snapshot.connections[1].windows.forEach(window => { window.percentUsed = null; });
      snapshot.connections[2].windows[0].percentUsed = 125;
      await refresh();
      const unknown = connection(meter, claude);
      await unknown.getByText('Unavailable', { exact: true }).waitFor();
      assert.equal(await unknown.getByRole('progressbar').count(), 0);
      assert.doesNotMatch(await unknown.innerText(), /\d+(\.\d+)?%/);
      assert.match(await meter.getAttribute('aria-label'), /Claude Code: Usage unavailable/);
      await checkProgress(meter, codex, '5-hour window', 0, 'critical');
      await connection(meter, codex).getByText('0% left', { exact: true }).waitFor();
      assert.ok((await meter.getAttribute('aria-label')).includes(`${nameAndQuota(codex, 0)}, limit reached`));
      assert.doesNotMatch(await meter.innerText(), /Limit reached|Running low/);
      await checkProgress(meter, api, 'Monthly allowance', 75.3);
      await page.screenshot({ path: `${evidence}/sidebar-unknown-exhausted.png` });

      // Specific honest states: an old Claude reading is labelled with its time; Codex says it shares no limits.
      const exhausted = snapshot;
      snapshot = structuredClone(stable);
      Object.assign(snapshot.connections[1], { state: 'stale', reason: 'expired', checkedAt: Date.now() - 2 * 3_600_000 - 60_000 });
      snapshot.connections[1].windows.forEach(window => { window.percentUsed = null; });
      Object.assign(snapshot.connections[2], { state: 'unavailable', reason: 'not-shared', checkedAt: null, windows: [] });
      await refresh();
      const expired = connection(meter, claude);
      await expired.getByText('Awaiting update', { exact: true }).waitFor();
      await expired.getByText('Last checked 2h 1m ago', { exact: true }).waitFor();
      assert.equal(await expired.getByRole('progressbar').count(), 0);
      assert.doesNotMatch(await expired.innerText(), /\d+(\.\d+)?%/);
      const unshared = connection(meter, codex);
      await unshared.getByText('Codex hasn’t shared its plan limits with Swarm.', { exact: true }).waitFor();
      await unshared.getByText('Not shared', { exact: true }).waitFor();
      assert.equal(await unshared.getByRole('progressbar').count(), 0);
      assert.doesNotMatch(await meter.innerText(), /\bUnavailable\b/);
      assert.match(await meter.getAttribute('aria-label'), /Codex · ChatGPT: Codex hasn’t shared its plan limits with Swarm/);
      assert.deepEqual(await usageTextIssues(page, '.sidebar-usage .usage-connection'), [], 'honest states never overlap or clip');
      await page.screenshot({ path: `${evidence}/sidebar-honest-states.png` });
      snapshot = exhausted;
      await refresh();
      await checkProgress(meter, codex, '5-hour window', 0, 'critical');

      hold();
      await refresh();
      await checkProgress(meter, codex, '5-hour window', 0, 'critical');
      fail = true;
      resume();
      await connection(meter, codex).getByText('Update needed', { exact: true }).waitFor();
      assert.equal(await meter.getByRole('progressbar').count(), 0);
      assert.equal(await meter.getByText('Update needed', { exact: true }).count(), 3);
      assert.match(await meter.getAttribute('aria-label'), /Codex · ChatGPT: update unavailable/);
      assert.equal(await meter.locator('[data-connection]').count(), 3);
      await meter.click();
      await page.waitForURL('**/#settings/usage');
      const outdatedDetails = page.locator('.usage-page .usage-connections');
      await outdatedDetails.getByText('Update unavailable', { exact: true }).first().waitFor();
      assert.equal(await outdatedDetails.getByRole('progressbar').count(), 0);
      assert.doesNotMatch(await outdatedDetails.innerText(), /\$|\d+(\.\d+)?% left/,
        'failed refreshes hide old balances as well as percentages in Settings');
      await page.goto(`${server.base}/#bots`);
      fail = false;
      snapshot = stable;

      // Run completion refetches when the usage event is missing.
      await page.evaluate(botId => {
        const state = { botId, isRunning: true, revision: Date.now(), activity: '', pending: [], awaiting: null };
        window.emitUsageFixture({ type: 'live', state });
        window.emitUsageFixture({ type: 'live', state: { ...state, revision: state.revision + 1, isRunning: false } });
      }, server.fixture.bot.id);
      await meter.getByRole('progressbar').first().waitFor();
      await checkCompact(meter);

      // Tenant allowances remain soft thresholds after integrating the platform meter.
      snapshot = structuredClone(stable);
      Object.assign(snapshot.connections[0], { softLimit: true, usedCents: 6000 });
      snapshot.connections[0].windows[0].percentUsed = 120;
      await refresh();
      await connection(meter, api).locator('[aria-valuetext="0% remaining, allowance used"]').waitFor();
      assert.match(await meter.getAttribute('aria-label'), /API allowance: 0% remaining, allowance used/);
      await meter.click();
      const tenantDetails = page.locator('.usage-page .usage-connections');
      await connection(tenantDetails, api).getByText('Requests can continue after this allowance is used.', { exact: true }).waitFor();
      await connection(tenantDetails, api).getByText(/Allowance used/).waitFor();
      assert.doesNotMatch(await connection(tenantDetails, api).innerText(), /Limit reached/);
      Object.assign(snapshot.connections[0], { limitCents: null, state: 'unavailable' });
      snapshot.connections[0].windows[0].percentUsed = null;
      await refresh();
      await connection(tenantDetails, api).getByText('No limit', { exact: true }).waitFor();
      assert.equal(await connection(tenantDetails, api).getByRole('progressbar').count(), 0);
      await connection(meter, api).getByText('No limit', { exact: true }).waitFor();
      snapshot = stable;
      await refresh();
      await page.goto(`${server.base}/#bots`);
      await checkCompact(meter);
    }

    if (!mobile) {
      await page.getByRole('button', { name: 'Collapse sidebar', exact: true }).click();
      await page.locator('.sidebar.is-collapsed .sidebar-usage').waitFor();
      await meter.and(page.getByRole('button', { name: /^Usage\. .*View all usage$/ })).waitFor();
      for (const [id, , remaining] of compactWindows) assert.ok((await meter.getAttribute('aria-label')).includes(nameAndQuota(id, remaining)));
      assert.ok((await meter.getAttribute('aria-label')).includes(`${nameAndQuota(claude, 17.5)}, running low`));
      assert.equal(await meter.getByRole('progressbar').count(), 0);
      assert.equal((await meter.boundingBox()).width, 40);
      const hit = await meter.evaluate(el => {
        const r = el.getBoundingClientRect();
        return document.elementFromPoint(r.left - 1, r.top + r.height / 2) === el;
      });
      assert.ok(hit, '44 px hit area surrounds the 40 px rail control');
      await meter.click();
      await checkDetails(page);
      await page.goto(`${server.base}/#bots`);
      await page.getByRole('button', { name: 'Expand sidebar', exact: true }).click();
      await meter.getByRole('progressbar').first().waitFor();
    }
    await meter.locator('.usage-card__heading').click();
    await checkDetails(page);
    const activeModel = page.locator('.usage-page .usage-active-model');
    await activeModel.getByText('Active model', { exact: true }).waitFor();
    await activeModel.getByText(server.fixture.bot.name, { exact: true }).waitFor();
    const changeModel = model => page.evaluate(async model => {
      const { useStore } = await import('/src/store.ts');
      const state = useStore.getState();
      const bot = state.bots.find(bot => bot.id === state.selectedBotId);
      if (!bot) throw new Error('No selected Bot');
      window.emitUsageFixture({ type: 'bot', bot: { ...bot, model } });
    }, model);
    await changeModel('anthropic/claude-sonnet-4');
    await activeModel.getByText('Sonnet 4', { exact: true }).waitFor();
    if (width === 1280 && theme === 'light') {
      await changeModel('openai/gpt-4.1');
      await activeModel.getByText('GPT-4.1', { exact: true }).waitFor();
      await changeModel('anthropic/claude-sonnet-4');
      await activeModel.getByText('Sonnet 4', { exact: true }).waitFor();
      const selectBot = name => page.evaluate(async name => {
        const { useStore } = await import('/src/store.ts');
        const state = useStore.getState();
        const bot = state.bots.find(bot => bot.name === name);
        if (!bot) throw new Error(`No Bot named ${name}`);
        state.selectBot(bot.id, { open: false });
      }, name);
      await selectBot('Research');
      await activeModel.getByText('Research', { exact: true }).waitFor();
      await changeModel('openai/gpt-4.1');
      await activeModel.getByText('GPT-4.1', { exact: true }).waitFor();
      await selectBot(server.fixture.bot.name);
      await activeModel.getByText('Sonnet 4', { exact: true }).waitFor();
    }
    const tokenSummary = page.locator('.usage-page .usage-token-summary');
    await tokenSummary.getByText('Tokens used in Swarm', { exact: true }).waitFor();
    await page.screenshot({ path: `${evidence}/settings-${width}-${theme}.png` });
    if (width === 320) {
      await tokenSummary.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${evidence}/settings-tokens-${width}-${theme}.png` });
    }

    if (width === 320 || width === 1280) {
      await page.goto(`${server.base}/#bots`);
      await openDrawer();
      await meter.getByRole('progressbar').first().waitFor();
      await checkShortViewport(page, meter, width, theme, mobile);
    }
    assert.deepEqual(errors, []);
    console.log(`PASS ${width}px ${theme} sidebar (${cardHeight}px high) and Usage`);
  } finally {
    release?.();
    await context.close();
  }
}

const server = await layoutServer({ customization: true });
let browser;
const failures = [];
try {
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const ledger = await checkLedgerSummary(browser, server);
  for (const width of [1280, 390, 320]) {
    for (const theme of ['light', 'dark']) {
      try {
        await exercise(browser, server, ledger.summary, width, theme);
      } catch (error) {
        console.error(`FAIL ${width}px ${theme}: ${error.message}`);
        failures.push(new Error(`${width}px ${theme} failed`, { cause: error }));
      }
    }
  }
  try {
    await checkTokenLedger(browser, server, ledger.requests);
  } catch (error) {
    failures.push(new Error('Token ledger verification failed', { cause: error }));
  }
  if (failures.length) throw new AggregateError(failures, 'Sidebar usage regressions');
} finally {
  await browser?.close();
  await server.close();
}
