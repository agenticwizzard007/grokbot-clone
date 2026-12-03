// node --import tsx tests/mobile-geometry-ui.mjs
// Phone geometry: at 390x844 every visible interactive control offers a 44x44 CSS px
// hit area, no screen overflows horizontally, field edges reach 3:1 and placeholders 4.5:1,
// and desktop-only content stays off phones. Uses the seeded layout test account.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
import { preparePbeState } from './paper-pbe-states.mjs';

const output = path.resolve('.context/mobile-geometry'); fs.mkdirSync(output, { recursive: true });
const report = process.env.MOBILE_GEOMETRY_REPORT === '1';
const only = process.env.MOBILE_GEOMETRY_SCREENS?.split(',');

export const SETTINGS_TABS = ['general', 'dashboards', 'appearance', 'agents', 'account', 'messaging', 'usage', 'learning', 'computer', 'permissions', 'vault', 'subscriptions', 'keys', 'apps', 'mcp'];
const json = (route, change) => route.fetch().then(response => response.json().then(body => route.fulfill({ response, json: change(body) })));
const text = value => page => page.getByText(value, { exact: false }).first().isVisible().then(ok => ok ? [] : [`missing "${value}"`]);
const count = (selector, expected, why) => async page => (await page.locator(selector).count()) === expected ? [] : [why];

export const SCREENS = [
  { name: 'sign-in', hash: '', signedOut: true, dark: true },
  { name: 'bots', hash: '#bots', dark: true, expect: [async page => (await page.locator('.phone-tabs button span').first().evaluate(el => parseFloat(getComputedStyle(el).fontSize))) >= 12 ? [] : ['tab labels under 12px']] },
  { name: 'drawer', hash: '#bots', drawer: true, expect: [count('.phone-drawer kbd:visible', 0, 'drawer shows a keyboard hint')] },
  { name: 'chat', hash: '#bot/{bot}', chat: true, dark: true },
  { name: 'room', hash: '#bot/{room}', chat: true },
  { name: 'chat-error', hash: '#bot/{bot}', chat: true, state: 'error' },
  { name: 'chat-approval', hash: '#bot/{bot}', chat: true, state: 'approval' },
  // Part B states: chat notices with Retry, the "Choose a model" pill and the model menu Retry.
  { name: 'chat-notice', hash: '#bot/{bot}', chat: true, notice: true, expect: [count('.notice__retry:visible', 1, 'notice Retry missing')] },
  { name: 'chat-no-model', hash: '#bot/{bot}', chat: true,
    routes: { '**/api/models': route => json(route, body => ({ ...body, provider: null, billing: null })) }, expect: [text('Choose a model')] },
  { name: 'chat-models-error', hash: '#bot/{bot}', chat: true,
    after: async page => {
      await page.locator('.model-pill').click();
      await page.evaluate(async () => (await import('/src/lib/models.ts')).useModels.setState({ status: 'error', error: 'Models could not load.' }));
      await page.locator('.mm-retry').waitFor();
    }, scope: '.model-menu', expect: [count('.mm-retry:visible', 1, 'model menu Retry missing')] },
  { name: 'tasks', hash: '#tasks', dark: true, expect: [
    count('.work-heading__copy.sr-only #tasks-heading', 1, 'Tasks repeats its title on phones'),
    async page => (await page.locator('.tasks-heading-actions a.btn--secondary').evaluate(el => getComputedStyle(el).boxShadow)) !== 'none' ? [] : ['Loops is bare text']] },
  // Part B: with no work yet, Tasks hides its status tiles and shows the empty state.
  { name: 'tasks-empty', hash: '#tasks', routes: { '**/api/tasks': route => route.fulfill({ json: { tasks: [] } }), '**/api/needs-you': route => route.fulfill({ json: { items: [] } }) },
    expect: [count('.task-filters', 0, 'empty Tasks still shows status tiles')] },
  { name: 'team', hash: '#team' },
  { name: 'goals', hash: '#goals' },
  { name: 'reports', hash: '#reports' },
  { name: 'search', hash: '#search', dark: true },
  { name: 'create-bot', hash: '#new-bot', dark: true, expect: [
    async page => (await page.locator('.create-bot__page > .layout-page__content > .layout-page__header').evaluate(el => getComputedStyle(el).clipPath)) === 'inset(50%)' ? [] : ['Create a Bot repeats its title'],
    async page => (await page.locator('.create-bot__goal-input').evaluate(el => getComputedStyle(el).resize)) === 'none' ? [] : ['Goal shows a resize grip'],
    async page => { const [role, name] = await Promise.all([page.locator('.create-bot__roles legend .create-bot__label').boundingBox(), page.locator('.create-bot__field').first().boundingBox()]); return Math.abs(role.x - name.x) <= 1 ? [] : [`Role is ${role.x - name.x}px off the field edge`]; }] },
  { name: 'bot-activity', hash: '#bot/{bot}/details/activity' },
  { name: 'bot-setup', hash: '#bot/{bot}/details/setup' },
  { name: 'bot-files', hash: '#bot/{bot}/details/files' },
  ...['general', 'skills', 'memories', 'routines', 'analytics', 'learning'].map(tab => ({ name: `bot-settings-${tab}`, hash: `#bot/{bot}/settings/${tab}` })),
  { name: 'connect-apps', hash: '#apps/connect' },
  { name: 'settings', hash: '#settings', expect: [async page => {
    const icon = name => page.locator('.settings-nav__item').filter({ hasText: name }).locator('svg').first().evaluate(el => el.innerHTML);
    return (await icon('Layout')) !== (await icon('Dashboards')) ? [] : ['Layout and Dashboards share an icon'];
  }] },
  ...SETTINGS_TABS.map(tab => ({ name: `settings-${tab}`, hash: `#settings/${tab}`, settings: true, open: true, dark: ['keys', 'agents', 'account', 'usage'].includes(tab), expect: {
    general: [count('.app-settings__main h2:text-is("Keyboard")', 0, 'phones show the Keyboard section'), count('[role=switch][aria-label="Show details panel"]', 0, 'phones show Show details panel'), count('.settings-diagnostics:visible', 1, 'Diagnostics missing')],
    dashboards: [count('.app-settings__main h2:text-is("Dashboards")', 0, 'Dashboards repeats its title')],
    appearance: [count('#appearance-dashboards', 0, 'Layout repeats the Dashboards section')],
    keys: [count('.provider-icon--generic:visible', 1, 'Model API row has no mark')],
    messaging: [text('Texting is not set up on this server yet')],
    usage: [text('Connect a plan or add an API key')],
  }[tab] })),
  // Part B Settings states: slow plan status checks end in Retry, read-only key rows explain why,
  // the PC connection can be turned off, and unsaved Learning changes pin Save to the bottom.
  { name: 'settings-subscriptions-check-failed', hash: '#settings/subscriptions', settings: true,
    routes: { [/\/api\/cli(\/refresh)?(\?.*)?$/]: () => new Promise(() => {}) }, after: page => page.getByRole('button', { name: /^Retry/ }).first().waitFor({ timeout: 12000 }) },
  { name: 'settings-keys-readonly', hash: '#settings/keys', settings: true, routes: { '**/api/settings/keys': route => json(route, body => ({ ...body, canEdit: false })) },
    expect: [text('Not available on this server'), count('.settings-key-row button:text-is("Add key")', 0, 'read-only rows still offer Add key')] },
  { name: 'settings-computer-off', hash: '#settings/computer', settings: true, routes: { '**/api/computer/details': route => json(route, body => ({ ...body, pairing: null, thisComputer: null })) }, expect: [text('Turned off')] },
  { name: 'settings-learning-dirty', hash: '#settings/learning', settings: true,
    after: async page => { await page.locator('.learning-flags label').last().click(); await page.locator('.learning-save.is-dirty').waitFor(); } },
];

