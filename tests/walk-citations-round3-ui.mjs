import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';
import { nativeSearchObserver } from '../companion/cli-bridge.mjs';
import { layoutServer } from './layout-fixture.mjs';

const server = await layoutServer({ seed: path.resolve('tests/fixtures/native-search-results.seed.mts') });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
const page = await context.newPage(); page.setDefaultTimeout(5000);
const botId = server.fixture.bot.id, mercury = 'https://en.wikipedia.org/wiki/Mercury_(planet)';
let passed = 0; const failures = [];
const check = async (name, run) => { try { await run(); passed++; console.log(`PASS ${name}`); } catch (error) { failures.push(name); console.error(`FAIL ${name}: ${error.stack}`); } };
try {
  for (const provider of ['codex', 'claude']) await check(`${provider}: unchanged reply formatting and bare URLs render as safe links`, async () => {
    const results = [{ title: 'Example', url: 'https://example.com/bold' }];
    const observe = nativeSearchObserver(provider, () => {});
    if (provider === 'codex') observe({ type: 'item.completed', item: { type: 'web_search', id: 'search', results } });
    else {
      observe({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', id: 'search', input: { query: 'fixture' } }] } });
      observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'search', content: results }] } });
    }
    const text = JSON.parse(observe.citeReply(JSON.stringify({ text: `**https://example.com/bold**\n\n~~https://example.com/strike~~\n\nBare: https://example.com/bare.\n\n[Wikipedia](${mercury})`, tool_calls: [] }))).text;
    await page.route('**/api/bots/*/rows*', async route => {
      const response = await route.fetch(); const json = await response.json();
      for (const row of json.rows ?? []) if (row.body.type === 'message' && row.body.role === 'assistant') row.body.text = text;
      await route.fulfill({ json });
    });
    await page.goto(`${server.base}/#bot/${botId}`); await page.reload();
    const markdown = page.locator('.bubble .md').last();
    await markdown.locator('a').first().waitFor();
    assert.equal(await markdown.locator('strong a').getAttribute('href'), 'https://example.com/bold');
    assert.equal(await markdown.locator('del a').getAttribute('href'), 'https://example.com/strike');
    const bare = markdown.locator('a[href="https://example.com/bare"]');
    assert.equal(await bare.count(), 1, 'GFM autolinks a bare URL without rewriting model text');
    assert.equal(await markdown.getByRole('link', { name: 'Wikipedia' }).getAttribute('href'), mercury);
    assert.equal(await markdown.locator('a').count(), 4);
    for (const link of await markdown.locator('a').all()) {
      assert.equal(await link.getAttribute('target'), '_blank');
      assert.match(await link.getAttribute('rel'), /noopener/);
    }
    assert.doesNotMatch(await markdown.innerText(), /Sources:/);
    await page.unroute('**/api/bots/*/rows*');
  });
  await page.unroute('**/api/bots/*/rows*');
  await check('JSON search RESULT links keep Wikipedia parentheses and preserve the copied result', async () => {
    await context.request.patch(`${server.base}/api/account/preferences`, { data: { showFullToolDetails: true } });
    await page.route(/\/api\/(?:bots\/[^/]+\/)?activity\?/, async route => {
      const response = await route.fetch(); const json = await response.json();
      for (const event of json.events ?? []) if (event.tool === 'web_search') event.result = JSON.stringify({ url: mercury });
      await route.fulfill({ json });
    });
    await page.reload();
    const searches = page.locator('.step').filter({ has: page.locator('.step__label', { hasText: 'Searching the web' }) });
    for (const index of [0, 1]) {
      const result = searches.nth(index).getByLabel('Result', { exact: true });
      await result.getByRole('link').waitFor();
      assert.equal(await result.getByRole('link').getAttribute('href'), mercury);
      assert.deepEqual(JSON.parse(await result.innerText()), { url: mercury });
      await searches.nth(index).getByRole('button', { name: 'Copy result', exact: true }).click();
      assert.deepEqual(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())), { url: mercury });
    }
    await page.unroute(/\/api\/(?:bots\/[^/]+\/)?activity\?/);
  });
  await page.route('**/api/deliverables/library*', route => {
    const scoped = new URL(route.request().url()).searchParams.get('botId') === botId;
    const artifacts = Array.from({ length: scoped ? 3 : 5 }, (_, i) => ({ id: `fixture_${i}`, botId: i < 3 ? botId : 'other', botName: i < 3 ? 'Quinn' : 'Other', filename: `report-${i}.md`, mimeType: 'text/markdown', size: 10, createdAt: Date.now(), role: 'owner', memberCount: 0, commentCount: 0 }));
    return route.fulfill({ json: { artifacts, total: artifacts.length } });
  });
  for (const scoped of [true, false]) await check(`${scoped ? 'bot' : 'global'} library search uses natural count wording`, async () => {
    await page.goto('about:blank'); await page.goto(`${server.base}/${scoped ? `#bot/${botId}` : '#reports'}`);
    let library = page.locator('.artifact-library');
    if (scoped) {
      const details = page.getByRole('complementary', { name: 'Conversation details' });
      if (!await details.isVisible()) await page.getByRole('button', { name: 'Show details', exact: true }).click();
      await details.getByRole('button', { name: 'Artifacts', exact: true }).click();
      await details.getByRole('button').filter({ hasText: '3 artifacts from this bot' }).click();
      library = details.locator('.artifact-library');
    }
    const count = library.locator('.artifact-results-bar [role="status"]');
    await count.getByText(scoped ? '3 artifacts from this bot' : '5 artifacts in your library', { exact: true }).waitFor();
    for (const [query, expected] of [['report-1', '1 artifact'], ['missing', '0 artifacts'], ['report', scoped ? '3 artifacts' : '5 artifacts']]) {
      await library.getByRole('textbox', { name: 'Search artifacts' }).fill(query);
      await count.getByText(`${expected} found${scoped ? ' from this bot' : ''}`, { exact: true }).waitFor();
    }
    await library.getByRole('button', { name: 'Clear search', exact: true }).click();
    await count.getByText(scoped ? '3 artifacts from this bot' : '5 artifacts in your library', { exact: true }).waitFor();
  });
} finally { await browser.close(); await server.close(); }
console.log(`${passed} passed, ${failures.length} failed`);
assert.deepEqual(failures, []);
