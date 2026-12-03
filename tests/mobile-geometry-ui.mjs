// node --import tsx tests/mobile-geometry-ui.mjs
// Phone geometry: at 390x844 every visible interactive control offers a 44x44 CSS px
// hit area and no screen overflows horizontally. Uses the seeded layout test account.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
import { preparePbeState } from './paper-pbe-states.mjs';

const output = path.resolve('.context/mobile-geometry'); fs.mkdirSync(output, { recursive: true });
const report = process.env.MOBILE_GEOMETRY_REPORT === '1';
const only = process.env.MOBILE_GEOMETRY_SCREENS?.split(',');

export const SETTINGS_TABS = ['general', 'dashboards', 'appearance', 'agents', 'account', 'messaging', 'usage', 'learning', 'computer', 'permissions', 'subscriptions', 'keys', 'apps', 'mcp'];
export const SCREENS = [
  { name: 'bots', hash: '#bots' },
  { name: 'drawer', hash: '#bots', drawer: true },
  { name: 'chat', hash: '#bot/{bot}', chat: true },
  { name: 'room', hash: '#bot/{room}', chat: true },
  { name: 'chat-error', hash: '#bot/{bot}', chat: true, state: 'error' },
  { name: 'chat-approval', hash: '#bot/{bot}', chat: true, state: 'approval' },
  { name: 'tasks', hash: '#tasks' },
  { name: 'team', hash: '#team' },
  { name: 'goals', hash: '#goals' },
  { name: 'reports', hash: '#reports' },
  { name: 'search', hash: '#search' },
  { name: 'create-bot', hash: '#new-bot' },
  { name: 'bot-activity', hash: '#bot/{bot}/details/activity' },
  { name: 'bot-setup', hash: '#bot/{bot}/details/setup' },
  { name: 'bot-files', hash: '#bot/{bot}/details/files' },
  ...['general', 'skills', 'memories', 'routines', 'analytics', 'learning'].map(tab => ({ name: `bot-settings-${tab}`, hash: `#bot/{bot}/settings/${tab}` })),
  { name: 'connect-apps', hash: '#apps/connect' },
  { name: 'settings', hash: '#settings' },
  ...SETTINGS_TABS.map(tab => ({ name: `settings-${tab}`, hash: `#settings/${tab}`, settings: true, open: true })),
];

/**
 * Deliberate exceptions, each matched against "<screen> <label>". Links inside running text
 * are skipped in the page as inline targets (the WCAG 2.5.8 inline exception).
 * - The composer text field is one 24px line that grows as you type. It spans the whole
 *   composer, whose frame is taller than 44px; the approved stable composer pins its height.
 */
export const EXCEPTIONS = [
  /^(chat|chat-\w+|room) textarea\.composer__input /,
];

/** Runs in the page: returns controls whose 44x44 hit area is incomplete and overflowing nodes. */
function inspectPhone() {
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
  for (const el of document.querySelectorAll(interactive)) {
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
  return { small, overflow: overflow.slice(0, 20) };
}

const server = await layoutServer({ customization: true });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [], results = {};
try {
  for (const theme of ['light']) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, reducedMotion: 'reduce', colorScheme: theme, locale: 'en-US', timezoneId: 'UTC' });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(theme => { if (location.origin !== 'null') localStorage.setItem('swarm.theme', theme); }, theme);
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    for (const screen of SCREENS) {
      if (only && !only.includes(screen.name)) continue;
      const hash = screen.hash.replace('{bot}', server.fixture.bot.id).replace('{room}', server.fixture.room);
      await page.goto('about:blank'); await page.goto(`${server.base}/${hash}`);
      await page.locator('.shell-header:visible, .app-settings:visible').first().waitFor();
      await page.locator('[data-layout="page"]:visible').first().waitFor();
      if (screen.chat) await page.locator('.composer__input:not([disabled])').waitFor();
      if (screen.settings) await page.waitForFunction(() => !document.querySelector('.settings-page-loading, [role=status][aria-busy=true]'));
      if (screen.state) {
        await page.waitForFunction(async id => (await import('/src/store.ts')).useStore.getState().transcripts[id]?.loaded, server.fixture.bot.id);
        await preparePbeState(page, screen.state, server.fixture.bot.id);
        if (screen.state === 'approval') await page.locator('.approval-card .tool-preview').waitFor();
      }
      if (screen.drawer) { await page.locator('.shell-menu').click(); await page.locator('.phone-drawer').waitFor(); }
      await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(600);
      // Disclosures are opened, so the rows they reveal are measured too.
      if (screen.open) await page.evaluate(() => { for (const details of document.querySelectorAll('.app-settings__main details')) details.open = true; });
      await page.waitForTimeout(150);
      const found = await page.evaluate(inspectPhone);
      const small = found.small.filter(item => !EXCEPTIONS.some(rule => rule.test(`${screen.name} ${item}`)));
      results[screen.name] = { ...found, small };
      await page.screenshot({ path: path.join(output, `${screen.name}.png`), fullPage: false });
      if (small.length || found.overflow.length) failures.push(`${screen.name}:\n  ${[...small.map(s => `small ${s}`), ...found.overflow.map(s => `overflow ${s}`)].join('\n  ')}`);
      else console.log(`PASS mobile geometry ${screen.name}`);
    }
    await context.close();
  }
} finally {
  await browser.close(); await server.close();
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(results, null, 2));
}
if (failures.length) { console.log(failures.join('\n')); if (!report) assert.fail(`${failures.length} screens have small targets or overflow`); }
else console.log(`Mobile geometry: ${Object.keys(results).length} screens passed`);