/**
 * Deliberate exceptions, each matched against "<screen> <label>". Links inside running text
 * are skipped in the page as inline targets (the WCAG 2.5.8 inline exception).
 * - The composer text field is one 24px line that grows as you type. It spans the whole
 *   composer, whose frame is taller than 44px; the approved stable composer pins its height.
 */
export const EXCEPTIONS = [
  /^(chat|chat-[\w-]+|room)(-dark)? textarea\.composer__input /,
];

/** Runs in the page: returns controls whose 44x44 hit area is incomplete and overflowing nodes. */
function inspectPhone(scope) {
  // An open sheet or menu covers the page; only its own controls can be reached.
  const root = (scope && document.querySelector(scope)) || document;
  const interactive = 'a[href], button, summary, select, textarea, input:not([type=hidden]), [role=button], [role=link], [role=tab], [role=switch], [role=checkbox], [role=radio], [role=menuitem], [role=option]';
  const label = el => `${el.tagName.toLowerCase()}.${String(el.className || '').split(' ')[0]} "${(el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 48)}"`;
  const visible = el => el.checkVisibility({ opacityProperty: false, visibilityProperty: true }) && el.getClientRects().length
    && !el.closest('.sr-only, [aria-hidden="true"], [inert]');
  // A native control hidden under a custom face is exercised through its label.
  const owners = el => {
    const list = [el];
    if (el.labels) list.push(...el.labels);
    const wrap = el.closest('label'); if (wrap) list.push(wrap);
    return list;
  };
  // Links within a sentence keep the inline text size by design.
  const inline = el => {
    const parent = el.parentElement;
    if (!parent || !el.matches('a, .link-btn')) return false;
    if (!parent.matches('p, li, small, .cfg-hint, .layout-row__subtitle, .cfg-field__hint')) return false;
    return [...parent.childNodes].some(node => node !== el && node.nodeType === Node.TEXT_NODE && node.textContent.trim());
  };
  const small = [], overflow = [], seen = new Set();
  for (const el of root.querySelectorAll(interactive)) {
    if (!visible(el) || seen.has(el)) continue;
    // A control nested in another control is covered by the outer target.
    if (el.parentElement?.closest(interactive.replace(', input:not([type=hidden])', '')) && !el.matches('input, select, textarea')) continue;
    seen.add(el);
    if (inline(el)) continue;
    const box0 = el.getBoundingClientRect();
    const zeroSized = box0.width < 1 || box0.height < 1;
    if (zeroSized && !el.matches('input')) continue;
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const box = el.getBoundingClientRect();
    const targets = owners(el);
    const hit = (x, y) => {
      if (x < 0 || y < 0 || x > innerWidth - 0.5 || y > innerHeight - 0.5) return false;
      const at = document.elementFromPoint(x, y);
      return !!at && targets.some(target => target === at || target.contains(at));
    };
    let ok = box.width >= 43.5 && box.height >= 43.5 && hit(box.left + box.width / 2, box.top + box.height / 2);
    if (!ok) {
      // Probe a 44x44 cross around the visual centre, so padding, labels or pseudo
      // elements that extend the hit area count, but neighbouring controls do not.
      const anchor = zeroSized && el.labels?.[0] ? el.labels[0].getBoundingClientRect() : box;
      const cx = anchor.left + anchor.width / 2, cy = anchor.top + anchor.height / 2;
      // Probe the widest owner when a row label carries the control.
      const owner = targets.map(target => target.getBoundingClientRect()).sort((a, b) => b.width * b.height - a.width * a.height)[0];
      const ox = owner.width >= 44 ? owner.left + owner.width / 2 : cx, oy = owner.height >= 44 ? owner.top + owner.height / 2 : cy;
      ok = [[ox - 21.5, oy], [ox + 21.5, oy], [ox, oy - 21.5], [ox, oy + 21.5], [ox, oy]].every(([x, y]) => hit(x, y));
    }
    if (!ok) small.push(`${label(el)} ${Math.round(box.width)}x${Math.round(box.height)}`);
  }
  scrollTo(0, 0);
  for (const el of document.querySelectorAll('*')) if (el.scrollTop) el.scrollTop = 0;
  if (document.documentElement.scrollWidth > innerWidth + 1) overflow.push(`document ${document.documentElement.scrollWidth}px`);
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || (r.right <= innerWidth + 1 && r.left >= -1)) continue;
    let clipped = false;
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.overflowX !== 'visible') { clipped = true; break; }
      if (style.position === 'fixed') break;
    }
    if (!clipped) overflow.push(`${label(el)} ${Math.round(r.left)}..${Math.round(r.right)}`);
  }
  // Field and outlined control edges reach 3:1 and placeholders 4.5:1 (WCAG 1.4.11 and 1.4.3).
  const contrast = [];
  const parse = value => { const m = value.match(/rgba?\(([^)]+)\)/); if (!m) return null; const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number); return { r, g, b, a }; };
  const lum = ({ r, g, b }) => [r, g, b].map(v => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (x, y) => { const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p); return (hi + 0.05) / (lo + 0.05); };
  const backdrop = el => { for (let node = el; node; node = node.parentElement) { const c = parse(getComputedStyle(node).backgroundColor); if (c && c.a >= 0.5) return c; } return { r: 255, g: 255, b: 255, a: 1 }; };
  const fields = 'input:not([type=checkbox], [type=radio], [type=range], [type=file], [type=hidden], [type=color], [type=button], [type=submit]), select, textarea, .tasks-search, .search-page .search-modal__field, .pill-input, .settings-search, .auth-button, .create-bot__roles button';
  for (const el of document.querySelectorAll(fields)) {
    if (!visible(el) || el.disabled || el.getBoundingClientRect().width < 1) continue;
    const style = getComputedStyle(el), edge = parse(style.borderTopColor);
    if (parseFloat(style.borderTopWidth) > 0 && edge && edge.a > 0.1) {
      const worst = Math.min(ratio(edge, backdrop(el.parentElement)), ratio(edge, backdrop(el)));
      if (worst < 3) contrast.push(`${label(el)} border ${worst.toFixed(2)}:1`);
    }
    if (el.matches('input, textarea') && el.placeholder && !el.value) {
      const hint = parse(getComputedStyle(el, '::placeholder').color), level = hint && ratio(hint, backdrop(el));
      if (hint && level < 4.5) contrast.push(`${label(el)} placeholder ${level.toFixed(2)}:1`);
    }
  }
  return { small, overflow: overflow.slice(0, 20), contrast };
}

