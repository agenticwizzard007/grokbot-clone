// SVG artifacts in Tasks > Artifacts: grid thumbnails and the viewer show svg only through <img>,
// thumbnails never move the layout, and a script carrying svg never runs. Real server, local only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const root = fileURLToPath(new URL('..', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-svg-ui-'));
const evidence = path.join(root, 'docs/design/fix-1205-d'); await fs.mkdir(evidence, { recursive: true });
async function freePort() { const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening'); const port = socket.address().port; await new Promise(resolve => socket.close(resolve)); return port; }
const apiPort = await freePort(), uiPort = await freePort(), base = `http://127.0.0.1:${uiPort}`, apiBase = `http://127.0.0.1:${apiPort}`;
const env = { PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1', DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), CLI_PROFILES_DIR: path.join(temp, 'profiles'), SESSION_SECRET: 'artifact-svg-ui-local-only', PORT: String(apiPort), APP_URL: base, SERVER_URL: base, COMPUTER_PROVIDER: 'local', SWARM_NO_SCHEDULER: '1', MEMORY_CONSOLIDATE_IDLE_MINUTES: '0', WHATSAPP_DISABLED: '1', INKBOX_TUNNEL: '0', COMPOSIO_API_KEY: '', OPENROUTER_API_KEY: '', DIRECT_API_KEY: '' };
const children = [], logs = [];
let browser;
function start(args, cwd = root, extra = {}) { const child = spawn(process.execPath, args, { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child); for (const stream of [child.stdout, child.stderr]) stream.on('data', data => logs.push(String(data))); return child; }
async function ready(url, child) { for (let attempt = 0; attempt < 300; attempt++) { assert.equal(child.exitCode, null, logs.join('')); if (await fetch(url).then(r => r.ok, () => false)) return; await new Promise(r => setTimeout(r, 100)); } throw new Error(logs.join('')); }

const SVGS = {
  'brand-mark.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160"><g id="svg-art-marker"><rect width="240" height="160" rx="18" fill="#1b3646"/><circle cx="120" cy="80" r="46" fill="#f2b84b"/></g></svg>',
  // Every way an svg can try to run code: a script element, an onload handler, and an inline event on a child.
  'malicious.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200" viewBox="0 0 200 200" onload="window.top.__pwned=1;top.document.title=\'pwned\';alert(1)"><script>window.top.__pwned=1;top.document.title="pwned";alert("x");fetch("/api/svg-pwned")</script><rect id="svg-evil-marker" width="200" height="200" fill="#86466c" onmouseover="window.top.__pwned=1"/><text x="20" y="110" fill="white" font-size="28">EVIL</text></svg>',
  // Saved before the type fix: stored as application/octet-stream.
  'legacy-badge.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><polygon points="50,5 95,95 5,95" fill="#285f7b"/></svg>',
};
try {
  await ready(`${apiBase}/api/health`, start(['--import', 'tsx', 'server/src/index.ts']));
  await ready(base, start(['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'], path.join(root, 'web'), { SWARM_API: apiBase }));
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => { const host = new URL(route.request().url()).hostname; return host === '127.0.0.1' || host === 'localhost' ? route.continue() : route.abort(); });
  const login = await context.request.post(`${base}/api/auth/dev`, { data: { email: 'owner@example.test', name: 'Test Owner' } }); assert.equal(login.status(), 200);
  await context.addInitScript(() => { if (window.top === window) localStorage.setItem('swarm.theme', 'light'); });
  const { bots } = await (await context.request.get(`${base}/api/bots`)).json(); const bot = bots.find(b => b.isPrimary);
  const seeder = path.join(temp, 'seed.mjs');
  await fs.writeFile(seeder, `
import { db } from ${JSON.stringify(path.join(root, 'server/src/db.ts'))};
import { recordArtifact } from ${JSON.stringify(path.join(root, 'server/src/deliverables/artifacts.ts'))};
const bot = db.prepare('SELECT * FROM bots WHERE id=?').get(${JSON.stringify(bot.id)});
const ids = {};
for (const [filename, content] of Object.entries(${JSON.stringify(SVGS)})) ids[filename] = recordArtifact({ userId: bot.user_id, botId: bot.id, filename, content, mimeType: filename === 'brand-mark.svg' ? 'application/octet-stream' : undefined }).id;
db.prepare("UPDATE output_artifacts SET mime_type='application/octet-stream' WHERE id=?").run(ids['legacy-badge.svg']);
recordArtifact({ userId: bot.user_id, botId: bot.id, filename: 'campaign-notes.md', content: '# Campaign notes' });
console.log('IDS' + JSON.stringify(ids));
db.close();`);
  const seed = start(['--import', 'tsx', seeder]); const [exit] = await once(seed, 'exit'); assert.equal(exit, 0, logs.join(''));
  const ids = JSON.parse(logs.join('').match(/IDS(\{.*\})/)[1]);
  const previewUrl = id => `/api/deliverables/artifacts/${encodeURIComponent(id)}/preview`;

  for (const width of [1280, 390]) {
    const page = await context.newPage(), errors = [], dialogs = [], pwnedRequests = [];
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.dismiss(); });
    page.on('request', request => { if (request.url().includes('svg-pwned')) pwnedRequests.push(request.url()); });
    page.setDefaultTimeout(20000);
    // Hold the thumbnails so the card layout can be measured before and after they load.
    let release; const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/deliverables/artifacts/*/preview', async route => { await gate; await route.continue(); });
    await page.goto(`${base}/#reports`);
    await page.locator('.artifact-card').first().waitFor();
    const title = await page.title();
    await page.getByRole('combobox', { name: 'Artifact type' }).selectOption('image');
    const cards = page.locator('.artifact-card');
    await page.waitForFunction(() => document.querySelectorAll('.artifact-card').length === 3);
    // Positions relative to the grid, so scrolling to each card does not count as movement.
    const boxes = () => cards.evaluateAll(list => list.map(card => { const g = card.parentElement.getBoundingClientRect(), r = card.getBoundingClientRect(), p = card.querySelector('.artifact-card__preview').getBoundingClientRect(); return [r.x - g.x, r.y - g.y, r.width, r.height, p.width, p.height].map(Math.round); }));
    const before = await boxes();
    release();
    for (const filename of Object.keys(SVGS)) {
      const thumb = page.getByRole('button', { name: `Preview ${filename}`, exact: true }).locator('img.artifact-card__thumb');
      assert.equal(await thumb.getAttribute('src'), previewUrl(ids[filename]), filename);
      await thumb.evaluate(img => img.scrollIntoView({ block: 'center' }));
      await page.waitForFunction(element => element.complete && element.naturalWidth > 0 && element.classList.contains('is-ready'), await thumb.elementHandle());
      const fit = await thumb.evaluate(img => getComputedStyle(img).objectFit);
      assert.equal(fit, 'contain');
    }
    await page.evaluate(() => { for (const el of document.querySelectorAll('*')) if (el.scrollTop) el.scrollTop = 0; window.scrollTo(0, 0); });
    assert.deepEqual(await boxes(), before, 'thumbnails loading never moves or resizes the cards');
    const assertSafe = async where => {
      const state = await page.evaluate(() => ({
        pwned: window.__pwned, title: document.title,
        markers: !!document.querySelector('#svg-art-marker, #svg-evil-marker'),
        // The app's own icons are inline svg too; artifact svg would bring scripts, handlers, text or its own fill colors.
        injected: [...document.querySelectorAll("svg")].filter(svg => svg.hasAttribute("onload") || !!svg.querySelector(`script, text, [onload], [onmouseover], [fill="#1b3646"], [fill="#f2b84b"], [fill="#86466c"], [fill="#285f7b"]`)).map(svg => svg.outerHTML.slice(0, 300)).join(" | ") || false,
        source: /__pwned|svg-art-marker|svg-evil-marker|EVIL<\/text>/.test(document.documentElement.outerHTML),
        embeds: document.querySelectorAll('iframe, object, embed, frame').length,
        frames: window.frames.length,
      }));
      assert.equal(state.pwned, undefined, `${where}: svg script did not run`);
      assert.equal(state.title, title, `${where}: title unchanged`);
      assert.equal(state.markers, false, `${where}: no svg element from the artifact is in the DOM`);
      assert.equal(state.injected, false, `${where}: no inline svg carries artifact content`);
      assert.equal(state.source, false, `${where}: artifact svg source is not in the page`);
      assert.equal(state.embeds, 0, `${where}: no iframe, object or embed`);
      assert.equal(state.frames, 0, `${where}: no frames`);
      assert.deepEqual(dialogs, [], `${where}: no dialog`);
      assert.deepEqual(pwnedRequests, [], `${where}: no request from the svg script`);
    };
    await assertSafe('grid');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal overflow');
    await page.screenshot({ path: path.join(evidence, `svg-grid-${width}.png`), fullPage: true });

    for (const filename of ['malicious.svg', 'legacy-badge.svg', 'brand-mark.svg']) {
      await page.getByRole('button', { name: `Preview ${filename}`, exact: true }).click();
      const img = page.locator('.artifact-dialog .artifact-image-preview img');
      await img.waitFor();
      assert.equal(await img.getAttribute('src'), previewUrl(ids[filename]), filename);
      assert.equal(await img.getAttribute('alt'), filename);
      await page.waitForFunction(element => element.complete && element.naturalWidth > 0, await img.elementHandle());
      assert.equal(await page.getByText('Ready to download', { exact: true }).count(), 0, `${filename} has a preview`);
      // Hovering the image cannot reach an inline handler in the svg either.
      await img.hover();
      await page.waitForTimeout(300);
      await assertSafe(`viewer ${filename}`);
      if (filename === 'brand-mark.svg') await page.screenshot({ path: path.join(evidence, `svg-viewer-${width}.png`) });
      await page.getByRole('button', { name: 'Close artifact', exact: true }).click();
      await page.locator('.artifact-dialog').waitFor({ state: 'detached' });
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('PASS: svg thumbnails and viewer previews through <img> at 1280 and 390, fixed card layout, legacy octet-stream svg, malicious svg inert.');
} catch (error) { await fs.writeFile(path.join(temp, '..', 'artifact-svg-ui-server.log'), logs.join('')).catch(() => {}); throw error; }
finally { await browser?.close(); for (const child of children) child.kill('SIGTERM'); await fs.rm(temp, { recursive: true, force: true }); }
