import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';
import { nativeSearchObserver } from '../companion/cli-bridge.mjs';
import { sourceUrls } from './fixtures/search-url-cases.mjs';
import { layoutServer } from './layout-fixture.mjs';

const server = await layoutServer({ seed: path.resolve('tests/fixtures/native-search-results.seed.mts') });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
const page = await context.newPage(); page.setDefaultTimeout(5000);
const botId = server.fixture.bot.id;
let text = 'Fixture reply.', passed = 0; const failures = [];
const check = async (name, run) => { try { await run(); passed++; console.log(`PASS ${name}`); } catch (error) { failures.push(name); console.error(`FAIL ${name}: ${error.stack}`); } };
const markdownHref = url => {
  const parsed = new URL(url);
  return parsed.origin + (parsed.pathname + parsed.search + parsed.hash).replace(/[()[\]\\]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
};
function cite(provider, reply, results) {
  const observe = nativeSearchObserver(provider, () => {});
  if (provider === 'codex') observe({ type: 'item.completed', item: { type: 'web_search', id: 'search', results } });
  else {
    observe({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', id: 'search', input: { query: 'fixture' } }] } });
    observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'search', content: results }] } });
  }
  return JSON.parse(observe.citeReply(JSON.stringify({ text: reply, tool_calls: [] }))).text;
}
const markdown = page.locator('.bubble .md').last();
await page.route('**/api/bots/*/rows*', async route => {
  const response = await route.fetch(); const json = await response.json();
  for (const row of json.rows ?? []) if (row.body.type === 'message' && row.body.role === 'assistant') row.body.text = text;
  await route.fulfill({ json });
});
async function render(value) {
  text = value;
  await page.goto(`${server.base}/#bot/${botId}`); await page.reload();
  await markdown.waitFor();
}
try {
  for (const provider of ['codex', 'claude']) {
    await check(`${provider}: the shared URL matrix renders full chat links without duplicate sources`, async () => {
      const results = sourceUrls.map(([title, url]) => ({ title, url }));
      const reply = results.map(({ title, url }) => `[${title}](${markdownHref(url)})`).join('\n\n');
      await render(cite(provider, reply, results));
      for (const { title, url } of results) {
        const link = markdown.getByRole('link', { name: title, exact: true });
        assert.equal(await link.getAttribute('href'), markdownHref(url));
        assert.equal(await link.getAttribute('target'), '_blank');
        assert.match(await link.getAttribute('rel'), /noopener/);
      }
      assert.equal(await markdown.locator('a').count(), results.length);
      assert.doesNotMatch(await markdown.innerText(), /Sources:/);
    });
    await check(`${provider}: code-only URLs get clickable sources outside code`, async () => {
      const url = 'https://example.test/code';
      for (const reply of [`\`${url}\``, `\`\`\`text\n${url}\n\`\`\``, `~~~text\n${url}\n~~~`]) {
        await render(cite(provider, reply, [{ title: 'Map', url }]));
        await markdown.getByRole('link', { name: 'Map', exact: true }).waitFor();
        assert.equal(await markdown.getByRole('link', { name: 'Map', exact: true }).getAttribute('href'), url);
        assert.equal(await markdown.locator('code a').count(), 0);
        assert.equal(await markdown.locator('code').innerText(), reply.startsWith('`') && !reply.startsWith('```') ? url : url + '\n');
        assert.equal(await markdown.locator('a').count(), 1);
      }
    });
  }
  await check('RESULT links preserve the shared URL matrix and exact clipboard text for both providers', async () => {
    await context.request.patch(`${server.base}/api/account/preferences`, { data: { showFullToolDetails: true } });
    const result = JSON.stringify(sourceUrls.map(([title, url]) => ({ title, url })));
    await page.route(/\/api\/(?:bots\/[^/]+\/)?activity\?/, async route => {
      const response = await route.fetch(); const json = await response.json();
      for (const event of json.events ?? []) if (event.tool === 'web_search') event.result = result;
      await route.fulfill({ json });
    });
    await page.reload();
    const searches = page.locator('.step').filter({ has: page.locator('.step__label', { hasText: 'Searching the web' }) });
    for (const index of [0, 1]) {
      const block = searches.nth(index).getByLabel('Result', { exact: true });
      await block.getByRole('link').first().waitFor();
      assert.deepEqual(await block.locator('a').evaluateAll(links => links.map(link => link.href)), sourceUrls.map(([, url]) => new URL(url).href));
      assert.deepEqual(JSON.parse(await block.innerText()), JSON.parse(result));
      await searches.nth(index).getByRole('button', { name: 'Copy result', exact: true }).click();
      assert.deepEqual(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())), JSON.parse(result));
    }
  });
  await check('normal Markdown restores relative links and still blocks dangerous targets', async () => {
    const safe = [['Relative', 'report.html'], ['Dot', './x'], ['Parent', '../x'], ['Protocol', '//example.com/x'], ['Root', '/x'], ['Query', '?view=1'], ['Fragment', '#section'], ['Mail', 'mailto:test@example.com']];
    const blocked = [['JavaScript', 'javascript:alert'], ['Data', 'data:text/html,hello'], ['VB', 'vbscript:alert'], ['File', 'file:///tmp/file'], ['Credentials', 'https://user:secret@example.com/x'], ['Relative credentials', '//user:secret@example.com/x']];
    await render([...safe, ...blocked].map(([label, url]) => `[${label}](${url})`).join(' '));
    for (const [label, url] of safe) assert.equal(await markdown.getByRole('link', { name: label, exact: true }).getAttribute('href'), url);
    for (const [label] of blocked) assert.equal(await markdown.getByRole('link', { name: label, exact: true }).count(), 0);
    assert.equal(await markdown.locator('a').count(), safe.length);
  });
} finally { await browser.close(); await server.close(); }
console.log(`${passed} passed, ${failures.length} failed`);
assert.deepEqual(failures, []);