const server = await layoutServer({ customization: true });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [], results = {};
try {
  for (const theme of (process.env.MOBILE_GEOMETRY_THEMES || 'light,dark').split(',')) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, reducedMotion: 'reduce', colorScheme: theme, locale: 'en-US', timezoneId: 'UTC' });
    const signIn = () => context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await signIn();
    await context.addInitScript(theme => { if (location.origin !== 'null') localStorage.setItem('swarm.theme', theme); }, theme);
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    // Dark runs the screens that carry fields and outlined controls, for the contrast tokens.
    for (const screen of SCREENS.filter(screen => theme === 'light' || screen.dark)) {
      if (only && !only.includes(screen.name)) continue;
      const key = theme === 'light' ? screen.name : `${screen.name}-dark`;
      const hash = screen.hash.replace('{bot}', server.fixture.bot.id).replace('{room}', server.fixture.room);
      if (screen.signedOut) await context.clearCookies();
      for (const [pattern, handler] of Object.entries(screen.routes ?? {})) await page.route(pattern.startsWith('/') ? new RegExp(pattern.slice(1, -1)) : pattern, handler);
      await page.goto('about:blank'); await page.goto(`${server.base}/${hash}`);
      if (screen.signedOut) await page.locator('.signin, .access-signin').first().waitFor();
      else {
        await page.locator('.shell-header:visible, .app-settings:visible').first().waitFor();
        await page.locator('[data-layout="page"]:visible').first().waitFor();
      }
      if (screen.chat) await page.locator('.composer__input:not([disabled])').waitFor();
      if (screen.settings) await page.waitForFunction(() => !document.querySelector('.settings-page-loading, [role=status][aria-busy=true]'));
      if (screen.state) {
        await page.waitForFunction(async id => (await import('/src/store.ts')).useStore.getState().transcripts[id]?.loaded, server.fixture.bot.id);
        await preparePbeState(page, screen.state, server.fixture.bot.id);
        if (screen.state === 'approval') await page.locator('.approval-card .tool-preview').waitFor();
      }
      if (screen.notice) {
        await page.waitForFunction(async id => (await import('/src/store.ts')).useStore.getState().transcripts[id]?.loaded, server.fixture.bot.id);
        await page.evaluate(async botId => {
          const { useStore } = await import('/src/store.ts');
          const bot = useStore.getState().bots.find(item => item.id === botId), now = Date.now();
          const body = { type: 'notice', tone: 'error', text: 'The request could not be completed.', retry: { text: 'Summarize the launch plan' },
            credits: { provider: 'OpenRouter', details: 'Insufficient credits', billingUrl: 'https://openrouter.ai/settings/credits' } };
          useStore.setState(state => ({ transcripts: { ...state.transcripts, [botId]: { generation: bot.generation, loaded: true, loading: false, bySeq: { 1: { seq: 1, botId, generation: bot.generation, createdAt: now, body } } } } }));
        }, server.fixture.bot.id);
        await page.locator('.notice__retry').waitFor();
      }
      if (screen.drawer) { await page.locator('.shell-menu').click(); await page.locator('.phone-drawer').waitFor(); }
      await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(600);
      if (screen.after) await screen.after(page);
      // Disclosures are opened, so the rows they reveal are measured too.
      if (screen.open) await page.evaluate(() => { for (const details of document.querySelectorAll('.app-settings__main details')) details.open = true; });
      await page.waitForTimeout(150);
      const found = await page.evaluate(inspectPhone, screen.scope);
      const small = found.small.filter(item => !EXCEPTIONS.some(rule => rule.test(`${screen.name} ${item}`)));
      const checks = [];
      for (const check of screen.expect ?? []) checks.push(...await check(page));
      results[key] = { ...found, small, checks };
      await page.screenshot({ path: path.join(output, `${key}.png`), fullPage: false });
      const issues = [...small.map(item => `small ${item}`), ...found.overflow.map(item => `overflow ${item}`), ...found.contrast.map(item => `contrast ${item}`), ...checks.map(item => `phone ${item}`)];
      if (issues.length) failures.push(`${key}:\n  ${issues.join('\n  ')}`);
      else console.log(`PASS mobile geometry ${key}`);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      if (screen.signedOut) await signIn();
    }
    await context.close();
  }
} finally {
  await browser.close(); await server.close();
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(results, null, 2));
}
if (failures.length) { console.log(failures.join('\n')); if (!report) assert.fail(`${failures.length} screens have small targets, overflow, low contrast or desktop-only content`); }
else console.log(`Mobile geometry: ${Object.keys(results).length} screens passed`);
