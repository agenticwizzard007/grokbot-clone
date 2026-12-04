// MP (t177u, t178u, t183u): exact model picker, bounded loading with Retry, per-agent selection, and the
// shared text input behaviour (no blue focus box, typing pulse, keyboard cue). Local fixture app only:
// the seeded test account and test Bots; /api/models and /api/cli are answered from the trimmed
// output of `codex debug models --bundled` plus a fixture Claude plan. No live service or real data.
// Run: node --import tsx tests/model-picker-ui.mjs   (MP_SHOTS=1 also writes docs/design/model-picker/*.png)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
import { parseCodexModels } from '../server/src/cli/codex-models.ts';
import { normalizeModelEfforts } from '../server/src/lib/model-efforts.ts';

const evidence = path.resolve('.context/model-picker'); fs.mkdirSync(evidence, { recursive: true });
const docs = path.resolve('docs/design/model-picker'); fs.mkdirSync(docs, { recursive: true });
const shots = process.env.MP_SHOTS === '1';
const shot = async (target, name, animations = 'disabled') => {
  await target.screenshot({ path: path.join(evidence, name), animations, caret: 'initial' });
  if (shots) fs.copyFileSync(path.join(evidence, name), path.join(docs, name));
};

const bundled = JSON.parse(fs.readFileSync(new URL('./fixtures/codex-models-bundled.json', import.meta.url), 'utf8'));
const codex = parseCodexModels(bundled);
const planRow = (provider, m) => normalizeModelEfforts({ ...m, ...(m.fast || m.fastTier ? { fast: true } : {}), short: m.name, author: provider === 'codex' ? 'openai' : 'anthropic', reasoning: m.efforts.length > 0, context: 0, price: null, billing: 'plan' });
const codexModels = codex.models.map(m => planRow('codex', m));
const claudeModels = [
  { id: 'claude/opus', name: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null, vision: true, fast: true },
  { id: 'claude/sonnet', name: 'Sonnet 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null, vision: true },
].map(m => planRow('claude', m));
const catalog = () => ({ provider: 'codex-cli', billing: 'plan', canFast: true, models: codexModels, defaultModel: codex.defaultModel, plan: null,
  usage: { available: false, checkedAt: Date.now(), windows: [] }, favourites: codexModels.map(m => m.id), plans: [{ provider: 'claude', models: claudeModels, defaultModel: 'claude/opus' }] });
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

    // 2. The picker: search, one row per exact model with logo, name, effort badge, drag handle and shortcut hint.
    await openPicker();
    const menu = page.locator('.model-menu');
    const rows = menu.locator('section[aria-label="Your plans"] [data-mm-order]');
    assert.equal(await rows.count(), codexModels.length, 'one row per exact Codex model');
    for (let i = 0; i < codexModels.length; i++) {
      const row = rows.nth(i);
      assert.equal(await row.locator('.mm-row__name').innerText(), codexModels[i].name);
      assert.equal(await row.locator('.mm-row__grip').count(), 1);
      assert.equal(await row.locator('.provider-icon').count(), 1);
      if (codexModels[i].efforts.length) assert.ok((await row.locator('.mm-row__effort').innerText()).length > 0);
      if (width >= 1280 && i < 9) assert.match(await row.locator('.mm-row__key').innerText(), /^(⌥|Alt\+)\d$/);
    }
    for (const text of ['Your plans', 'API billing', 'Manage API keys', 'Usage', 'Edit', 'Codex CLI', 'Claude Code', 'Opus 5.5', 'Sonnet 5.5']) {
      assert.ok(await menu.getByText(text, { exact: true }).first().isVisible(), `${text} is visible`);
    }
    assert.ok(await menu.getByRole('searchbox', { name: 'Search models' }).isVisible());
    assert.ok(await menu.locator('.mm-item--effort').isVisible(), 'Effort row');
    assert.ok(await menu.getByRole('switch', { name: 'Fast' }).isVisible(), 'Fast toggle for a model with a Fast tier');
    assert.doesNotMatch(await menu.innerText(), /Default \(recommended\)|Codex CLI default/);
    // Complete labels: nothing clipped, menu inside the viewport.
    const clipped = await menu.evaluate(el => [...el.querySelectorAll('.mm-row__name, .mm-row__effort, .mm-item span, .mm-plan-head__name, h3')].filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.textContent));
    assert.deepEqual(clipped, []);
    const box = await menu.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5, 'picker fits the viewport');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const target of await menu.locator('.mm-row__main, .mm-item, .mm-row__grip').all()) {
      const b = await target.boundingBox(); if (b) assert.ok(b.height >= 43.5, `44 px rows (${b.height})`);
    }
    await shot(page, `picker-${width}-${theme}.png`);

    // The list is its own scroll area that ends above the pinned Effort, Fast and footer block:
    // scrolled to the end, the last plan's heading and last model row are fully visible and uncovered.
    {
      const body = menu.locator('.mm-body'), bottom = menu.locator('.mm-bottom');
      await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const lastPlan = menu.locator('.mm-plan').last();
      const area = await body.boundingBox(), pinned = await bottom.boundingBox();
      assert.ok(area.y + area.height <= pinned.y + 0.5, 'the list ends above the pinned block');
      for (const target of [lastPlan.locator('.mm-plan-head'), lastPlan.locator('li').last()]) {
        const b = await target.boundingBox();
        assert.ok(b.y >= area.y - 0.5 && b.y + b.height <= area.y + area.height + 0.5, `fully visible in the list at ${width}: ${JSON.stringify(b)} in ${JSON.stringify(area)}`);
        assert.ok(b.y + b.height <= pinned.y + 0.5, 'not covered by Effort, Fast or the footer');
        const hit = await target.evaluate(el => { const r = el.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.bottom - 2); return !!top && el.contains(top); });
        assert.ok(hit, 'the row itself is on top at its bottom edge');
      }
      if (width <= 760 && theme === 'light') await shot(page, `picker-390-scrolled-end.png`);
      await body.evaluate(el => { el.scrollTop = 0; });
    }

    // Edit: hide and show a model, and reorder with the keyboard; the order is saved for the account.
    if (theme === 'light') {
      const saves = [];
      page.on('request', r => { if (r.url().endsWith('/api/models/favourites')) saves.push(r.postDataJSON().ids); });
      await menu.getByRole('button', { name: 'Edit', exact: true }).click();
      const last = codexModels.at(-1);
      await menu.getByRole('button', { name: `Hide ${last.name}`, exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('section[aria-label="Your plans"] [data-mm-order]').length > 0);
      assert.equal(await rows.count(), codexModels.length - 1);
      await expectSaved(saves, ids => !ids.includes(last.id));
      await menu.getByRole('button', { name: `Show ${last.name}`, exact: true }).click();
      await expectSaved(saves, ids => ids.at(-1) === last.id);
      await rows.nth(1).locator('.mm-row__main').focus(); await page.keyboard.press('Alt+ArrowUp');
      await expectSaved(saves, ids => ids[0] === codexModels[1].id && ids[1] === codexModels[0].id);
      await rows.nth(0).locator('.mm-row__main').focus(); await page.keyboard.press('Alt+ArrowDown');
      await expectSaved(saves, ids => ids[0] === codexModels[0].id);
      await menu.getByRole('button', { name: 'Done', exact: true }).click();
    }

    // 3. Effort submenu: only the levels this model reports, the current one checked.
    await menu.locator('.mm-item--effort').click();
    const options = menu.getByRole('radio');
    assert.deepEqual(await options.allInnerTexts(), defaultModel.efforts.map(e => e[0].toUpperCase() + e.slice(1)));
    if (theme === 'light') await shot(page, `effort-submenu-${width}.png`);
    let saved = patched(); await options.filter({ hasText: /^Max$/ }).click(); await saved;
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
    // Focus returns to the chip: no ring after a click or tap opened the picker, a neutral one from the keyboard.
    const chipOutline = () => chip.evaluate(el => { const c = getComputedStyle(el); return { focused: el === document.activeElement, style: c.outlineStyle, width: parseFloat(c.outlineWidth), color: c.outlineColor }; });
    let ring = await chipOutline();
    assert.ok(ring.focused, 'focus returns to the chip');
    assert.ok(ring.style === 'none' || ring.width === 0, `no focus ring after a pointer-opened picker: ${JSON.stringify(ring)}`);
    if (theme === 'light') await shot(page.locator('.composer'), `composer-chip-${width}.png`);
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
    await openPicker(); saved = patched();
    await page.locator('.model-menu .mm-row__main').filter({ hasText: 'Sonnet 5.5' }).first().click(); await saved;
    await page.waitForFunction(() => document.querySelector('.composer .model-pill__name')?.textContent === 'Sonnet 5.5');
    // Reload both: each keeps its own selection.
    await openChat(agentA);
    await page.waitForFunction(name => document.querySelector('.composer .model-pill__name')?.textContent === name, second.name);
    assert.equal(await chip.locator('.model-pill__effort').innerText(), 'Max');
    await openChat(agentB);
    await page.waitForFunction(() => document.querySelector('.composer .model-pill__name')?.textContent === 'Sonnet 5.5');
    b = (await (await context.request.get(`${server.base}/api/bots`)).json()).bots.find(x => x.id === agentB.id);
    assert.equal(b.model, 'claude/sonnet');

    // 7. Bots list shows each agent's model and effort.
    await page.goto('about:blank'); await page.goto(`${server.base}/#bots`);
    const cardA = page.locator('.pb-bot-card').filter({ has: page.locator(`[data-bot-model="${second.name}"]`) });
    await cardA.waitFor();
    assert.match(await cardA.locator('.bot-model-label').innerText(), /Max/);
    await page.locator('.pb-bot-card [data-bot-model="Sonnet 5.5"]').waitFor();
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

    // 9. Loading never hangs: a list that never arrives shows "Couldn't load models" and Retry; plan and key sections stay.
    if (theme === 'light') {
      modelsState = 'hang';
      await openChat(agentA);
      await openPicker();
      await menu.getByText('Loading models').waitFor();
      for (const text of ['Your plans', 'Manage API keys', 'Usage']) assert.ok(await menu.getByText(text, { exact: true }).first().isVisible(), `${text} stays visible while loading`);
      const started = Date.now();
      await menu.getByText("Couldn't load models").waitFor({ timeout: 14000 });
      const waited = Date.now() - started;
      assert.ok(waited < 12000, `bounded wait (${waited} ms)`);
      for (const text of ['Your plans', 'Manage API keys', 'Usage']) assert.ok(await menu.getByText(text, { exact: true }).first().isVisible(), `${text} stays visible on error`);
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
