// LS: layout stability of the signed-in app.
//
// 1. Static checks on the production build: the pane geometry rules ship with the
//    shell, Inter and Instrument Sans are preloaded, and the server caches the
//    fingerprinted fonts as immutable.
// 2. Cumulative layout shift on cold loads and in-app navigation. Serves web/dist
//    against the seeded layout fixture (Test Bots only, no live accounts),
//    throttles every page to Slow 4G with a 4x CPU slowdown and a cold cache, and
//    records PerformanceObserver layout-shift entries that were not caused by
//    recent input. Every screen must stay at or below LS_THRESHOLD.
// 3. Typing: entering text in Create a Bot and in a Bot settings field must not
//    mutate or move anything outside the field.
//
//   npm run build -w web && node tests/layout-shift-ui.mjs
//   LS_ROOT=<checkout> LS_REPORT_ONLY=1 node tests/layout-shift-ui.mjs   # measure another checkout
//   LS_SCREENS=chat,tasks LS_VIEWS=390-light node tests/layout-shift-ui.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const root = path.resolve(process.env.LS_ROOT || '.');
const output = path.resolve(process.env.LS_OUTPUT || '.context/layout-shift');
// Google rates a whole page visit "good" at CLS 0.1. One screen of this app
// should not move once painted: 0.01 allows sub-pixel rounding and one small
// late control (a 44px header button moving is about 0.001), while every real
// reflow seen on main scores far above it (a pane changing width 0.2 to 0.7,
// the empty chat moving up 0.03 to 0.1, Tasks rows moving down 0.03 to 0.07).
const threshold = Number(process.env.LS_THRESHOLD || 0.01);
const reportOnly = process.env.LS_REPORT_ONLY === '1';
const SLOW_4G = { offline: false, latency: 150, downloadThroughput: 1.6 * 1000 * 1000 / 8, uploadThroughput: 750 * 1000 / 8 };

export const SCREENS = [
  { name: 'bots', hash: '#bots', ready: '.shell-content [data-layout="page"]:visible' },
  { name: 'chat', hash: '#bot/{bot}', ready: '.empty-chat:visible, .chat__messages:visible' },
  { name: 'details-activity', hash: '#bot/{bot}/details/activity', ready: '.pb-details [data-layout="page"]:visible' },
  { name: 'details-setup', hash: '#bot/{bot}/details/setup', ready: '.pb-details [data-layout="page"]:visible' },
  { name: 'details-files', hash: '#bot/{bot}/details/files', ready: '.pb-details [data-layout="page"]:visible' },
  { name: 'tasks', hash: '#tasks', ready: '.tasks-view .tasks-toolbar:visible' },
  { name: 'settings', hash: '#settings', ready: '.app-settings:visible' },
  { name: 'create-bot', hash: '#new-bot', ready: '.shell-content [data-layout="page"]:visible' },
];

/** CSS that is in the document before the signed-in shell renders: the entry and the shell chunk. */
export function eagerCss(dist) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dist, '.vite/manifest.json'), 'utf8'));
  const files = new Set(), seen = new Set();
  const visit = key => {
    if (seen.has(key) || !manifest[key]) return;
    seen.add(key);
    for (const file of manifest[key].css ?? []) files.add(file);
    for (const child of manifest[key].imports ?? []) visit(child);
  };
  visit('index.html'); visit('src/AuthenticatedShell.tsx');
  return [...files].map(file => fs.readFileSync(path.join(dist, file), 'utf8')).join('\n');
}

