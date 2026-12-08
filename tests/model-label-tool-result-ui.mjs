import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
const server = await layoutServer({ seed: 'tests/fixtures/native-search-results.seed.mts' });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [];
let passed = 0;
const evidence = '.context/lcb-model-label-tool-result';
await fs.mkdir(evidence, { recursive: true });
const check = async (name, run) => { try { await run(); passed++; console.log(`PASS ${name}`); } catch (error) { failures.push({ name, error: error.message }); console.error(`FAIL ${name}: ${error.message}`); } };
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
  await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
  const page = await context.newPage(); page.setDefaultTimeout(10000);
  const model = (id, name) => ({ id, name, short: name, author: id.startsWith('codex/') ? 'openai' : 'anthropic', vision: true, efforts: ['low', 'high'], defaultEffort: 'low', billing: 'plan' });
  const opus = model('claude/opus', 'Opus'), sol = model('codex/gpt-6.1-sol', 'GPT-6.1-Sol');
  let effective = { provider: 'codex-cli', id: sol.id, name: sol.name };
  let draftRouting = false;
  await page.route('**/api/models', route => route.fulfill({ json: { provider: 'claude-cli', billing: 'plan', access: 'ready', models: [opus], defaultModel: opus.id, favourites: [opus.id], plans: [{ provider: 'codex', models: [sol], defaultModel: sol.id }], canFast: false } }));
  await page.route(/\/api\/cli(?:\?.*)?$/,  route => route.fulfill({ json: { selected: effective.provider === 'openrouter' ? null : 'claude', runtime: 'server', serverLoginAvailable: true, connected: true, providers: { claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: true, authenticated: true, subscription: true } } } }));
  await page.route('**/api/providers/openrouter', route => route.fulfill({ json: { active: true, model: 'openai/gpt-5.5', defaultModel: 'openai/gpt-5.5' } }));
  await page.route(/\/api\/bots\/[^/]+\/model-default(?:\?.*)?$/, route => {
    const draft = new URL(route.request().url()).searchParams.get('model');
    return route.fulfill({ json: draftRouting && draft !== null && !draft.startsWith('codex/') ? { provider: 'claude-cli', id: opus.id, name: opus.name } : effective });
  });
  await page.route('**/api/bots/*/binding', route => route.fulfill({ json: { enabled: false } }));
  for (const [provider, id, name, expected] of [
    ['codex-cli', sol.id, sol.name, 'Default · GPT-6.1-Sol'],
    ['claude-cli', opus.id, opus.name, 'Default · Opus'],
    ['openrouter', 'openai/gpt-5.5', 'openai/gpt-5.5', 'Default · GPT 5.5'],
  ]) await check(`${provider} default model label`, async () => {
    effective = { provider, id, name };
    await page.goto('about:blank');
    await page.goto(`${server.base}/#bot/${server.fixture.bot.id}/settings/general`);
    const picker = page.getByRole('button', { name: /^Bot model:/ });
    await picker.locator('.model-picker__current').waitFor();
    await page.screenshot({ path: `${evidence}/${provider}-settings.png` });
    assert.equal((await picker.locator('.model-picker__current').innerText()).replace(/\s+/g, ' ').trim(), expected);
    await picker.click();
    const defaultRow = page.getByRole('option', { name: /^Default/ });
    assert.match((await defaultRow.innerText()).replace(/\s+/g, ' '), new RegExp(expected.split(' · ')[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
  await check('unsaved Opus pick replaces a saved Codex model and stays selected', async () => {
    draftRouting = true;
    effective = { provider: 'codex-cli', id: sol.id, name: sol.name };
    // The saved bot runs on the other connected plan; changing the draft must use the account's Claude plan.
    await page.route('**/api/bots', async route => {
      const response = await route.fetch(); const body = await response.json();
      body.bots = body.bots.map(bot => bot.id === server.fixture.bot.id ? { ...bot, model: sol.id } : bot);
      await route.fulfill({ json: body });
    });
    await page.goto('about:blank');
    await page.goto(`${server.base}/#bot/${server.fixture.bot.id}/settings/general`);
    const picker = page.getByRole('button', { name: /^Bot model:/ });
    await picker.locator('.model-picker__current').waitFor();
    assert.match(await picker.innerText(), /GPT-6.1-Sol/);
    await picker.click();
    await page.getByRole('option', { name: /^Opus/ }).click();
    await picker.locator('.model-picker__current').waitFor();
    assert.equal((await picker.locator('.model-picker__current').innerText()).trim(), 'Opus');
    await picker.click();
    assert.equal(await page.getByRole('option', { name: /^Opus/ }).getAttribute('aria-selected'), 'true');
    await page.getByRole('option', { name: /^Default/ }).click();
    await picker.locator('.model-picker__current').waitFor();
    assert.equal((await picker.locator('.model-picker__current').innerText()).replace(/\s+/g, ' ').trim(), 'Default · Opus');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    draftRouting = false;
  });
  await check('pinned Codex and API bindings retain their effective defaults for cross-plan drafts', async () => {
    const picker = page.getByRole('button', { name: /^Bot model:/ });
    effective = { provider: 'codex-cli', id: sol.id, name: sol.name };
    await page.goto('about:blank');
    await page.goto(`${server.base}/#bot/${server.fixture.bot.id}/settings/general`);
    await picker.locator('.model-picker__current').waitFor(); await picker.click();
    await page.getByRole('option', { name: /^Opus/ }).click();
    await picker.locator('.model-picker__current').waitFor();
    assert.equal((await picker.locator('.model-picker__current').innerText()).replace(/\s+/g, ' ').trim(), 'Default · GPT-6.1-Sol');
    await picker.click();
    assert.equal(await page.getByRole('option', { name: /^Default/ }).getAttribute('aria-selected'), 'true');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    effective = { provider: 'openrouter', id: 'openai/gpt-5.5', name: 'openai/gpt-5.5' };
    await page.goto('about:blank');
    await page.goto(`${server.base}/#bot/${server.fixture.bot.id}/settings/general`);
    await picker.locator('.model-picker__current').waitFor();
    assert.equal((await picker.locator('.model-picker__current').innerText()).replace(/\s+/g, ' ').trim(), 'Default · GPT 5.5');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  });
  await check('native search and read-page results render and copy redacted after reload', async () => {
    await context.request.patch(`${server.base}/api/account/preferences`, { data: { showFullToolDetails: true } });
    await page.goto(`${server.base}/#bot/${server.fixture.bot.id}`); await page.reload();
    await page.locator('.tool-detail[open]').first().waitFor();
    const search = page.locator('.step').filter({ has: page.locator('.step__label', { hasText: 'Searching the web' }) }).first();
    await search.getByLabel('Arguments', { exact: true }).waitFor();
    assert.match(await search.getByLabel('Result', { exact: true }).textContent(), /Found reference/);
    await search.screenshot({ path: `${evidence}/search-details.png` });
    await search.getByRole('button', { name: 'Copy result', exact: true }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /\[redacted\]/); assert.doesNotMatch(copied, /synthetic-secret/);
    const codex = page.locator('.step').filter({ has: page.locator('.step__label', { hasText: 'Searching the web' }) }).nth(1);
    assert.match(await codex.getByLabel('Result', { exact: true }).textContent(), /Codex reference/);
    assert.match(await codex.getByLabel('Result', { exact: true }).textContent(), /\[redacted\]/);
    await codex.screenshot({ path: `${evidence}/codex-search-details.png` });
    const noPayload = page.locator('.step').filter({ has: page.locator('.step__label', { hasText: 'Searching the web' }) }).nth(2);
    assert.match(await noPayload.getByLabel('Result', { exact: true }).textContent(), /provider did not return search results/i);
    const read = page.locator('.step').filter({ has: page.locator('.step__label', { hasText: 'Read reference' }) });
    assert.match(await read.getByLabel('Result', { exact: true }).textContent(), /Reference page content/);
    assert.doesNotMatch(await page.locator('.transcript').innerText(), /synthetic-secret/);
  });
  console.log(`${passed} passed, ${failures.length} failed`);
  assert.deepEqual(failures, []);
} finally { await browser.close(); await server.close(); }
