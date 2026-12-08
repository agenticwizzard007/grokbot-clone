import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
const root = process.env.MODEL_LABEL_TEST_ROOT || process.cwd();
const server = await layoutServer({ root, seed: path.join(root, 'tests/fixtures/native-search-results.seed.mts') });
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
  let draftRouting = false, responseDelay = 0, failCheck = false, billing = null;
  const waitForLabel = text => page.waitForFunction(text => document.querySelector('.model-picker__current')?.textContent?.replace(/\s+/g, ' ').trim() === text, text);
  await page.route('**/api/models', route => route.fulfill({ json: { provider: 'claude-cli', billing: 'plan', access: 'ready', models: [opus, sol], defaultModel: opus.id, favourites: [opus.id], plans: [{ provider: 'codex', models: [sol], defaultModel: sol.id }], canFast: false } }));
  await page.route(/\/api\/cli(?:\?.*)?$/,  route => route.fulfill({ json: { selected: effective.provider === 'openrouter' ? null : 'claude', runtime: 'server', serverLoginAvailable: true, connected: true, providers: { claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: true, authenticated: true, subscription: true } } } }));
  await page.route('**/api/providers/openrouter', route => route.fulfill({ json: { active: effective.provider === 'openrouter', selected: true, provider: 'claude-cli', model: 'openai/gpt-5.5', defaultModel: 'claude/default' } }));
  const defaultRoute = /\/api\/(?:bots\/[^/]+\/model-default|models\/default)(?:\?.*)?$/;
  await page.route(defaultRoute, async route => {
    const draft = new URL(route.request().url()).searchParams.get('model');
    const json = draftRouting ? draft?.startsWith('codex/') ? { provider: 'codex-cli', id: sol.id, name: sol.name } : { provider: 'claude-cli', id: opus.id, name: opus.name } : effective;
    const fail = failCheck;
    await new Promise(resolve => setTimeout(resolve, responseDelay));
    await route.fulfill({ status: fail ? 503 : 200, json: fail ? { error: 'Test provider check failed' } : json });
  });
  await page.route('**/api/bots/*/binding', route => route.fulfill({ json: billing ? { enabled: true, billing, options: [], runsOn: { billing: billing === 'api' ? 'api' : 'plan', plan: billing === 'plan_codex' ? 'codex' : null }, detail: '', blocked: null } : { enabled: false } }));
  for (const [provider, id, name, expected] of [
    ['codex-cli', sol.id, sol.name, 'Default · GPT-6.1-Sol'],
    ['claude-cli', opus.id, opus.name, 'Default · Opus'],
    ['openrouter', 'openai/gpt-5.5', 'openai/gpt-5.5', 'Default · GPT 5.5'],
  ]) await check(`${provider} default model label`, async () => {
    effective = { provider, id, name };
    await page.goto('about:blank');
    await page.goto(`${server.base}/#bot/${server.fixture.bot.id}/settings/general`);
    const picker = page.getByRole('button', { name: /^Bot model:/ });
    await waitForLabel(expected);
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
    await waitForLabel('GPT-6.1-Sol');
    assert.match(await picker.innerText(), /GPT-6.1-Sol/);
    await picker.click();
    await page.getByRole('option', { name: /^Opus/ }).click();
    await waitForLabel('Opus');
    assert.equal((await picker.locator('.model-picker__current').innerText()).trim(), 'Opus');
    await picker.click();
    assert.equal(await page.getByRole('option', { name: /^Opus/ }).getAttribute('aria-selected'), 'true');
    await page.getByRole('option', { name: /^Default/ }).click();
    await waitForLabel('Default · Opus');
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
    await waitForLabel('Default · GPT-6.1-Sol');
    assert.equal((await picker.locator('.model-picker__current').innerText()).replace(/\s+/g, ' ').trim(), 'Default · GPT-6.1-Sol');
    await picker.click();
    assert.equal(await page.getByRole('option', { name: /^Default/ }).getAttribute('aria-selected'), 'true');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    effective = { provider: 'openrouter', id: 'openai/gpt-5.5', name: 'openai/gpt-5.5' };
    await page.goto('about:blank');
    await page.goto(`${server.base}/#bot/${server.fixture.bot.id}/settings/general`);
    await waitForLabel('Default · GPT 5.5');
    assert.equal((await picker.locator('.model-picker__current').innerText()).replace(/\s+/g, ' ').trim(), 'Default · GPT 5.5');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  });
  const openField = async surface => {
    await page.goto('about:blank');
    await page.goto(`${server.base}/#bot/${server.fixture.bot.id}${surface === 'settings' ? '/settings/general' : ''}`);
    if (surface === 'create') {
      await page.getByRole('button', { name: 'Create a Bot', exact: true }).click();
      await page.locator('.create-bot__advanced > summary').click();
    }
    const picker = page.getByRole('button', { name: /^Bot model:/ });
    await picker.waitFor();
    return picker;
  };
  for (const surface of ['settings', 'create']) {
    await check(`${surface}: focus and confirmed label survive a 300 ms provider check`, async () => {
      draftRouting = true; responseDelay = 0; failCheck = false; billing = null;
      const picker = await openField(surface);
      await waitForLabel(surface === 'settings' ? 'GPT-6.1-Sol' : 'Default · Opus');
      const previousLabel = await picker.locator('.model-picker__current').innerText();
      const originalButton = await picker.elementHandle();
      await picker.click();
      responseDelay = 300;
      const response = page.waitForResponse(r => defaultRoute.test(r.url()));
      // Exercise keyboard selection and the trigger's focus restoration.
      const option = page.getByRole('option', { name: surface === 'settings' ? /^Opus/ : /^GPT-6.1-Sol/ });
      await option.focus(); await option.press('Enter');
      assert.equal(await picker.evaluate(el => el === document.activeElement), true, 'focus stays on Bot model while pending');
      assert.equal(await picker.locator('.model-picker__current').innerText(), previousLabel, 'last confirmed label stays visible');
      assert.equal(await picker.isEnabled(), true);
      await response;
      await waitForLabel(surface === 'settings' ? 'Opus' : 'GPT-6.1-Sol');
      assert.equal(await originalButton.evaluate(el => el.isConnected && el === document.activeElement), true, 'the same focused button survives the provider change');
      await page.screenshot({ path: `${evidence}/${surface}-focused-picker.png` });
    });
    await check(`${surface}: another pick is accepted during a pending check and stale replies are ignored`, async () => {
      responseDelay = 0; failCheck = false; draftRouting = true;
      const picker = await openField(surface);
      await waitForLabel(surface === 'settings' ? 'GPT-6.1-Sol' : 'Default · Opus');
      await picker.click(); responseDelay = 1000;
      const firstRequest = page.waitForRequest(r => defaultRoute.test(r.url()));
      await page.getByRole('option', { name: surface === 'settings' ? /^Opus/ : /^GPT-6.1-Sol/ }).click();
      await firstRequest;
      assert.equal(await picker.isEnabled(), true, 'the pending check must not lock the picker');
      await picker.click({ timeout: 500 }); responseDelay = 0;
      const secondResponse = page.waitForResponse(r => defaultRoute.test(r.url()));
      await page.getByRole('option', { name: /^Default/ }).click();
      await secondResponse; await waitForLabel('Default · Opus');
      await page.waitForTimeout(1100);
      assert.equal((await picker.locator('.model-picker__current').innerText()).replace(/\s+/g, ' ').trim(), 'Default · Opus');
      assert.equal(await picker.evaluate(el => el === document.activeElement), true);
    });
    await check(`${surface}: a failed check uses local routing and permits picks and retry`, async () => {
      responseDelay = 0; failCheck = false; draftRouting = true;
      const picker = await openField(surface);
      await waitForLabel(surface === 'settings' ? 'GPT-6.1-Sol' : 'Default · Opus');
      await picker.click(); failCheck = true;
      await page.getByRole('option', { name: surface === 'settings' ? /^Opus/ : /^GPT-6.1-Sol/ }).click();
      await page.getByRole('button', { name: 'Retry provider status' }).waitFor();
      await waitForLabel(surface === 'settings' ? 'Opus' : 'GPT-6.1-Sol');
      assert.equal(await picker.isEnabled(), true, 'failed checks must not lock the picker');
      assert.equal(await picker.evaluate(el => el === document.activeElement), true);
      await picker.click();
      await page.getByRole('option', { name: /^Default/ }).click();
      await waitForLabel('Default · Opus');
      failCheck = false; responseDelay = 300;
      await page.getByRole('button', { name: 'Retry provider status' }).click();
      assert.equal(await picker.isEnabled(), true, 'retry must not lock the picker');
      await picker.click();
      await page.getByRole('option', { name: /^GPT-6.1-Sol/ }).click();
      await waitForLabel('GPT-6.1-Sol');
      assert.equal(await page.getByRole('button', { name: 'Retry provider status' }).count(), 0);
    });
    await check(`${surface}: initial provider failure still allows a model pick`, async () => {
      responseDelay = 0; failCheck = true; draftRouting = true;
      const picker = await openField(surface);
      await page.getByRole('button', { name: 'Retry provider status' }).waitFor();
      assert.equal(await picker.isEnabled(), true);
      await picker.click(); await page.getByRole('option', { name: /^GPT-6.1-Sol/ }).click();
      await waitForLabel('GPT-6.1-Sol');
      assert.equal(await picker.evaluate(el => el === document.activeElement), true);
    });
  }
  for (const pinned of ['plan_codex', 'api']) await check(`${pinned}: failed check respects the Bot billing override`, async () => {
    billing = pinned; draftRouting = false; failCheck = false; responseDelay = 0;
    effective = pinned === 'api' ? { provider: 'openrouter', id: 'openai/gpt-5.5', name: 'openai/gpt-5.5' } : { provider: 'codex-cli', id: sol.id, name: sol.name };
    const picker = await openField('settings');
    await waitForLabel(pinned === 'api' ? 'Default · GPT 5.5' : 'GPT-6.1-Sol');
    await picker.click(); failCheck = true;
    await page.getByRole('option', { name: /^Opus/ }).click();
    await page.getByRole('button', { name: 'Retry provider status' }).waitFor();
    await waitForLabel(pinned === 'api' ? 'Default · GPT 5.5' : 'Default · GPT-6.1-Sol');
    assert.equal(await picker.isEnabled(), true);
  });
  for (const pinned of ['plan_codex', 'api']) await check(`${pinned}: initial failure respects billing without a previous server label`, async () => {
    billing = pinned; failCheck = true; responseDelay = 0;
    // The account uses Claude; the selected personal API is not the account's active provider.
    effective = { provider: 'claude-cli', id: opus.id, name: opus.name };
    const picker = await openField('settings');
    await page.getByRole('button', { name: 'Retry provider status' }).waitFor();
    await waitForLabel(pinned === 'api' ? 'Default · GPT 5.5' : 'GPT-6.1-Sol');
    await picker.click(); await page.getByRole('option', { name: /^Opus/ }).click();
    await waitForLabel(pinned === 'api' ? 'Default · GPT 5.5' : 'Default · GPT-6.1-Sol');
    assert.equal(await picker.isEnabled(), true);
  });
  failCheck = false; responseDelay = 0;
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