export async function staticChecks(server, dist) {
  const css = eagerCss(dist);
  const rule = (selector, declaration) => [...css.matchAll(new RegExp(`(?:^|[}\\s])${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\{([^}]*)\\}`, 'g'))].some(match => match[1].split(';').includes(declaration));
  assert.ok(rule('.app .has-bot-details>.chat-pane', 'display:none'), 'The details pane rule that hides the chat ships with the shell');
  assert.ok(rule('.app .bot-details-pane', 'flex:1 1 0') && rule('.app .bot-details-pane', 'width:100%'), 'The details pane is full width from the first paint');
  assert.ok(rule('.flock-mark', 'display:inline-flex'), 'The flock mark keeps its box before lazy CSS');
  assert.match(css, /:root:not\(\[data-fonts-ready\]\)\{--font-stack:Inter, ?"Inter Fallback"/, 'Metric-matched fallbacks are in the stack while fonts load');
  assert.match(css, /@font-face\{font-family:"?Inter Fallback"?;font-weight:400;src:local\(Arial\)[^}]*size-adjust:106\.61%/, 'The Inter fallback face is metric matched');
  const html = await (await fetch(`${server.api}/`)).text();
  const preloads = [...html.matchAll(/<link rel="preload" href="([^"]+)" as="font" type="font\/woff2" crossorigin/g)].map(match => match[1]);
  for (const name of ['inter-400-latin', 'inter-600-latin', 'instrument-sans-latin-wght-normal']) {
    const href = preloads.find(file => file.startsWith(`/assets/${name}-`));
    assert.ok(href, `${name} is preloaded with crossorigin`);
    assert.ok(css.includes(`url(${href})`), `${name} preload matches the @font-face URL`);
    const response = await fetch(`${server.api}${href}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'font/woff2');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable', `${name} is cached as immutable`);
  }
  assert.ok(html.indexOf('rel="preload"') < html.indexOf('<script'), 'Font preloads come before the scripts');
  assert.doesNotMatch(html, /\.ttf/, 'No TrueType fonts are referenced');
  console.log('PASS static: eager pane geometry, matched fallbacks, font preloads and immutable font caching');
}

/** Installed before any page script: collects shifts and their sources. */
function observeShifts() {
  if (location.origin === 'null') return;
  window.__layoutShifts = [];
  const describe = node => {
    if (!node || node.nodeType !== 1) return node ? node.nodeName : 'unknown';
    const cls = typeof node.className === 'string' ? node.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    return `${node.tagName}${cls ? `.${cls}` : ''}`;
  };
  const box = r => [r.x, r.y, r.width, r.height].map(Math.round);
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      window.__layoutShifts.push({ value: entry.value, time: Math.round(entry.startTime), input: entry.hadRecentInput,
        sources: (entry.sources || []).map(source => ({ node: describe(source.node), from: box(source.previousRect), to: box(source.currentRect) })) });
    }
  }).observe({ type: 'layout-shift', buffered: true });
}

async function throttle(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
  await cdp.send('Network.emulateNetworkConditions', SLOW_4G);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
}

function track(page, base) {
  const pending = new Set(); let last = Date.now();
  page.on('request', request => {
    // Server-sent events stay open for the whole session.
    if (!request.url().startsWith(base) || ['eventsource', 'websocket'].includes(request.resourceType()) || /\/api\/events\b/.test(request.url())) return;
    pending.add(request); last = Date.now();
  });
  const done = request => { if (pending.delete(request)) last = Date.now(); };
  page.on('requestfinished', done); page.on('requestfailed', done);
  return { pending: () => pending.size, lastActivity: () => last };
}

/** Waits until the screen is ready and the network, layout, skeletons and fonts are all settled. */
async function settle(page, screen, network, since, minimum = 0) {
  const started = Date.now();
  await page.locator(screen.ready).first().waitFor({ timeout: 60000 });
  if (screen.name === 'chat') await page.locator('.composer__input:not([disabled])').waitFor({ timeout: 60000 });
  for (;;) {
    const state = await page.evaluate(() => ({ last: window.__layoutShifts.at(-1)?.time ?? 0, now: performance.now(), fonts: document.fonts.status,
      loading: !!document.querySelector('[data-setup-pending]') || [...document.querySelectorAll('[role="status"], .skeleton-bar')]
        .some(el => (el.classList.contains('skeleton-bar') || /^Loading/.test(el.textContent?.trim() || '')) && el.checkVisibility()) }));
    const quiet = Date.now() - network.lastActivity() >= 1500 && network.pending() === 0;
    if (Date.now() - started >= minimum && quiet && state.now - Math.max(state.last, since) >= 1500 && state.fonts === 'loaded' && !state.loading) return;
    if (Date.now() - started > 90000) throw new Error(`${screen.name}: did not settle`);
    await page.waitForTimeout(250);
  }
}

const score = shifts => Math.round(shifts.reduce((sum, shift) => sum + shift.value, 0) * 10000) / 10000;

async function newPage(browser, server, width, theme, { throttled = true } = {}) {
  const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme, locale: 'en-US', timezoneId: 'UTC' });
  await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
  await context.addInitScript(theme => { if (location.origin === 'null') return; localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.sidebarCollapsed', '0'); }, theme);
  await context.addInitScript(observeShifts);
  const page = await context.newPage(); page.setDefaultTimeout(60000);
  if (throttled) await throttle(context, page);
  return { context, page, network: track(page, server.base) };
}

async function view(browser, server, width, theme, screens) {
  const results = [];
  const hashFor = screen => screen.hash.replace('{bot}', server.fixture.bot.id);
  // Cold loads: a new context (empty cache) per screen.
  for (const screen of screens) {
    const { context, page, network } = await newPage(browser, server, width, theme);
    try {
      await page.goto(`${server.base}/${hashFor(screen)}`, { waitUntil: 'commit' });
      // Tasks assets are preloaded 5 s after the shell mounts; keep observing past that.
      await settle(page, screen, network, 0, 9000);
      const shifts = await page.evaluate(() => window.__layoutShifts.filter(shift => !shift.input));
      results.push({ view: `${width}-${theme}`, screen: screen.name, mode: 'cold', cls: score(shifts), shifts });
      if (process.env.LS_SCREENSHOTS === '1') await page.screenshot({ path: path.join(output, `${width}-${theme}-${screen.name}-cold.png`) });
    } finally { await context.close(); }
  }
  // In-app navigation: one warm session moving between screens with hash links.
  const { context, page, network } = await newPage(browser, server, width, theme);
  try {
    await page.goto(`${server.base}/#bots`, { waitUntil: 'commit' });
    await settle(page, SCREENS[0], network, 0, 9000);
    for (const screen of screens) {
      const since = await page.evaluate(hash => { const now = performance.now(); location.hash = hash; return now; }, hashFor(screen));
      await settle(page, screen, network, since, 500);
      // A real click marks shifts in the next 500 ms as hadRecentInput, so the
      // route's own change of layout is excluded; later shifts (lazy CSS, data) count.
      const shifts = await page.evaluate(since => window.__layoutShifts.filter(shift => !shift.input && shift.time >= since + 500), since);
      results.push({ view: `${width}-${theme}`, screen: screen.name, mode: 'navigate', cls: score(shifts), shifts });
    }
  } finally { await context.close(); }
  return results;
}

/** Types into a field and reports what changed outside it: DOM mutations and any layout shift. */
async function typeAndWatch(page, field, text) {
  await field.click();
  await page.evaluate(() => {
    window.__typing = { mutations: [], keys: 0 };
    window.__typingKey = () => { window.__typing.keys++; };
    document.addEventListener('keydown', window.__typingKey, true);
    const inside = node => { const active = document.activeElement; return !!active && (active === node || active.contains(node)); };
    window.__typingObserver = new MutationObserver(list => {
      for (const record of list) {
        const node = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        if (inside(node)) continue;
        window.__typing.mutations.push({ key: window.__typing.keys, change: `${record.type} ${node?.tagName}.${String(node?.className).split(' ')[0]} ${record.attributeName ?? ''}`.trim() });
      }
    });
    window.__typingObserver.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    window.__typingStart = performance.now();
  });
  await page.keyboard.type(text, { delay: 40 });
  await page.waitForTimeout(600);
  return page.evaluate(() => {
    window.__typingObserver.disconnect(); document.removeEventListener('keydown', window.__typingKey, true);
    // Typing marks shifts as recent input, which CLS ignores; here every shift counts.
    const shifts = window.__layoutShifts.filter(shift => shift.time >= window.__typingStart);
    return { mutations: window.__typing.mutations.map(mutation => mutation.change), keystrokes: new Set(window.__typing.mutations.map(mutation => mutation.key)).size, shifts: shifts.flatMap(shift => shift.sources.map(source => `${shift.value.toFixed(4)} ${source.node}`)) };
  });
}

async function typingChecks(browser, server) {
  const failures = [];
  for (const width of [390, 1280]) {
    const { context, page } = await newPage(browser, server, width, 'light', { throttled: false });
    try {
      const fields = [
        ['Create a Bot name', '#new-bot', page.getByPlaceholder('Give your Bot a name')],
        ['Create a Bot goal', '#new-bot', page.locator('.create-bot__goal-input')],
        ['Bot settings name', `#bot/${server.fixture.bot.id}/settings/general`, page.getByLabel('Name', { exact: true })],
        ['Bot settings instructions', `#bot/${server.fixture.bot.id}/settings/general`, page.getByLabel('Instructions', { exact: true })],
      ];
      for (const [name, hash, field] of fields) {
        await page.goto(`${server.base}/${hash}`);
        await field.waitFor();
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(1500);
        const result = await typeAndWatch(page, field, ' for the launch review');
        // A form may change state once (its submit button enables when the field stops
        // being empty); nothing outside the field may change on every keystroke or move.
        const ok = result.keystrokes <= 1 && result.shifts.length === 0;
        console.log(`${ok ? 'PASS' : 'FAIL'} typing ${width} ${name}: background mutations on ${result.keystrokes} of 22 keystrokes, ${result.shifts.length} shifts${result.mutations.length ? ` (${[...new Set(result.mutations)].slice(0, 4).join('; ')})` : ''}`);
        if (!ok) failures.push(`${width} ${name}`);
      }
    } finally { await context.close(); }
  }
  return failures;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  fs.mkdirSync(output, { recursive: true });
  const views = (process.env.LS_VIEWS || '390-light,390-dark,1280-light,1280-dark').split(',');
  const screens = SCREENS.filter(screen => !process.env.LS_SCREENS || process.env.LS_SCREENS.split(',').includes(screen.name));
  const dist = path.join(root, 'web/dist');
  assert.ok(fs.existsSync(path.join(dist, 'index.html')), 'Build the web app first: npm run build -w web');
  const server = await layoutServer({ root, dist: 'web/dist' });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  let results, typing = [];
  try {
    if (!reportOnly) await staticChecks(server, dist);
    // Views run side by side; each page has its own CPU and network throttling.
    results = (await Promise.all(views.map(key => { const [width, theme] = key.split('-'); return view(browser, server, Number(width), theme, screens); }))).flat();
    typing = await typingChecks(browser, server);
  } finally { await browser.close(); await server.close(); }
  fs.writeFileSync(path.join(output, process.env.LS_REPORT_NAME || 'report.json'), JSON.stringify(results, null, 2));
  const failures = [];
  for (const result of results) {
    const ok = result.cls <= threshold;
    if (!ok) failures.push(result);
    console.log(`${ok ? 'PASS' : reportOnly ? 'OVER' : 'FAIL'} CLS ${result.view} ${result.screen} ${result.mode}: ${result.cls}`);
    if (!ok) for (const shift of result.shifts) for (const source of shift.sources) console.log(`    ${shift.time}ms ${shift.value.toFixed(4)} ${source.node} ${JSON.stringify(source.from)} -> ${JSON.stringify(source.to)}`);
  }
  console.log(`Layout shift: ${results.length - failures.length}/${results.length} screens at or below ${threshold}${typing.length ? `; typing failures: ${typing.join(', ')}` : ''}`);
  if ((failures.length || typing.length) && !reportOnly) process.exitCode = 1;
}
