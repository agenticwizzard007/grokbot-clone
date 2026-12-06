// Parity platform harness, web check (PAR-60). For each parity scenario (every scenario whose
// platforms include web by default, or the ones named with --scenario), starts
// scripts/apple-screenshot-server.mjs --scenario <name> on a free localhost port, signs in with the
// seeded session and opens base#fragment at 390 and 1280 wide, light and dark. Every expected
// text must be visible; web.absent texts must not be visible. Screenshots go to
// .context/parity-platform-web/. No network, no keys.
//
//   npm run build -w web && node --import tsx tests/parity-platform-web.mjs [--scenario smoke ...]
//   [--view 390-light ...]   only these width-theme views
//   [--also-expect <text>]   one more text to require (the harness test uses it to prove a miss fails)
//   [--also-absent <text>]   one more text to forbid (the harness test proves presence fails)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { loadScenario, scenariosFor } from './fixtures/parity-scenarios/registry.mts';

const root = path.resolve(import.meta.dirname, '..');
const evidence = path.join(root, '.context/parity-platform-web');
fs.mkdirSync(evidence, { recursive: true });
const args = process.argv.slice(2);
const values = name => args.flatMap((a, i) => (a === name && i + 1 < args.length ? [args[i + 1]] : []));
const picked = values('--scenario'), views = values('--view'), alsoExpect = values('--also-expect'), alsoAbsent = values('--also-absent');
const names = picked.length ? picked : await scenariosFor('web');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }

/** Starts the demo server for one scenario and resolves with its info file contents. */
async function startServer(name) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-parity-web-'));
  const info = path.join(temp, 'info.json');
  const logs = [];
  const child = spawn(process.execPath, ['scripts/apple-screenshot-server.mjs', '--port', String(await freePort()), '--info', info, '--scenario', name],
    { cwd: root, env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [child.stdout, child.stderr]) s.on('data', d => logs.push(String(d)));
  const stop = async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); } fs.rmSync(temp, { recursive: true, force: true }); };
  for (let i = 0; i < 1200 && !fs.existsSync(info); i++) {
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  if (!fs.existsSync(info)) { await stop(); throw new Error(`Demo server for ${name} did not start:\n${logs.join('').slice(-4000)}`); }
  return { ...JSON.parse(fs.readFileSync(info, 'utf8')), stop, logs };
}

/** Runs in the page: the expected texts that are not visible yet. */
function missingTexts(texts) {
  const shown = el => {
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth;
  };
  const elements = [...document.body.querySelectorAll('*')];
  return texts.filter(text => {
    const needle = text.toLowerCase();
    return !elements.some(el => (el.innerText || '').toLowerCase().includes(needle)
      && ![...el.children].some(c => (c.innerText || '').toLowerCase().includes(needle))
      && shown(el));
  });
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const failures = [];
let checks = 0;
assert.ok(names.length, 'No parity scenarios for web');
try {
  for (const name of names) {
    const { web } = await loadScenario(name);
    const server = await startServer(name);
    let cleanup;
    try {
      cleanup = await web?.setup?.(server.base);
      assert.equal(server.scenario, name);
      assert.ok(Array.isArray(server.expect) && server.expect.length, `${name}: no expected texts in the info file`);
      const url = server.fragment ? `${server.base}/#${server.fragment}` : `${server.base}/`;
      const expect = [...(web?.expect ?? server.expect), ...alsoExpect];
      const absent = [...(web?.absent ?? []), ...alsoAbsent];
      for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
        if (views.length && !views.includes(`${width}-${theme}`)) continue;
        const view = `${name}-${width}-${theme}`;
        const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' });
        await context.addCookies([{ name: 'swarm_session', value: server.session, url: server.base }]);
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(String(e)));
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        if (web?.readySelector) await page.locator(web.readySelector).waitFor({ state: 'visible', timeout: 20_000 });
        let missing = expect;
        for (let i = 0; i < 100 && missing.length; i++) { await sleep(200); missing = await page.evaluate(missingTexts, expect); }
        const notVisible = await page.evaluate(missingTexts, absent);
        const unexpected = absent.filter(text => !notVisible.includes(text));
        const dark = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
        await page.screenshot({ path: path.join(evidence, `${view}.png`) });
        checks++;
        if (dark !== (theme === 'dark')) failures.push(`${view}: color scheme is not ${theme}`);
        if (missing.length) failures.push(`${view}: not visible: ${missing.map(t => JSON.stringify(t)).join(', ')}${errors.length ? ` (page errors: ${errors.join('; ')})` : ''}`);
        if (unexpected.length) failures.push(`${view}: unexpectedly visible: ${unexpected.map(t => JSON.stringify(t)).join(', ')}`);
        if (!missing.length && !unexpected.length) console.log(`ok ${view}: ${expect.length} texts visible${absent.length ? `, ${absent.length} texts absent` : ''}`);
        await context.close();
      }
    } finally { cleanup?.(); await server.stop(); }
  }
} finally { await browser.close(); }
if (!checks) failures.push('No views were checked (see --view)');
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
console.log(`Parity platform web check passed: ${checks} views across ${names.length} scenario(s). Screenshots: ${path.relative(root, evidence)}`);
