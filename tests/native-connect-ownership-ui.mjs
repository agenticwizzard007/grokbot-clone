// Render the real model-access owner in phone/desktop, both themes. Run after the web build:
// node --import tsx tests/native-connect-ownership-ui.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, '.context/feature-activation/connect-ownership');
fs.mkdirSync(out, { recursive: true });
const script = fs.readFileSync(path.join(root, 'apple/Swarm/ConnectPromptVisibility.swift'), 'utf8')
  .match(/static let checkScript = """([\s\S]*?)"""/)[1];
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const receipts = [];
try {
  for (const scenario of ['connect', 'connect-plan']) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'connect-ownership-'));
    const info = path.join(temp, 'info.json');
    const socket = net.createServer();
    await new Promise(r => socket.listen(0, '127.0.0.1', r));
    const port = socket.address().port;
    await new Promise(r => socket.close(r));
    const child = spawn(process.execPath, ['scripts/apple-screenshot-server.mjs', '--port', String(port), '--info', info, '--scenario', scenario],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs += chunk; });
    try {
      for (let i = 0; i < 600 && !fs.existsSync(info) && child.exitCode === null; i++) await sleep(100);
      assert.ok(fs.existsSync(info), logs.slice(-4000));
      const fixture = JSON.parse(fs.readFileSync(info, 'utf8'));
      for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
        const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce' });
        await context.addCookies([{ name: 'swarm_session', value: fixture.session, url: fixture.base }]);
        const page = await context.newPage();
        const nativeRequests = [];
        page.on('request', request => { if (request.url().includes('/api/native/connect-prompt')) nativeRequests.push(request.url()); });
        // Hold the real catalog response so loading cannot be mistaken for usable access.
        let release;
        const waiting = new Promise(r => { release = r; });
        await page.route('**/api/models*', async route => { await waiting; await route.continue(); });
        await page.goto(`${fixture.base}/#${fixture.fragment}`, { waitUntil: 'domcontentloaded' });
        const checkNative = async () => {
          const result = await page.evaluate(async script => {
            const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
            return JSON.parse(await new AsyncFunction('path', 'platform', script)('/api/native/connect-prompt', 'ios'));
          }, script);
          assert.deepEqual(result, { show: false, owner: 'web' });
        };
        await checkNative();
        assert.equal(await page.locator('[data-testid="model-access-prompt"]').count(), 0, 'no prompt or readiness assertion while loading');
        release();
        if (scenario === 'connect') await page.getByText('Connect a plan to start chatting', { exact: true }).waitFor();
        else await page.locator('.model-pill[aria-busy="false"][aria-label*="Uses your Claude"]').waitFor();
        await page.getByText('Can you help me plan my week?', { exact: true }).waitFor();
        const cards = await page.locator('[data-testid="model-access-prompt"]').count();
        assert.equal(cards, scenario === 'connect' ? 1 : 0);
        for (let i = 0; i < 3; i++) await checkNative();
        const file = `${scenario}-${width}-${theme}.png`;
        await page.screenshot({ path: path.join(out, file) });
        if (scenario === 'connect') {
          await page.getByTestId('model-access-connect').click();
          await page.getByText('Models & access', { exact: true }).first().waitFor();
          await checkNative();
        }
        assert.equal(nativeRequests.length, 0);
        receipts.push({ scenario, width, theme, cards, nativeRequests: 0, loadingChecked: true, screenshot: file });
        console.log(`PASS ${scenario} ${width} ${theme}: ${cards} web prompt, no native request`);
        await context.close();
      }
    } finally {
      if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); }
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
} finally { await browser.close(); }
fs.writeFileSync(path.join(out, 'receipts.json'), JSON.stringify(receipts, null, 2) + '\n');
console.log(`Passed ${receipts.length} rendered ownership views.`);
