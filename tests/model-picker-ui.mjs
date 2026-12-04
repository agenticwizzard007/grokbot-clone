// MP (t177u, t178u, t183u) and MP2 (picker v2): exact model picker with collapsed provider groups and exact
// per-model effort labels, bounded loading with Retry, per-agent selection, and the shared text input
// behaviour (no blue focus box, typing pulse, keyboard cue). Local fixture app only: the seeded test account
// and test Bots; /api/models and /api/cli are answered from the trimmed output of `codex debug models --bundled`
// and a Claude Code initialize catalog fixture. No live service or real data.
// Run: node --import tsx tests/model-picker-ui.mjs   (MP_SHOTS=1 also writes docs/design/model-picker-v2/built/*.png)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
import { parseCodexModels } from '../server/src/cli/codex-models.ts';
import { normalizeModelEfforts } from '../server/src/lib/model-efforts.ts';
import { claudeCatalogModels, resolveClaudeDefault } from '../companion/cli-bridge.mjs';
import { exactModelName } from '../web/src/lib/models.ts';

const evidence = path.resolve('.context/model-picker'); fs.mkdirSync(evidence, { recursive: true });
const docs = path.resolve('docs/design/model-picker-v2/built'); fs.mkdirSync(docs, { recursive: true });
const shots = process.env.MP_SHOTS === '1';
const shot = async (target, name, animations = 'disabled') => {
  await target.screenshot({ path: path.join(evidence, name), animations, caret: 'initial' });
  if (shots) fs.copyFileSync(path.join(evidence, name), path.join(docs, name));
};

const bundled = JSON.parse(fs.readFileSync(new URL('./fixtures/codex-models-bundled.json', import.meta.url), 'utf8'));
const codex = parseCodexModels(bundled);
const planRow = (provider, m) => normalizeModelEfforts({ ...m, ...(m.fast || m.fastTier ? { fast: true } : {}), short: m.name, author: provider === 'codex' ? 'openai' : 'anthropic', reasoning: m.efforts.length > 0, context: 0, price: null, billing: 'plan' });
const codexModels = codex.models.map(m => planRow('codex', m));
// Claude rows go through the bridge's own mapping of the initialize catalog (supportedEffortLevels per model).
const claudeRaw = JSON.parse(fs.readFileSync(new URL('./fixtures/claude-initialize-models.json', import.meta.url), 'utf8')).models;
const claudeCatalog = resolveClaudeDefault(claudeRaw, claudeCatalogModels(claudeRaw));
const claudeModels = claudeCatalog.models.map(m => planRow('claude', m));
const catalog = () => ({ provider: 'codex-cli', billing: 'plan', canFast: true, models: codexModels, defaultModel: codex.defaultModel, plan: null,
  usage: { available: false, checkedAt: Date.now(), windows: [] }, favourites: codexModels.map(m => m.id), plans: [{ provider: 'claude', models: claudeModels, defaultModel: claudeCatalog.defaultModel }] });
const cliStatus = { selected: 'codex', runtime: 'server', serverLoginAvailable: true, connected: true, device: null,
  providers: { codex: { installed: true, authenticated: true, subscription: true }, claude: { installed: true, authenticated: true, subscription: true } } };

// Colors: rgb(a) and color(srgb ...) from computed styles. Blue = blue channel clearly above red and green.
function colorsIn(value) {
  const out = [];
  for (const m of value.matchAll(/rgba?\(([^)]+)\)/g)) { const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); out.push([r, g, b, a]); }
  for (const m of value.matchAll(/color\(srgb ([^)]+)\)/g)) { const [r, g, b, a = 1] = m[1].split(/[\s/]+/).filter(Boolean).map(Number); out.push([r * 255, g * 255, b * 255, a]); }
  return out;
}
const isBlue = ([r, g, b, a]) => a > 0.05 && b - Math.max(r, g) > 40;
/** The focused field and its wrappers: no blue outline, ring or border. */
async function assertNoBlueFocus(page, locator, label) {
  const styles = await locator.evaluate(el => {
    const out = [];
    for (let node = el, depth = 0; node && depth < 4; node = node.parentElement, depth++) {
      const s = getComputedStyle(node);
      out.push({ tag: node.tagName, cls: String(node.className), outline: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 ? s.outlineColor : '', shadow: s.boxShadow === 'none' ? '' : s.boxShadow,
        border: ['Top', 'Right', 'Bottom', 'Left'].filter(side => parseFloat(s[`border${side}Width`]) > 0).map(side => s[`border${side}Color`]).join(' ') });
    }
    return out;
  });
  for (const s of styles) for (const [kind, value] of [['outline', s.outline], ['box-shadow', s.shadow], ['border', s.border]]) {
    assert.ok(!colorsIn(value).some(isBlue), `${label}: blue ${kind} on ${s.tag}.${s.cls}: ${value}`);
  }
  return styles;
}

