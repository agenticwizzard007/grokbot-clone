// Chat attachments and Bot Files uploads in the real app: local server, disposable SQLite and volume, mock model.
// Paste, drag and drop, the + picker, chips with remove, progress, retry and errors, history after reload,
// what the model received, and Library upload, at 390 and 1280 px.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';

const root = new URL('..', import.meta.url);
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'swarm-uploads-ui-'));
// UPLOADS_SHOTS=docs refreshes the committed design evidence; otherwise screenshots stay in .context.
const shots = new URL(process.env.UPLOADS_SHOTS === 'docs' ? '../docs/design/uploads/' : '../.context/uploads-ui/', import.meta.url);
await fs.mkdir(shots, { recursive: true });
const freePort = () => new Promise(resolve => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const apiPort = await freePort(), uiPort = await freePort(), modelPort = await freePort();
const origin = `http://127.0.0.1:${uiPort}`, apiOrigin = `http://127.0.0.1:${apiPort}`, modelOrigin = `http://127.0.0.1:${modelPort}`;
const env = {
  PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', DEV_LOGIN: '1',
  PORT: String(apiPort), APP_URL: origin, SERVER_URL: apiOrigin, SWARM_API: apiOrigin,
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), CLI_PROFILES_DIR: path.join(temp, 'profiles'),
  SESSION_SECRET: 'uploads-ui-local-fixture', COMPUTER_PROVIDER: 'local', SWARM_NO_SCHEDULER: '1',
  MEMORY_CONSOLIDATE_IDLE_MINUTES: '0', WHATSAPP_DISABLED: '1', INKBOX_TUNNEL: '0',
  DIRECT_API_KEY: 'mock-key', DIRECT_BASE_URL: `${modelOrigin}/v1`, LLM_PROVIDER: 'direct', OPENROUTER_BASE_URL: `${modelOrigin}/api/v1`,
};
const children = [];
let log = '', browser, current;
function start(args, cwd = root) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log += data; });
}
async function ready(url) {
  for (let i = 0; i < 300; i++) {
    if (children.some(c => c.exitCode !== null)) throw new Error(log);
    if (await fetch(url).then(r => r.ok, () => false)) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Local server did not start: ${log}`);
}

// Fixture files: a real picture, the PDF fixture, a text note and files the app must refuse.
const ffmpeg = createRequire(import.meta.url)('ffmpeg-static');
const picture = path.join(temp, 'landing-mockup.png');
execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=960x600', '-frames:v', '1', '-y', picture]);
const png = await fs.readFile(picture);
const pdf = await fs.readFile(new URL('./fixtures/uploads/plan.pdf', import.meta.url));
const files = {
  png: { name: 'landing-mockup.png', mimeType: 'image/png', buffer: png },
  pdf: { name: 'launch-plan.pdf', mimeType: 'application/pdf', buffer: pdf },
  note: { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Notes\nKeep the hero short.') },
  big: { name: 'raw-footage.png', mimeType: 'image/png', buffer: Buffer.alloc(21 * 1024 * 1024, 1) },
  exe: { name: 'installer.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ fixture') },
};

/** Put files on a DataTransfer inside the page (paste and drop cannot be driven by real OS input in headless Chrome). */
async function dispatchFiles(page, selector, type, list) {
  const payload = list.map(f => ({ name: f.name, type: f.mimeType, data: f.buffer.toString('base64') }));
  await page.locator(selector).first().evaluate((element, { type, payload }) => {
    const transfer = new DataTransfer();
    for (const f of payload) transfer.items.add(new File([Uint8Array.from(atob(f.data), c => c.charCodeAt(0))], f.name, { type: f.type }));
    if (type === 'paste') { element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true })); return; }
    for (const name of type === 'drag' ? ['dragenter', 'dragover'] : ['dragenter', 'dragover', 'drop']) element.dispatchEvent(new DragEvent(name, { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, { type, payload });
}
const chip = (page, name) => page.locator('.attach-chip', { hasText: name });
async function pick(page, list) {
  await page.getByRole('button', { name: 'More actions' }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: /Attach files/ }).click();
  const fileChooser = await chooser;
  assert.equal(fileChooser.isMultiple(), true);
  const accept = await page.locator('.composer__plus-anchor input[type=file]').getAttribute('accept');
  assert.match(accept, /image\/png/); assert.match(accept, /\.pdf/);
  await fileChooser.setFiles(list);
}
const requests = async () => (await fetch(`${modelOrigin}/_requests`)).json();

try {
  start(['tests/mock-provider.mjs', String(modelPort)]);
  start(['--import', 'tsx', 'server/src/index.ts']);
  start(['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'], new URL('../web', import.meta.url));
  await Promise.all([ready(`${apiOrigin}/api/health`), ready(`${modelOrigin}/v1/models`), ready(origin)]);
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });

  for (const width of [1280, 390]) for (const theme of ['light', 'dark']) {
    const tag = `${width}-${theme}`;
    const full = theme === 'light';
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce' });
    assert.equal((await context.request.post(`${origin}/api/auth/dev`, { data: { email: `uploads-${tag}@example.test`, name: 'Fixture account' } })).status(), 200);
    const { bots } = await (await context.request.get(`${origin}/api/bots`)).json();
    const bot = bots.find(b => b.isPrimary);
    await context.request.patch(`${origin}/api/bots/${bot.id}`, { data: { name: 'Design helper' } });
    await context.request.post(`${origin}/api/bots/${bot.id}/setup/skip`);
    const page = current = await context.newPage(); page.setDefaultTimeout(20000);
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(({ id, theme }) => { localStorage.setItem('swarm.selectedBot', id); localStorage.setItem('swarm.detailsOpen', '0'); localStorage.setItem('swarm.theme', theme); }, { id: bot.id, theme });
    await page.goto(origin);
    if (width === 390) await page.getByRole('button', { name: /^Design helper/ }).first().click();
    const input = page.getByRole('textbox', { name: 'Message Design helper' });
    await input.waitFor();
    const composerBox = async () => (await page.locator('.composer').boundingBox());
    const before = await composerBox();

    // + picker: an image and a PDF, as thumbnail and file chips.
    await pick(page, [files.png, files.pdf]);
    await chip(page, files.png.name).locator('img').waitFor();
    await assert.doesNotReject(chip(page, files.pdf.name).getByText(/KB$/).waitFor());
    await chip(page, files.png.name).getByText(/KB$/).waitFor();
    // Chips sit above the composer; the composer itself keeps its size.
    const after = await composerBox();
    assert.equal(Math.round(after.height), Math.round(before.height), 'composer height is unchanged by chips');
    const tray = await page.locator('.attach-tray').boundingBox();
    assert.ok(tray.y + tray.height <= after.y + 1, 'chips are above the composer');
    assert.ok(tray.x >= 0 && tray.x + tray.width <= width + 1, 'tray fits the viewport');
    await page.screenshot({ path: new URL(`composer-chips-${tag}.png`, shots).pathname });

    if (full) {
      // Paste an image from the clipboard.
      await dispatchFiles(page, '.composer__input', 'paste', [{ ...files.png, name: 'image.png' }]);
      await chip(page, 'Pasted image').getByText(/KB$/).waitFor();
      assert.equal(await input.inputValue(), '', 'pasting a file does not paste text');
      // Remove: the chip goes away and the unsent upload is deleted on the server.
      const removed = page.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('/api/uploads/'));
      await chip(page, 'Pasted image').getByRole('button', { name: /^Remove Pasted image/ }).click();
      assert.equal((await removed).status(), 200);
      assert.equal(await chip(page, 'Pasted image').count(), 0);

      // Drag and drop anywhere on the chat with a visible overlay.
      await dispatchFiles(page, 'main.chat', 'drag', [files.note]);
      await page.locator('.attach-drop').waitFor();
      assert.match(await page.locator('.attach-drop').innerText(), /Drop files to attach/);
      if (width === 1280) await page.screenshot({ path: new URL('drop-overlay-1280.png', shots).pathname });
      await dispatchFiles(page, 'main.chat', 'drop', [files.note]);
      await page.locator('.attach-drop').waitFor({ state: 'detached' });
      await chip(page, files.note.name).getByText(/B$/).waitFor();
      await chip(page, files.note.name).getByRole('button', { name: `Remove ${files.note.name}` }).click();

      // Progress: hold the upload response so the chip shows its progress bar.
      let release;
      const held = new Promise(r => { release = r; });
      await page.route('**/api/uploads', async route => { await held; await route.continue(); }, { times: 1 });
      await pick(page, [{ ...files.png, name: 'hero-variant.png' }]);
      const progress = chip(page, 'hero-variant.png').getByRole('progressbar');
      await progress.waitFor();
      assert.match(await chip(page, 'hero-variant.png').innerText(), /Uploading \d+%/);
      assert.equal(await page.getByRole('button', { name: 'Send' }).isDisabled(), true, 'send waits for uploads');
      // Errors: too large and unsupported files show plain messages and no retry.
      await pick(page, [files.big, files.exe]);
      await chip(page, files.big.name).getByText('This file is larger than 20 MB.').waitFor();
      await chip(page, files.exe.name).getByText('This file type is not supported.').waitFor();
      assert.equal(await chip(page, files.big.name).getByRole('button', { name: /^Retry/ }).count(), 0);
      // Show the newest chips (the held upload and both errors) in the evidence.
      await page.locator('.attach-tray').evaluate(tray => { tray.scrollLeft = tray.scrollWidth; });
      await page.screenshot({ path: new URL(`progress-and-errors-${width}.png`, shots).pathname });
      release();
      await chip(page, 'hero-variant.png').getByText(/KB$/).waitFor();
      for (const name of ['hero-variant.png', files.big.name, files.exe.name]) await chip(page, name).getByRole('button', { name: `Remove ${name}` }).click();

      // A server failure is retryable.
      await page.route('**/api/uploads', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Upload failed. Try again.' }) }), { times: 1 });
      await pick(page, [{ ...files.note, name: 'brief.md' }]);
      await chip(page, 'brief.md').getByText('Upload failed. Try again.').waitFor();
      await chip(page, 'brief.md').getByRole('button', { name: 'Retry uploading brief.md' }).click();
      await chip(page, 'brief.md').getByText(/B$/).waitFor();
      await chip(page, 'brief.md').getByRole('button', { name: 'Remove brief.md' }).click();
    }

    // Send with attachments and no text.
    assert.equal(await input.inputValue(), '');
    await page.getByRole('button', { name: 'Send' }).click();
    const sent = page.locator('.bubble.is-user').filter({ has: page.locator('.msg-attachments') }).last();
    await sent.locator('.msg-attachments__image img').waitFor();
    await sent.getByRole('link', { name: new RegExp(`Download ${files.pdf.name}`) }).waitFor();
    await page.locator('.attach-tray').waitFor({ state: 'detached' });
    // The model received the image as vision input and the PDF as text, with filenames.
    let body;
    for (let i = 0; i < 100 && !body; i++) {
      body = (await requests()).map(r => r.body).reverse().find(b => JSON.stringify(b?.input ?? '').includes(files.pdf.name));
      if (!body) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(body, 'model request with attachments');
    const user = body.input.findLast(item => item.role === 'user');
    assert.ok(user.content.some(p => p.type === 'input_image' && /^data:image\/png;base64,/.test(p.image_url)));
    const text = user.content.filter(p => p.type === 'input_text').map(p => p.text).join('\n');
    assert.match(text, /Image 1: "landing-mockup.png"/);
    assert.match(text, /Revenue target is 120 thousand dollars\./);

    // History after reload: image tile opens larger; file chip downloads.
    await page.reload();
    if (width === 390 && !await input.isVisible().catch(() => false)) await page.getByRole('button', { name: /^Design helper/ }).first().click();
    await input.waitFor();
    const restored = page.locator('.bubble.is-user .msg-attachments').last();
    await restored.locator('img').waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('.msg-attachments__image img')].every(img => img.complete && img.naturalWidth > 0));
    const download = restored.getByRole('link', { name: new RegExp(`Download ${files.pdf.name}`) });
    assert.match(await download.getAttribute('href'), /\/api\/uploads\/upl_[^/]+\/content\?download=1$/);
    const fileResponse = await context.request.get(`${origin}${await download.getAttribute('href')}`);
    assert.equal(fileResponse.status(), 200);
    assert.match(fileResponse.headers()['content-disposition'], /^attachment/);
    await restored.scrollIntoViewIfNeeded();
    await page.screenshot({ path: new URL(`history-${tag}.png`, shots).pathname });
    await restored.getByRole('button', { name: `Open image ${files.png.name}` }).click();
    const viewer = page.getByRole('dialog', { name: `Image ${files.png.name}` });
    await viewer.locator('img').waitFor();
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'detached' });

    // Bot Files: upload into the Library and see it listed.
    if (full) {
      await page.goto(`${origin}/#bot/${bot.id}/details/files`);
      const filesSection = page.getByRole('region', { name: 'Computer files' });
      await filesSection.getByRole('button', { name: 'Upload', exact: true }).waitFor();
      await filesSection.getByText(/No files yet|Uploads|Folder/).first().waitFor();
      const chooser = page.waitForEvent('filechooser');
      await filesSection.getByRole('button', { name: 'Upload', exact: true }).click();
      await (await chooser).setFiles([{ ...files.pdf, name: 'Brand guide.pdf' }]);
      await filesSection.getByText('Uploaded Brand_guide.pdf').waitFor();
      await filesSection.getByRole('button', { name: 'Download Brand_guide.pdf' }).waitFor();
      // Drag and drop into the same list, and a refused type.
      await dispatchFiles(page, '.knowledge-files', 'drop', [files.note]);
      await filesSection.getByRole('button', { name: 'Download notes.md' }).waitFor();
      await dispatchFiles(page, '.knowledge-files', 'drop', [files.exe]);
      await filesSection.getByText(/Could not upload installer.exe: This file type is not supported\./).waitFor();
      await dispatchFiles(page, '.knowledge-files', 'drop', [{ ...files.pdf, name: 'Brand guide.pdf' }]);
      await filesSection.getByRole('button', { name: 'Download Brand_guide-2.pdf' }).waitFor();
      await page.screenshot({ path: new URL(`bot-files-${width}.png`, shots).pathname });
    }
    assert.deepEqual(errors, []);
    console.log(`PASS ${tag}: picker, ${full ? 'paste, drop overlay, remove, progress, errors, retry, ' : ''}send without text, model input, history after reload${full ? ', Bot Files upload' : ''}`);
    await context.close();
  }
} catch (error) {
  console.error(log.slice(-4000));
  await current?.screenshot({ path: new URL('../.context/uploads-ui-failure.png', import.meta.url).pathname }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  for (const child of children) child.kill();
  await fs.rm(temp, { recursive: true, force: true });
}
