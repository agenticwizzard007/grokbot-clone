import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { layoutServer } from '../../layout-fixture.mjs';
import { ROUTES } from '../../layout-alignment-ui.mjs';
import { preparePbeState } from '../../paper-pbe-states.mjs';
import { defaultPropertyDiffs } from './client-defaults-report.mjs';
import { compareDefaultView } from './client-defaults-compare.mjs';

const output = path.resolve(process.env.CLIENT_OUTPUT || '.context/ui-custom/defaults'); fs.mkdirSync(output, { recursive: true });
const baseline = process.env.CLIENT_BASELINE === '1';
const specFile = process.env.CLIENT_BASELINE_SPEC ? path.resolve(process.env.CLIENT_BASELINE_SPEC) : new URL('./client-defaults-baseline.json', import.meta.url);
const baselineSpec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
const requestedRoutes = process.env.CLIENT_ROUTES?.split(',');
if (requestedRoutes?.some(name => !ROUTES.some(route => route.name === name))) throw new Error('CLIENT_ROUTES contains an unknown route');
const selected = ROUTES.filter(route => !requestedRoutes || requestedRoutes.includes(route.name));
const total = selected.length * baselineSpec.widths.length * baselineSpec.themes.length;
if (!requestedRoutes && total !== baselineSpec.routeViews) throw new Error(`Expected ${baselineSpec.routeViews} route views, configured ${total}`);
// Review expectations affect comparison, not the pinned checkout's capture.
const { reviewedDifferences: _reviews, ...captureSpec } = baselineSpec;
const fingerprint = createHash('sha256').update(fs.readFileSync(new URL(import.meta.url))).update(JSON.stringify(captureSpec)).digest('hex');
const recorded = fs.existsSync(path.join(output, 'baseline.json')) ? JSON.parse(fs.readFileSync(path.join(output, 'baseline.json'), 'utf8')) : null;
const validBaseline = recorded?.fingerprint === fingerprint && recorded?.passed === baselineSpec.routeViews;