async function expectSaved(saves, check) {
  for (let i = 0; i < 50; i++) { if (saves.length && check(saves.at(-1))) return; await new Promise(r => setTimeout(r, 100)); }
  assert.fail(`favourites not saved as expected: ${JSON.stringify(saves.at(-1))}`);
}

const server = await layoutServer({ root: path.resolve('.') });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const report = [];
try {
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, reducedMotion: 'reduce', colorScheme: theme });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(theme => { if (location.origin === 'null') return; localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.sidebarCollapsed', '0'); localStorage.setItem('swarm.detailsOpen', '0'); }, theme);
    let modelsState = 'ok';
    await context.route('**/api/models', route => {
      if (modelsState === 'hang') return; // never answered: only the client deadline ends it
      return route.fulfill({ json: catalog() });
    });
    await context.route('**/api/models/favourites', route => route.fulfill({ json: { favourites: route.request().postDataJSON().ids } }));
    await context.route(/\/api\/cli(\?.*)?$/, route => route.request().method() === 'GET' ? route.fulfill({ json: cliStatus }) : route.continue());
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const { bots } = await (await context.request.get(`${server.base}/api/bots`)).json();
    const agentA = bots.find(b => b.isPrimary), agentB = bots.find(b => b.kind !== 'room' && !b.isPrimary);
    // Start both test agents on the implicit plan default.
    for (const bot of [agentA, agentB]) assert.equal((await context.request.patch(`${server.base}/api/bots/${bot.id}`, { data: { model: null, effort: 'medium', fast: false } })).status(), 200);
    const chip = page.locator('.composer .model-pill');
    const openChat = async bot => {
      await page.goto('about:blank'); await page.goto(`${server.base}/#bot/${bot.id}`);
      await chip.waitFor(); await page.evaluate(() => document.fonts.ready);
    };
    const openPicker = async () => { await chip.click(); await page.locator('.model-menu').waitFor(); };
    const closePicker = async () => { await page.keyboard.press('Escape'); await page.locator('.model-menu').waitFor({ state: 'detached' }); };
    const patched = () => page.waitForResponse(r => /\/api\/bots\/[^/]+$/.test(new URL(r.url()).pathname) && r.request().method() === 'PATCH');
    const chipText = async () => (await chip.innerText()).replace(/\s+/g, ' ').trim();

    // 1. The chip names the exact plan default and its effort, never a generic default label.
    await openChat(agentA);
    const defaultModel = codexModels[0];
    await page.waitForFunction(name => document.querySelector('.composer .model-pill__name')?.textContent === name, defaultModel.name);
    assert.match(await chipText(), new RegExp(`^${defaultModel.name}`));
    assert.doesNotMatch(await chipText(), /Default|recommended/);

    // 2. The v2 picker (docs/design/model-picker-v2): the current model on top with Effort and Fast, search,
    // providers as groups with only the current model's provider open, and one footer row.
    await openPicker();
    const menu = page.locator('.model-menu');
    const summary = menu.locator('.mm-summary');
    assert.equal(await summary.locator('.mm-summary__name').innerText(), defaultModel.name);
    assert.equal(await summary.locator('.mm-summary__plan').innerText(), 'Codex CLI');
    assert.equal(await summary.locator('.provider-icon').count(), 1, 'summary has the provider mark');
    assert.ok(await summary.locator('.mm-item--effort').isVisible(), 'Effort row in the summary');
    // An agent on the implicit plan default runs at that model's CLI default effort until one is picked.
    assert.equal(await summary.locator('.mm-item--effort .mm-item__value').innerText(), defaultModel.defaultEffort[0].toUpperCase() + defaultModel.defaultEffort.slice(1));
    assert.ok(await summary.getByRole('switch', { name: 'Fast' }).isVisible(), 'Fast toggle for a model with a Fast tier');
    const codexGroup = menu.locator('[data-mm-group="codex"]'), claudeGroup = menu.locator('[data-mm-group="claude"]');
    assert.equal(await codexGroup.locator('.mm-group-head').getAttribute('aria-expanded'), 'true', 'the current provider is expanded');
    assert.equal(await claudeGroup.locator('.mm-group-head').getAttribute('aria-expanded'), 'false', 'other providers start collapsed');
    assert.equal(await claudeGroup.locator('.mm-group-head__count').innerText(), String(claudeModels.length));
    assert.equal(await claudeGroup.locator('.mm-row').count(), 0);
    const rows = codexGroup.locator('[data-mm-order]');
    assert.equal(await rows.count(), codexModels.length, 'one row per exact Codex model');
    for (let i = 0; i < codexModels.length; i++) {
      const row = rows.nth(i);
      // A row is the mark and the exact name (plus a check when selected): no effort pill, handle or hint.
      assert.equal((await row.innerText()).trim(), codexModels[i].name);
      assert.equal(await row.locator('.provider-icon').count(), 1);
      assert.equal(await row.locator('.mm-row__grip, .mm-row__key, .mm-row__effort, kbd, .model-billing').count(), 0, 'no handle, hint or pill');
    }
    assert.equal(await menu.locator('.mm-row__effort, .mm-row__key, .mm-row__grip, kbd').count(), 0, 'no effort pills, handles or hints anywhere');
    for (const text of ['Codex CLI', 'Claude Code', 'Manage plans', 'API keys', 'Usage', 'Edit']) {
      assert.ok(await menu.getByText(text, { exact: true }).first().isVisible(), `${text} is visible`);
    }
    assert.ok(await menu.getByRole('button', { name: 'Manage API keys' }).isVisible());
    assert.ok(await menu.getByRole('searchbox', { name: 'Search models' }).isVisible());
    assert.doesNotMatch(await menu.innerText(), /Default \(recommended\)|Codex CLI default|Your plans|\bPlan\b/);
    // Complete labels: nothing clipped, menu inside the viewport.
    const clippedLabels = () => menu.evaluate(el => [...el.querySelectorAll('.mm-row__name, .mm-summary__name, .mm-summary__plan, .mm-ctl span, .mm-group-head__name, .mm-foot__link, .mm-effort-option__label, .mm-effort-option__note')].filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.textContent));
    assert.deepEqual(await clippedLabels(), []);
    const box = await menu.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, 'picker fits the viewport');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const target of await menu.locator('.mm-row__main, .mm-group-head, .mm-ctl').all()) {
      const b = await target.boundingBox(); if (b) assert.ok(b.height >= (width <= 480 ? 47.5 : 43.5), `${width <= 480 ? 48 : 44} px rows (${b.height})`);
    }
    for (const target of await menu.locator('.mm-foot__link').all()) {
      const b = await target.boundingBox(); if (b) assert.ok(b.height >= (width <= 480 ? 43.5 : 35.5), `footer hit area (${b.height})`);
    }
    await shot(page, `expanded-${width}-${theme}.png`);

    // Keyboard: arrows move through the heads and rows with a neutral ring; Home and End jump.
    await menu.getByRole('searchbox', { name: 'Search models' }).focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement?.closest('.mm-group-head') ? 'head' : document.activeElement?.className), 'head', 'ArrowDown from search reaches the first group head');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), codexModels[0].name);
    const rowRing = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return { style: s.outlineStyle, color: s.outlineColor }; });
    assert.ok(rowRing.style !== 'none' && !colorsIn(rowRing.color).some(isBlue), `neutral keyboard ring on a row: ${JSON.stringify(rowRing)}`);
    await page.keyboard.press('End');
    assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Edit');
    await page.keyboard.press('Home');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Close model picker');

    // Providers collapse and expand; the collapsed view is compact.
    await codexGroup.locator('.mm-group-head').click();
    assert.equal(await codexGroup.locator('.mm-group-head').getAttribute('aria-expanded'), 'false');
    assert.equal(await menu.locator('.mm-row').count(), 0, 'all providers collapsed');
    assert.equal(await codexGroup.locator('.mm-group-head__count').innerText(), String(codexModels.length));
    await shot(page, `collapsed-${width}-${theme}.png`);
    await codexGroup.locator('.mm-group-head').click();
    assert.equal(await rows.count(), codexModels.length);

    // The groups scroll between the pinned summary and footer: with every provider open and the list
    // scrolled to the end, the last group's head and its last model row are fully visible and uncovered.
    {
      await claudeGroup.locator('.mm-group-head').click();
      const body = menu.locator('.mm-body'), foot = menu.locator('.mm-foot');
      await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const area = await body.boundingBox(), pinned = await foot.boundingBox();
      assert.ok(area.y + area.height <= pinned.y + 0.5, 'the list ends above the footer');
      const lastGroup = menu.locator('.mm-group').last();
      for (const target of [lastGroup.locator('.mm-row').last()]) {
        const b = await target.boundingBox();
        assert.ok(b.y >= area.y - 0.5 && b.y + b.height <= area.y + area.height + 0.5, `fully visible in the list at ${width}: ${JSON.stringify(b)} in ${JSON.stringify(area)}`);
        const hit = await target.evaluate(el => { const r = el.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.bottom - 2); return !!top && el.contains(top); });
        assert.ok(hit, 'the row itself is on top at its bottom edge');
      }
      for (let i = 0; i < claudeModels.length; i++) assert.equal((await claudeGroup.locator('.mm-row').nth(i).innerText()).trim(), exactModelName(claudeModels[i]));
      assert.deepEqual(await clippedLabels(), []);
      if (width <= 760 && theme === 'light') await shot(page, `picker-390-scrolled-end.png`);
      await body.evaluate(el => { el.scrollTop = 0; });
      await claudeGroup.locator('.mm-group-head').click();
    }

    // Edit: handles and Hide or Show appear only now; hide, show and keyboard reorder are saved for the account.
    if (theme === 'light') {
      const saves = [];
      page.on('request', r => { if (r.url().endsWith('/api/models/favourites')) saves.push(r.postDataJSON().ids); });
      await menu.getByRole('button', { name: 'Edit', exact: true }).click();
      assert.equal(await rows.locator('.mm-row__grip').count(), codexModels.length, 'Edit shows the drag handles');
      const last = codexModels.at(-1);
      await menu.getByRole('button', { name: `Hide ${last.name}`, exact: true }).click();
      await page.waitForFunction(n => document.querySelectorAll('[data-mm-group="codex"] [data-mm-order]').length === n, codexModels.length - 1);
      await expectSaved(saves, ids => !ids.includes(last.id));
      await menu.getByRole('button', { name: `Show ${last.name}`, exact: true }).click();
      await expectSaved(saves, ids => ids.at(-1) === last.id);
      await rows.nth(1).locator('.mm-row__main').focus(); await page.keyboard.press('Alt+ArrowUp');
      await expectSaved(saves, ids => ids[0] === codexModels[1].id && ids[1] === codexModels[0].id);
      await rows.nth(0).locator('.mm-row__main').focus(); await page.keyboard.press('Alt+ArrowDown');
      await expectSaved(saves, ids => ids[0] === codexModels[0].id);
      await menu.getByRole('button', { name: 'Done', exact: true }).click();
      assert.equal(await menu.locator('.mm-row__grip').count(), 0, 'handles leave with Done');
    }

    // 3. Effort submenu: exactly the levels this Codex model reports, with Codex's names and descriptions.
    await menu.locator('.mm-item--effort').click();
    const options = menu.getByRole('radio');
    assert.deepEqual(await menu.locator('.mm-effort-option__label').allInnerTexts(), defaultModel.efforts.map(e => e[0].toUpperCase() + e.slice(1)));
    assert.ok(defaultModel.efforts.includes('ultra'), 'the fixture model offers Codex ultra');
    assert.equal(await menu.locator('[data-effort-level="ultra"] .mm-effort-option__label').innerText(), 'Ultra');
    assert.equal(await menu.locator('[data-effort-level="ultra"] .mm-effort-option__note').innerText(), 'Maximum reasoning with automatic task delegation');
    assert.equal(await menu.locator('[data-effort-level="xhigh"] .mm-effort-option__label').innerText(), 'Xhigh');
    assert.deepEqual(await clippedLabels(), []);
    await shot(page, `effort-codex-${width}-${theme}.png`);
    let saved = patched(); await options.filter({ hasText: /^Max/ }).click(); await saved;
    await page.waitForFunction(() => document.querySelector('.composer .model-pill__effort')?.textContent === 'Max');
    assert.equal(await chip.locator('.model-pill__name').innerText(), defaultModel.name);

    // 4. Pick another exact model by shortcut (desktop) or tap (phone); then Fast.
    const second = codexModels[1];
    if (width >= 1280) { saved = patched(); await page.keyboard.press('Alt+Digit2'); await saved; }
    else { saved = patched(); await menu.locator('.mm-row__main').filter({ hasText: second.name }).first().click(); await saved; }
    await page.waitForFunction(name => document.querySelector('.composer .model-pill__name')?.textContent === name, second.name);
    assert.equal(await chip.locator('.model-pill__effort').innerText(), 'Max', 'effort carries over to a model that supports it');
    if (await page.locator('.model-menu').count()) await closePicker();
    await openPicker(); saved = patched(); await page.getByRole('switch', { name: 'Fast' }).click(); await saved;
    await page.waitForFunction(() => !!document.querySelector('.composer .model-pill__fast'));
    await closePicker();
    // The chip is the model name and its effort label only: no Plan pill.
    assert.equal(await chip.locator('.model-billing').count(), 0, 'no Plan pill on the chip');
    assert.equal((await chip.innerText()).replace(/\s+/g, ' ').trim(), `${second.name} Max`);
    // Focus returns to the chip: no ring after a click or tap opened the picker, a neutral one from the keyboard.
    const chipOutline = () => chip.evaluate(el => { const c = getComputedStyle(el); return { focused: el === document.activeElement, style: c.outlineStyle, width: parseFloat(c.outlineWidth), color: c.outlineColor }; });
    let ring = await chipOutline();
    assert.ok(ring.focused, 'focus returns to the chip');
    assert.ok(ring.style === 'none' || ring.width === 0, `no focus ring after a pointer-opened picker: ${JSON.stringify(ring)}`);
    await shot(page, `chip-${width}-${theme}.png`);
    await chip.press('Enter'); await page.locator('.model-menu').waitFor(); await closePicker();
    ring = await chipOutline();
    assert.ok(ring.focused && ring.style !== 'none' && ring.width > 0, 'keyboard focus keeps a visible ring');
    assert.ok(!colorsIn(ring.color).some(isBlue), `keyboard ring is neutral: ${ring.color}`);
    // Agent header names the model too.
    assert.match(await page.locator('.chat__subtitle').innerText(), new RegExp(second.name));

    // 5. Saved on the server for this agent only (the same on every device).
    let a = (await (await context.request.get(`${server.base}/api/bots`)).json()).bots.find(b => b.id === agentA.id);
    assert.deepEqual([a.model, a.effort, a.fast], [second.id, 'max', true]);
    let b = (await (await context.request.get(`${server.base}/api/bots`)).json()).bots.find(x => x.id === agentB.id);
    assert.deepEqual([b.model, b.effort, b.fast], [null, 'medium', false], 'the other agent is unchanged');

    // 6. The second agent picks a model from the other connected plan: per agent, no account switch.
    await openChat(agentB);
    await page.waitForFunction(name => document.querySelector('.composer .model-pill__name')?.textContent === name, defaultModel.name);
    await openPicker();
    await claudeGroup.locator('.mm-group-head').click();
    saved = patched();
    await page.locator('.model-menu .mm-row__main').filter({ hasText: 'Sonnet 5.5' }).first().click(); await saved;
    await page.waitForFunction(() => document.querySelector('.composer .model-pill__name')?.textContent === 'Sonnet');
    // Claude: the summary names the exact model, and the effort levels use Claude Code's names (xhigh is Extra).
    await openPicker();
    assert.equal(await menu.locator('.mm-summary__name').innerText(), 'Sonnet 5.5');
    assert.equal(await menu.locator('.mm-summary__plan').innerText(), 'Claude Code');
    assert.equal(await claudeGroup.locator('.mm-group-head').getAttribute('aria-expanded'), 'true', 'the agent\'s own provider opens');
    assert.equal(await menu.locator('.mm-group').first().getAttribute('data-mm-group'), 'claude', 'and comes first');
    assert.equal(await codexGroup.locator('.mm-group-head').getAttribute('aria-expanded'), 'false');
    assert.equal(await menu.getByRole('switch', { name: 'Fast' }).count(), 0, 'Sonnet 5.5 reports no Fast mode');
    await menu.locator('.mm-item--effort').click();
    assert.deepEqual(await menu.locator('.mm-effort-option__label').allInnerTexts(), ['Low', 'Medium', 'High', 'Extra', 'Max']);
    assert.equal(await menu.locator('.mm-effort-option__note').count(), 0, 'Claude reports no level descriptions');
    await shot(page, `effort-claude-${width}-${theme}.png`);
    saved = patched(); await menu.locator('[data-effort-level="xhigh"]').click(); await saved;
    await page.waitForFunction(() => document.querySelector('.composer .model-pill__effort')?.textContent === 'Extra');
    b = (await (await context.request.get(`${server.base}/api/bots`)).json()).bots.find(x => x.id === agentB.id);
    assert.deepEqual([b.model, b.effort], ['claude/sonnet', 'xhigh'], 'the id is stored, the label is Claude\'s');
    await closePicker();
    // A model with no effort setting: no Effort row in the summary and no effort on the chip.
    await openPicker(); saved = patched();
    await page.locator('.model-menu .mm-row__main').filter({ hasText: 'Haiku 4.5' }).first().click(); await saved;
    await page.waitForFunction(() => document.querySelector('.composer .model-pill__name')?.textContent === 'Haiku 4.5');
    assert.equal(await chip.locator('.model-pill__effort').count(), 0, 'no effort on the chip');
    await openPicker();
    assert.equal(await menu.locator('.mm-summary__name').innerText(), 'Haiku 4.5');
    assert.equal(await menu.locator('.mm-item--effort').count(), 0, 'no Effort row');
    assert.equal(await menu.locator('.mm-summary__controls').count(), 0, 'no control row at all (no effort, no Fast)');
    await shot(page, `no-effort-${width}-${theme}.png`);
    await closePicker();
    assert.equal((await context.request.patch(`${server.base}/api/bots/${agentB.id}`, { data: { model: 'claude/sonnet', effort: 'xhigh' } })).status(), 200);
    // Reload both: each keeps its own selection.
    await openChat(agentA);
    await page.waitForFunction(name => document.querySelector('.composer .model-pill__name')?.textContent === name, second.name);
    assert.equal(await chip.locator('.model-pill__effort').innerText(), 'Max');
    await openChat(agentB);
    await page.waitForFunction(() => document.querySelector('.composer .model-pill__name')?.textContent === 'Sonnet');
    assert.equal(await chip.locator('.model-pill__effort').innerText(), 'Extra');
    b = (await (await context.request.get(`${server.base}/api/bots`)).json()).bots.find(x => x.id === agentB.id);
    assert.equal(b.model, 'claude/sonnet');

    // 7. Bots list shows each agent's model and effort.
    await page.goto('about:blank'); await page.goto(`${server.base}/#bots`);
    const cardA = page.locator('.pb-bot-card').filter({ has: page.locator(`[data-bot-model="${second.name}"]`) });
    await cardA.waitFor();
    assert.match(await cardA.locator('.bot-model-label').innerText(), /Max/);
    await page.locator('.pb-bot-card [data-bot-model="Sonnet"]').waitFor();
    assert.match(await page.locator('.pb-bot-card').filter({ has: page.locator('[data-bot-model="Sonnet"]') }).locator('.bot-model-label').innerText(), /Extra/);
    const overflow = await page.evaluate(() => [...document.querySelectorAll('.bot-model-label *')].filter(n => n.scrollWidth > n.clientWidth + 1).length);
    assert.equal(overflow, 0);
    if (theme === 'light') await shot(page, `bots-list-${width}.png`);

    // 8. A saved model the plan no longer reports falls back to the plan default, shown clearly.
    assert.equal((await context.request.patch(`${server.base}/api/bots/${agentA.id}`, { data: { model: 'codex/retired-model' } })).status(), 200);
    await openChat(agentA);
    await page.waitForFunction(name => document.querySelector('.composer .model-pill__name')?.textContent === name, defaultModel.name);
    assert.match(await chip.getAttribute('aria-label'), /not offered by this plan/);
    await openPicker();
    await page.locator('.mm-notice').getByText(/not offered by this plan/).waitFor();
    await closePicker();

    // 9. Loading never hangs: a list that never arrives shows "Couldn't load models" and Retry; plans, keys and usage stay.
    if (theme === 'light') {
      modelsState = 'hang';
      await openChat(agentA);
      await openPicker();
      await menu.getByText('Loading models').waitFor();
      for (const text of ['Manage plans', 'API keys', 'Usage']) assert.ok(await menu.getByText(text, { exact: true }).first().isVisible(), `${text} stays visible while loading`);
      const started = Date.now();
      await menu.getByText("Couldn't load models").waitFor({ timeout: 14000 });
      const waited = Date.now() - started;
      assert.ok(waited < 12000, `bounded wait (${waited} ms)`);
      for (const text of ['Manage plans', 'API keys', 'Usage']) assert.ok(await menu.getByText(text, { exact: true }).first().isVisible(), `${text} stays visible on error`);
      await shot(page, `loading-error-${width}.png`);
      modelsState = 'ok';
      await menu.getByRole('button', { name: 'Retry' }).click();
      await menu.locator('[data-mm-order]').first().waitFor();
      await closePicker();
    }
    assert.deepEqual(errors, []);
    report.push(`PASS picker ${width} ${theme}`);
    console.log(`PASS picker ${width} ${theme}`);
    await context.close();
  }

  // 10. Text inputs: no blue box on click, a typing pulse while typing, a neutral keyboard cue, reduced motion static.
  for (const width of [390, 1280]) for (const motion of ['no-preference', 'reduce']) {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, reducedMotion: motion, colorScheme: 'light' });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(() => { if (location.origin === 'null') return; localStorage.setItem('swarm.theme', 'light'); localStorage.setItem('swarm.detailsOpen', '0'); });
    await context.route('**/api/models', route => route.fulfill({ json: catalog() }));
    await context.route(/\/api\/cli(\?.*)?$/, route => route.request().method() === 'GET' ? route.fulfill({ json: cliStatus }) : route.continue());
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const { bots } = await (await context.request.get(`${server.base}/api/bots`)).json();
    const bot = bots.find(b => b.isPrimary);
    // A non-top effort (Medium): the top-effort rainbow decoration is off, so only the typing pulse shows.
    assert.equal((await context.request.patch(`${server.base}/api/bots/${bot.id}`, { data: { model: codexModels[0].id, effort: 'medium', fast: false } })).status(), 200);
    await page.goto(`${server.base}/#bot/${bot.id}`);
    const chip = page.locator('.composer .model-pill'); await chip.waitFor();
    await page.waitForFunction(() => document.querySelector('.composer .model-pill__effort')?.textContent === 'Medium');
    assert.equal(await page.locator('.composer-shell.is-top-effort, .composer.is-ultracode').count(), 0, 'no top-effort decoration');
    const typingBox = loc => loc.evaluate(el => { for (let n = el, d = 0; n && d < 5; n = n.parentElement, d++) if (n.hasAttribute('data-typing')) return { state: n.getAttribute('data-typing'), animation: getComputedStyle(n).animationName, shadow: getComputedStyle(n).boxShadow, cls: String(n.className) }; return null; });

    // Search models: click (pointer) focus shows no blue box.
    await chip.click();
    const search = page.getByRole('searchbox', { name: 'Search models' });
    await search.click();
    await assertNoBlueFocus(page, search, `search click ${width}`);
    await search.pressSequentially('gpt', { delay: 60 });
    const pulse = await typingBox(search);
    assert.ok(pulse, 'typing marks the field');
    assert.equal(pulse.state, 'active');
    if (motion === 'reduce') assert.equal(pulse.animation, 'none', 'no pulsing with reduced motion');
    else assert.equal(pulse.animation, 'input-typing-pulse');
    assert.notEqual(pulse.shadow, 'none', 'a visible cue while typing');
    assert.ok(!colorsIn(pulse.shadow).some(isBlue), `typing cue is neutral: ${pulse.shadow}`);
    if (motion === 'no-preference') {
      await page.evaluate(() => new Promise(r => setTimeout(r, 550))); // mid pulse
      await shot(page, `typing-search-medium-${width}.png`, 'allow');
    }
    await page.waitForFunction(() => !document.querySelector('[data-typing]'), null, { timeout: 4000 });
    await page.keyboard.press('Escape'); await page.locator('.model-menu').waitFor({ state: 'detached' });

    // Composer: click focus, then typing; the composer height stays the same for one line.
    const composer = page.locator('.composer');
    const field = page.locator('.composer__input');
    await field.click();
    await assertNoBlueFocus(page, field, `composer click ${width}`);
    const before = (await composer.boundingBox()).height;
    await field.pressSequentially('Hello there', { delay: 50 });
    const composerPulse = await typingBox(field);
    assert.ok(composerPulse && composerPulse.cls.includes('composer'), 'the composer box shows the typing cue');
    assert.equal((await composer.boundingBox()).height, before, 'stable composer height while typing');
    if (motion === 'no-preference') { await page.evaluate(() => new Promise(r => setTimeout(r, 550))); await shot(page, `typing-composer-medium-${width}.png`, 'allow'); }
    await field.fill('');

    // Keyboard focus gets a subtle neutral ring, never blue.
    await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab');
    const keyboardStyles = await assertNoBlueFocus(page, field, `composer keyboard ${width}`);
    assert.ok(keyboardStyles.some(s => s.shadow), 'keyboard focus shows a cue');

    // Every other text input on the main routes: click focus shows no blue box.
    for (const hash of ['#settings', '#search', '#tasks', '#bots']) {
      await page.goto('about:blank'); await page.goto(`${server.base}/${hash}`);
      await page.locator('.shell-header:visible, .app-settings:visible').first().waitFor();
      await page.waitForTimeout(300);
      const inputs = page.locator('input:not([type]):visible, input[type=text]:visible, input[type=search]:visible, input[type=email]:visible, input[type=url]:visible, input[type=tel]:visible, input[type=number]:visible, textarea:visible');
      for (let i = 0; i < await inputs.count(); i++) {
        const input = inputs.nth(i);
        if (!(await input.isEnabled()) || !(await input.isEditable())) continue;
        await input.click({ timeout: 3000 }).catch(() => {});
        if (!(await input.evaluate(el => el === document.activeElement))) continue;
        await assertNoBlueFocus(page, input, `${hash} input ${i} ${width}`);
      }
    }
    console.log(`PASS inputs ${width} ${motion}`); report.push(`PASS inputs ${width} ${motion}`);
    await context.close();
  }
} finally { await browser.close(); await server.close(); }
fs.writeFileSync(path.join(evidence, 'report.txt'), report.join('\n') + '\n');
console.log('model picker UI checks passed');
