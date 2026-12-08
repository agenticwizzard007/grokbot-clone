import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
const server = await layoutServer({ seed: path.resolve('tests/fixtures/native-search-results.seed.mts') });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const evidence = '.context/walk-fixes-minor'; await fs.mkdir(evidence, { recursive: true });
let passed = 0; const failures = [];
const check = async (name, run) => { try { await run(); passed++; console.log(`PASS ${name}`); } catch (e) { failures.push(name); console.error(`FAIL ${name}: ${e.stack}`); } };
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
const page = await context.newPage(); page.setDefaultTimeout(5000);
const botId = server.fixture.bot.id;
const baseSummary = await (await context.request.get(`${server.base}/api/usage/summary`)).json();
const details = page.getByRole('complementary', { name: 'Conversation details' });
async function tab(name) {
  await page.goto(`${server.base}/#bot/${botId}`);
  if (!await details.isVisible()) await page.getByRole('button', { name: 'Show details', exact: true }).click();
  await page.getByRole('navigation', { name: 'Conversation details sections' }).getByRole('button', { name, exact: true }).click();
}
try {
  await check('usage refresh waits for the accepted probe and updates settings and sidebar without SSE', async () => {
    let checkedAt = Date.now() - 10 * 3_600_000, pending = 0, posts = 0;
    await page.route('**/api/usage/connections/refresh*', route => { posts++; pending = 3; return route.fulfill({ status: 202, json: { ok: true } }); });
    await page.route('**/api/usage/summary', async route => {
      const json = structuredClone(baseSummary);
      if (pending && --pending === 0) checkedAt = Date.now();
      json.refreshing = pending > 0;
      json.connections = [{ id: 'claude-cli', provider: 'claude-cli', name: 'Claude plan', billing: 'plan', state: 'available', checkedAt,
        freshUntil: checkedAt + 900_000, currentUntil: checkedAt + 86_400_000, windows: [{ label: 'Weekly limit', percentUsed: 25, resetsAt: Date.now() + 86_400_000 }] }];
      await route.fulfill({ json });
    });
    await page.goto(`${server.base}/#settings/usage`);
    const settings = page.locator('.usage-page [data-connection="claude-cli"]');
    await settings.getByText(/Last checked 10h/).waitFor();
    const before = posts;
    await page.locator('.usage-overview__intro').getByRole('button', { name: 'Refresh', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.usage-page [data-connection="claude-cli"]')?.textContent.includes('Last checked'), null, { timeout: 8000 });
    assert.ok(posts > before);
    await page.goto(`${server.base}/#bot/${botId}`);
    await page.locator('.sidebar-usage').getByText(/Weekly limit resets/).waitFor();
    assert.doesNotMatch(await page.locator('.sidebar-usage').innerText(), /Last checked 10h/);
    await page.unroute('**/api/usage/connections/refresh*'); await page.unroute('**/api/usage/summary');
  });
  await page.unroute('**/api/usage/connections/refresh*'); await page.unroute('**/api/usage/summary');
  await check('unreadable usage shows the latest check and ticks without network updates', async () => {
    const at = Date.now();
    await page.clock.install({ time: at });
    await page.route('**/api/usage/summary', async route => {
      const json = structuredClone(baseSummary);
      json.connections = [{ id: 'claude-cli', provider: 'claude-cli', name: 'Claude plan', billing: 'plan', state: 'available', checkedAt: at - 10 * 3_600_000,
        lastCheck: { checkedAt: at, reason: 'read-failed' }, freshUntil: at - 900_000, currentUntil: at + 86_400_000,
        windows: [{ label: 'Weekly limit', percentUsed: 25, resetsAt: at + 86_400_000 }] }];
      await route.fulfill({ json });
    });
    await page.goto(`${server.base}/#settings/usage`); await page.reload();
    const settings = page.locator('.usage-page [data-connection="claude-cli"]');
    await settings.getByText(/Couldn’t read Claude Code usage.*Last checked just now/).waitFor();
    // Background summary reads pause while hidden; the relative label still owns its minute clock.
    await page.evaluate(() => Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }));
    await page.clock.runFor(61_000);
    assert.match(await settings.innerText(), /Last checked 1m ago/);
    await page.goto(`${server.base}/#bot/${botId}`);
    await page.locator('.sidebar-usage').getByText(/Last checked 1m ago/).waitFor();
    assert.match(await page.locator('.sidebar-usage').innerText(), /Last checked 1m ago/);
    await page.clock.resume(); await page.unroute('**/api/usage/summary');
  });
  await page.clock.resume(); await page.unroute('**/api/usage/summary');
  await check('an explicit empty usage report keeps percentages and shows its check time in both surfaces', async () => {
    let checked = false, posts = 0, reads = 0;
    const at = await page.evaluate(() => Date.now());
    await page.route('**/api/usage/connections/refresh*', route => {
      if (new URL(route.request().url()).searchParams.has('force')) { checked = true; posts++; }
      return route.fulfill({ status: 202, json: { ok: true } });
    });
    await page.route('**/api/usage/summary', route => {
      reads++;
      const json = structuredClone(baseSummary);
      json.connections = [{ id: 'claude-cli', provider: 'claude-cli', name: 'Claude plan', billing: 'plan', state: 'available',
        checkedAt: at, freshUntil: at + 900_000, currentUntil: at + 86_400_000,
        ...(checked ? { lastCheck: { checkedAt: at, reason: 'not-reported' } } : {}),
        windows: [{ label: 'Weekly limit', percentUsed: 25, resetsAt: at + 86_400_000 }] }];
      return route.fulfill({ json });
    });
    await page.goto(`${server.base}/#settings/usage`); await page.reload();
    const settings = page.locator('.usage-page [data-connection="claude-cli"]');
    await settings.getByText('75% left', { exact: true }).waitFor();
    const button = page.locator('.usage-overview__intro').getByRole('button', { name: 'Refresh', exact: true });
    await button.click();
    await settings.getByText(/Claude Code has not reported new usage yet.*Last checked just now/).waitFor();
    assert.equal(await settings.getByText('75% left', { exact: true }).count(), 1);
    assert.equal(await settings.getByRole('progressbar').getAttribute('value'), '75');
    const before = reads; await button.click();
    await page.waitForFunction(() => document.querySelector('.usage-overview__intro button')?.textContent === 'Refresh');
    assert.ok(reads > before, 'a cooldown 202 still re-fetches the summary'); assert.equal(posts, 2);
    await page.goto(`${server.base}/#bot/${botId}`);
    const sidebar = page.locator('.sidebar-usage');
    await sidebar.getByText(/Claude Code has not reported new usage yet.*Last checked just now/).waitFor();
    assert.equal(await sidebar.getByText('75% left', { exact: true }).count(), 1);
    assert.equal(await sidebar.getByRole('progressbar').getAttribute('value'), '75');
    assert.doesNotMatch(await sidebar.innerText(), /Couldn.t read/);
  });
  await page.unroute('**/api/usage/summary'); await page.unroute('**/api/usage/connections/refresh*');
  let count = 19;
  const artifacts = () => Array.from({ length: count }, (_, i) => ({ id: `fixture_${i}`, botId, botName: 'Quinn', filename: `report-${i}.md`, mimeType: 'text/markdown', size: 10, createdAt: Date.now(), role: 'owner', memberCount: 0, commentCount: 0 }));
  await page.route('**/api/deliverables/bots/*', route => route.fulfill({ json: { artifacts: artifacts().slice(0, 100) } }));
  await page.route('**/api/deliverables/library*', route => {
    const url = new URL(route.request().url()); const scoped = url.searchParams.get('botId') === botId;
    const offset = Number(url.searchParams.get('offset') || 0);
    const files = scoped ? artifacts() : [...artifacts(), ...Array.from({ length: 34 }, (_, i) => ({ ...artifacts()[0], id: `other_${i}`, botId: 'other', botName: 'Other bot' }))];
    return route.fulfill({ json: { artifacts: files.slice(offset, offset + 60), total: files.length } });
  });
  await page.route('**/api/bots/*/setup', route => route.fulfill({ status: 404, json: { error: 'No setup' } }));
  for (const total of [19, 1, 0, 125]) await check(`artifact summary uses the scoped total of ${total}`, async () => {
    count = total; await page.goto('about:blank'); await tab('Artifacts');
    const label = total ? `${total} ${total === 1 ? 'artifact' : 'artifacts'} from this bot` : 'No artifacts from this bot yet';
    await details.getByText(label, { exact: true }).waitFor();
    await details.getByRole('button').filter({ hasText: label }).click();
    await details.locator('.artifact-results-bar').getByText(`${total} ${total === 1 ? 'artifact' : 'artifacts'} from this bot`, { exact: true }).waitFor();
    assert.equal(await details.locator('.artifact-card').count(), total);
  });
  await check('saved setup has section context and the global library includes other bots', async () => {
    count = 19; await page.goto('about:blank'); await tab('Artifacts');
    await details.getByRole('heading', { name: 'Saved setup', exact: true }).waitFor();
    await details.getByText('Configuration and connection notes for this bot.', { exact: true }).waitFor();
    await page.screenshot({ path: `${evidence}/artifacts-scoped.png` });
    await page.goto(`${server.base}/#reports`);
    await page.locator('.artifact-results-bar').getByText('53 artifacts in your library', { exact: true }).waitFor();
  });
  await page.unroute('**/api/bots/*/setup');
  let reads = 0;
  await page.route(/\/api\/learning\/bots\/[^/]+\/history(?:\?.*)?$/, route => route.fulfill({ json: { entries: [], through: ++reads, latestVersion: reads, nextBefore: null, coverage: 'Fixture history' } }));
  for (const width of [1280, 390]) await check(`history refresh is a compact secondary action at ${width}px and still fetches`, async () => {
    await page.setViewportSize({ width, height: 900 }); await page.goto('about:blank'); await tab('Setup');
    await page.getByRole('tab', { name: 'History', exact: true }).click();
    const history = page.getByRole('region', { name: 'Bot change history' });
    const button = history.getByRole('button', { name: 'Refresh history', exact: true });
    await button.waitFor();
    const box = await button.boundingBox(), parent = await history.boundingBox();
    assert.ok(box.width < parent.width * 0.8 && box.width < 240, `button ${box.width}, section ${parent.width}`);
    assert.doesNotMatch(await button.getAttribute('class'), /cfg-btn--primary/);
    assert.match(await button.getAttribute('class'), /cfg-btn--secondary/);
    const before = reads; const refreshed = page.waitForResponse(r => /\/history(?:\?|$)/.test(r.url())); await button.click(); await refreshed;
    assert.ok(reads > before);
    await page.screenshot({ path: `${evidence}/history-${width}.png` });
  });
  await check('native search result links are clickable and redacted for both providers after reload', async () => {
    await context.request.patch(`${server.base}/api/account/preferences`, { data: { showFullToolDetails: true } });
    await page.setViewportSize({ width: 1280, height: 900 }); await page.goto(`${server.base}/#bot/${botId}`); await page.reload();
    const searches = page.locator('.step').filter({ has: page.locator('.step__label', { hasText: 'Searching the web' }) });
    for (const [i, pathname] of [[0, '/source'], [1, '/codex']]) {
      const result = searches.nth(i).getByLabel('Result', { exact: true });
      const link = result.getByRole('link'); await link.waitFor();
      const href = await link.getAttribute('href'); assert.equal(new URL(href).pathname, pathname);
      assert.doesNotMatch(href, /synthetic-secret/);
      assert.equal(await link.getAttribute('target'), '_blank'); assert.match(await link.getAttribute('rel'), /noopener/);
      assert.match(await result.innerText(), /\[redacted\]/);
    }
    await page.screenshot({ path: `${evidence}/source-links.png` });
  });
  await check('assistant markdown preserves normal contact links and blocks dangerous schemes', async () => {
    await page.route('**/api/bots/*/rows*', async route => {
      const response = await route.fetch(); const json = await response.json();
      for (const row of json.rows ?? []) if (row.body.type === 'message' && row.body.role === 'assistant') row.body.text = '[Bloomberg](https://example.test/markets) [Unsafe](javascript:alert) [FTP](ftp://example.test/file) [Mail](mailto:test@example.test) [File](file:///tmp/test) [Credentials](https://user:password@example.test/private) [Telephone](tel:+15555550123) [Data](data:text/html,hello) [VB](vbscript:alert)';
      await route.fulfill({ json });
    });
    await page.reload();
    const markdown = page.locator('.bubble .md').last();
    const source = markdown.getByRole('link', { name: 'Bloomberg', exact: true }); await source.waitFor();
    assert.equal(await source.getAttribute('href'), 'https://example.test/markets');
    assert.equal(await source.getAttribute('target'), '_blank'); assert.match(await source.getAttribute('rel'), /noopener/);
    const mail = markdown.getByRole('link', { name: 'Mail', exact: true });
    assert.equal(await mail.getAttribute('href'), 'mailto:test@example.test');
    assert.equal(await markdown.locator('a').count(), 2, 'HTTP and mailto retain the base renderer behavior; tel was not allowed on base');
  });
} finally { await browser.close(); await server.close(); }
console.log(`${passed} passed, ${failures.length} failed`);
assert.deepEqual(failures, []);