if (!baseline && !validBaseline) {
  const root = path.resolve('.'), checkout = path.join(output, `main-${baselineSpec.commit}`);
  if (!fs.existsSync(checkout)) {
    execFileSync('git', ['worktree', 'add', '--detach', checkout, baselineSpec.commit], { stdio: 'inherit' });
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(checkout, 'node_modules'), 'dir');
    // Each checkout needs its own Vite cache when local checks run concurrently.
    const dependencies = path.join(checkout, 'web/node_modules'); fs.mkdirSync(dependencies);
    for (const entry of fs.readdirSync(path.join(root, 'web/node_modules'))) {
      if (entry !== '.vite' && entry !== '.vite-temp') fs.symlinkSync(path.join(root, 'web/node_modules', entry), path.join(dependencies, entry));
    }
  }
  execFileSync(process.execPath, [new URL(import.meta.url).pathname], { stdio: 'inherit', env: { ...process.env, CLIENT_BASELINE: '1', CLIENT_MAIN_ROOT: checkout } });
}
const server = await layoutServer({ root: path.resolve(baseline ? process.env.CLIENT_MAIN_ROOT || '.context/main-baseline' : process.env.CLIENT_ROOT || '.') });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const report = [], reviewed = [], failures = [];
const artifacts = path.join(output, baseline ? 'baseline' : 'actual'); fs.mkdirSync(artifacts, { recursive: true });
try {
  for (const width of baselineSpec.widths) for (const theme of baselineSpec.themes) {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, reducedMotion: 'reduce', colorScheme: theme,
      locale: 'en-US', timezoneId: 'UTC' });
    // Installation guidance follows public release metadata. Pin unsigned for this layout
    // comparison so a new GitHub release or network delay cannot change the snapshot.
    await context.route('https://api.github.com/repos/agenticwizzard007/grokbot-clone/releases/tags/mac-latest', request => request.fulfill({ json: {
      tag_name: 'mac-latest', draft: false, name: 'Swarm for Mac 1.0.0 (88), unsigned fallback',
      assets: [{ name: 'Swarm-macOS.dmg', state: 'uploaded' }, { name: 'release-manifest.json', state: 'uploaded' }],
    } }));
    // History timestamps come from Date.now() in the local seed. Their digit widths
    // can wrap a row onto another line, so both checkouts must render identical data.
    await context.route('**/api/learning/bots/*/history*', async request => {
      const response = await request.fetch();
      if (!response.ok()) { await request.fulfill({ response }); return; }
      const data = await response.json();
      if (Array.isArray(data.entries)) data.entries = data.entries.map(entry => ({ ...entry,
        occurredAt: Date.parse(baselineSpec.historyTimestamp), recordedAt: Date.parse(baselineSpec.historyTimestamp) }));
      await request.fulfill({ response, json: data });
    });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(theme => { if (location.origin === 'null') return; localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.sidebarCollapsed', '0'); }, theme);
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const pending = new Set(); let lastRequest = 0;
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === server.base && url.pathname.startsWith('/api/')
        && ['fetch', 'xhr'].includes(request.resourceType())) {
        pending.add(request); lastRequest = Date.now();
      }
    });
    const finished = request => { if (pending.delete(request)) lastRequest = Date.now(); };
    page.on('requestfinished', finished); page.on('requestfailed', finished);
    // History routing must not disable caching of this checkout's immutable assets.
    const network = await context.newCDPSession(page);
    await network.send('Network.setCacheDisabled', { cacheDisabled: false });
    for (const route of selected) {
      const key = `${width}-${theme}-${route.name.replaceAll('/', '-')}`;
      if (baseline && validBaseline && process.env.CLIENT_RESUME === '1' && fs.existsSync(path.join(output, `${key}.json`))) { report.push(key); continue; }
      try {
        if (route.signedOut) await context.clearCookies();
        if (route.code) await page.route('**/api/auth/phone/start', request => request.fulfill({ json: { id: 'layout-code', delivery: 'sent', textNumber: null, line: null } }));
        const hash = route.hash.replace('{bot}', server.fixture.bot.id).replace('{room}', server.fixture.room);
        const setups = baseline && route.name === 'chat' ? page.waitForResponse(response => new URL(response.url()).pathname === `/api/bots/${server.fixture.bot.id}/coworker-setups`) : null;
        // Attach a handler immediately: an earlier navigation failure must not leave
        // this response wait as an unhandled rejection that aborts the remaining views.
        setups?.catch(() => {});
        await page.goto('about:blank'); await page.goto(`${server.base}/${hash.replace(/^\//, '')}`);
        await page.locator(route.signedOut ? '.signin, .access-signin, .join' : '.shell-header:visible, .app-settings:visible').first().waitFor();
        if (route.code) { await page.locator('input[type=tel]').fill('+15555550123'); await page.getByRole('button', { name: 'Continue with phone', exact: true }).click(); await page.getByRole('textbox', { name: '6-digit code' }).waitFor(); }

        await page.locator('[data-layout="page"]:visible').first().waitFor();
        // Eager Tasks skeletons also contain a Page. Wait for the actual workspace,
        // even on cold scoped routes where the lazy chunk takes longer than 400ms.
        if (/^(scoped-)?(tasks|team|goals|reports)$/.test(route.name)) await page.locator('.tasks-view__inner:visible').waitFor();
        // A lazy details route can briefly expose the underlying chat Page.
        if (route.hash.includes('/details/')) await page.locator('.pb-details [data-layout="page"]:visible').waitFor();
        if (route.name === 'chat' || route.name === 'room') {
          await page.locator('.composer__input:not([disabled])').waitFor();
          await page.waitForFunction(async id => (await import('/src/store.ts')).useStore.getState().transcripts[id]?.loaded,
            route.name === 'room' ? server.fixture.room : server.fixture.bot.id);
          await page.locator('.empty-chat').waitFor();
          if (setups) {
            const data = await (await setups).json();
            await page.waitForFunction(count => document.querySelectorAll('.coworker-setup').length === count, data.setups.length);
          }
        }
        await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(400);
        if (route.name === 'settings-computer' && await page.locator('[data-mac-release]').count()) {
          await page.locator('[data-mac-release="unsigned"]').first().waitFor({ state: 'attached' });
        }
        if (route.state) { await page.waitForFunction(async id => (await import('/src/store.ts')).useStore.getState().bots.some(bot => bot.id === id), server.fixture.bot.id); await page.locator('.composer__input:not([disabled])').waitFor(); await page.waitForFunction(async id => (await import('/src/store.ts')).useStore.getState().transcripts[id]?.loaded, server.fixture.bot.id); await preparePbeState(page, route.state, server.fixture.bot.id); await page.waitForTimeout(400); }
        // ActionPreview is lazy: compare the complete card, never its loading fallback.
        if (route.state === 'approval' || route.state === 'declined') await page.locator('.approval-card .tool-preview').waitFor();
        // Configuration Markdown also loads lazily when its file reader enters view.
        if (route.name === 'bot-setup/files') {
          const markdown = page.locator('.agent-config__content:not([hidden]) .agent-config__file .md');
          await markdown.scrollIntoViewIfNeeded();
          await markdown.locator('h1, h2, p').first().waitFor();
        }
        // A lazy route starts its own data reads only after its skeleton leaves.
        // Settings also use plain status text while loading. Preserve the explicit
        // chat-loading fixture, but never snapshot a transient settings placeholder.
        await page.locator('.skeleton-page:visible, .skeleton-tasks:visible, .skeleton-tasks-board:visible, .skeleton-details:visible, .skeleton-setup:visible, .settings-page-loading:visible, .artifact-skeleton:visible').first().waitFor({ state: 'hidden' });
        if (route.state !== 'loading') await page.getByRole('status').filter({ hasText: /^Loading\b/ }).first().waitFor({ state: 'hidden' });
        // These panels fetch data after their route skeleton disappears. Compare
        // the loaded fixture, not a transient learning form or usage placeholder.
        if (route.name === 'bot-settings-learning' || route.name === 'settings-learning') await page.locator('.learning-flags').waitFor();
        if (route.name === 'settings-subscriptions') {
          await page.locator('.subscription-settings .settings-billing button:not([disabled])').first().waitFor();
          // The default fixture has no connected plans.
          await page.locator('.subscription-settings .status-empty').waitFor();
        }
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        // Wait after the route has rendered and started its effects. EventSource
        // stays open and is not tracked with the local data requests.
        const deadline = Date.now() + 15000;
        while (pending.size || Date.now() - lastRequest < 500) {
          if (Date.now() > deadline) throw new Error(`${key}: route data did not settle`);
          await page.waitForTimeout(50);
        }
        await page.evaluate(() => document.fonts.ready);
        const result = await page.evaluate(() => {
          // Ignore transient chat scroll restoration when comparing structure.
          for (const element of document.querySelectorAll('*')) if (element.scrollTop) element.scrollTop = 0;
          const root = getComputedStyle(document.documentElement), tokens = {};
          // Resolve CSS lengths, so calc(24px * 1) and 24px compare as rendered values.
          const probe = document.createElement('div'); probe.style.position = 'fixed'; probe.style.visibility = 'hidden'; probe.style.setProperty('transition', 'none', 'important'); document.body.append(probe);
          for (const name of [...root].filter(name => name.startsWith('--'))) {
            if (['--font-scale', '--stack-gap', '--card-pad', '--ui-sidebar-width', '--ui-content-width'].includes(name)) continue;
            const raw = root.getPropertyValue(name).trim();
            if (/^(--text-|--line-)/.test(name)) { probe.style.width = `var(${name})`; tokens[name] = getComputedStyle(probe).width; }
            else tokens[name] = raw;
          }
          probe.remove();
          const nodes = [...document.querySelectorAll('[data-layout], .shell-header, .sidebar, .composer, .composer__input, .phone-tabs, h1, h2')].filter(el => el.checkVisibility() && el.getBoundingClientRect().width);
          return { tokens, nodes: nodes.map(el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return { tag: el.tagName, class: el.className, rect: [r.x, r.y, r.width, r.height].map(n => Math.round(n * 100) / 100), font: s.font, background: s.backgroundColor, padding: s.padding, gap: s.gap, radius: s.borderRadius }; }) };
        });
        fs.writeFileSync(path.join(artifacts, `${key}.json`), JSON.stringify(result, null, 2));
        if (process.env.CLIENT_SCREENSHOTS === '1') await page.screenshot({ path: path.join(artifacts, `${key}.png`), fullPage: true });
        if (baseline) fs.writeFileSync(path.join(output, `${key}.json`), JSON.stringify(result, null, 2));
        else {
          const expected = JSON.parse(fs.readFileSync(path.join(output, `${key}.json`), 'utf8'));
          if (compareDefaultView(key, result, expected, baselineSpec.reviewedDifferences) === 'reviewed') {
            const reason = baselineSpec.reviewedDifferences[key].reason;
            reviewed.push({ view: key, reason, before: expected.nodes, after: result.nodes, tokensMatch: true });
            console.log(`REVIEWED default geometry ${key}: ${reason}`);
          } else console.log(`PASS default geometry ${key}`);
        }
        report.push(key); if (baseline) console.log(`PASS default geometry ${key}`);
      } catch (error) {
        const screenshot = path.join(artifacts, `${key}.png`);
        const failure = { view: key, message: error.message.split('\n')[0],
          differences: defaultPropertyDiffs(error.expected, error.actual) };
        try { await page.screenshot({ path: screenshot, fullPage: true, timeout: 5000 }); failure.screenshot = screenshot; }
        catch (captureError) { failure.screenshotError = captureError.message; }
        failures.push(failure);
        console.error(`FAIL default geometry ${key}: ${failure.message}`);
      } finally {
        if (route.code) await page.unroute('**/api/auth/phone/start');
      }
    }
    await context.close();
  }
} finally { await browser.close(); await server.close(); }
const summary = { fingerprint, baselineCommit: baselineSpec.commit, root: process.env.CLIENT_ROOT || '.', passed: report.length, failed: failures.length, total,
  matched: report.length - reviewed.length, reviewed, failures, views: report };
fs.writeFileSync(path.join(output, baseline ? 'baseline.json' : 'comparison.json'), JSON.stringify(summary, null, 2));
for (const failure of failures) {
  console.error(`\n${failure.view}: ${failure.message}`);
  for (const diff of failure.differences) console.error(`  ${diff.property}: ${JSON.stringify(diff.before)} -> ${JSON.stringify(diff.after)}`);
  if (failure.screenshot) console.error(`  screenshot: ${failure.screenshot}`);
}
console.log(`Default snapshots: ${report.length}/${total} passed (${baseline ? 'main recorded' : `${report.length - reviewed.length} matched, ${reviewed.length} reviewed`}); ${failures.length} failed`);
if (failures.length || report.length !== total) process.exitCode = 1;
