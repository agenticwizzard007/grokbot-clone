// Settings > Vault and the in-chat secure form at 390 and 1280 px.
// Needs a built web app (npm run build -w web). Run: node tests/ui-custom/vault-settings-ui.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright';

const root = path.resolve(new URL('../..', import.meta.url).pathname);
if (!fs.existsSync(path.join(root, 'web/dist/index.html'))) throw new Error('Build the web app first: npm run build -w web');
const shots = path.join(root, '.context'); fs.mkdirSync(shots, { recursive: true });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-ui-'));
const port = await new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const base = `http://127.0.0.1:${port}`;
const env = { PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', DEV_LOGIN: '1', INKBOX_TUNNEL: '0', WHATSAPP_DISABLED: '1',
  DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'), CLI_PROFILES_DIR: path.join(temp, 'profiles'), SESSION_SECRET: 'vault-ui', COMPUTER_PROVIDER: 'local',
  PORT: String(port), APP_URL: base, SERVER_URL: base, VAULT_MASTER_KEY: crypto.randomBytes(32).toString('base64'), VAULT_MASTER_KEY_ID: 'ui1' };
const logs = [];
const server = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
for (const s of [server.stdout, server.stderr]) s.on('data', d => logs.push(String(d)));
const stop = async () => { if (server.exitCode === null) { server.kill(); await once(server, 'exit'); } fs.rmSync(temp, { recursive: true, force: true }); };
for (let i = 0; ; i++) {
  if (await fetch(`${base}/api/health`).then(r => r.ok).catch(() => false)) break;
  if (i > 300 || server.exitCode !== null) { await stop(); throw new Error(`Server did not start:\n${logs.join('')}`); }
  await new Promise(r => setTimeout(r, 100));
}

const XSS = '<img src=x onerror="window.__vaultXss=1">Bank';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const results = [];
try {
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC',
      permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const errors = []; page.on('pageerror', e => errors.push(String(e)));
    const email = `vault-ui-${width}@example.test`;
    assert.equal((await page.request.post(`${base}/api/auth/dev`, { data: { email, name: 'Vault UI' } })).status(), 200);
    const post = async (url, data) => { const r = await page.request.post(`${base}/api${url}`, { data }); assert.ok(r.ok(), `${url} ${r.status()} ${await r.text()}`); return r.json(); };
    await post('/vault/items', { type: 'login', label: XSS, site: 'bank.example', approval: 'always', secrets: { username: 'ui-person@example.test', password: 'Ui-Bank-Pa55word' } });
    await post('/vault/items', { type: 'card', label: 'Travel card', secrets: { name: 'UI Person', number: '4242424242424242', expiry: '09/31', cvc: '321' } });
    await post('/vault/items', { type: 'note', label: 'Door code', secrets: { note: 'Front door 4455' } });
    // Failed, blocked and declined fills appear in the activity log with readable labels.
    const { user: auditUser } = await (await page.request.get(`${base}/api/auth/me`)).json();
    const auditSeed = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      const { audit } = await import('./server/src/vault/store.js');
      const u = ${JSON.stringify(auditUser.id)};
      audit(u, null, 'Seeded failed fill', 'fill_failed', null, null);
      audit(u, null, 'Seeded blocked fill', 'fill_blocked', 'https://lookalike.example', null);
      audit(u, null, 'Seeded declined fill', 'denied', 'https://lookalike.example', null);`], { cwd: root, env, encoding: 'utf8' });
    assert.equal(auditSeed.status, 0, auditSeed.stderr);

    await page.goto(`${base}/#settings/vault`);
    await page.getByRole('heading', { name: 'Saved items' }).waitFor();
    await page.locator('.vault-row').first().waitFor();
    const check = async (step) => {
      const layout = await page.evaluate(() => {
        const scope = document.querySelector('.vault-settings') ?? document.body;
        const small = [...scope.querySelectorAll('button, input:not([type=checkbox]), select, textarea, [role=switch]')].filter(el => {
          const r = el.getBoundingClientRect(); const style = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && !el.classList.contains('sr-only') && (r.height < 44 || (el.tagName === 'BUTTON' && r.width < 44));
        }).map(el => `${el.tagName.toLowerCase()}:${(el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().slice(0, 30)} ${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`);
        return { overflow: document.documentElement.scrollWidth - window.innerWidth, small, xss: window.__vaultXss ?? null, injected: scope.querySelectorAll('img[src="x"]').length };
      });
      assert.ok(layout.overflow <= 0, `${width} ${step}: horizontal scroll ${layout.overflow}px`);
      assert.deepEqual(layout.small, [], `${width} ${step}: tap targets under 44px`);
      assert.equal(layout.xss, null, 'label script ran'); assert.equal(layout.injected, 0, 'label markup rendered');
    };
    await check('list');
    for (const [label, chip] of [['Seeded failed fill', 'Fill failed'], ['Seeded blocked fill', 'Fill blocked'], ['Seeded declined fill', 'Declined by you']]) {
      const row = page.locator('.vault-audit [data-layout="row"]', { hasText: label });
      assert.equal(await row.locator('.vault-audit__action').textContent(), chip);
    }
    assert.match(await page.locator('.vault-audit [data-layout="row"]', { hasText: 'Seeded blocked fill' }).textContent(), /on lookalike\.example/);
    // The XSS label is shown as text.
    assert.equal(await page.locator('.vault-row__label').filter({ hasText: XSS }).textContent(), XSS);

    // Search filters client side.
    await page.getByRole('searchbox', { name: 'Search the vault' }).fill('travel');
    assert.equal(await page.locator('.vault-row').count(), 1);
    await page.getByRole('searchbox', { name: 'Search the vault' }).fill('');

    // Add a login with the generator.
    await page.getByRole('button', { name: 'Add item' }).click();
    const form = page.getByRole('form', { name: 'Add vault item' });
    await form.getByLabel('Label').fill('Generated login');
    await form.getByLabel('Website').fill('portal.example');
    await form.getByLabel('Username').fill('generated-person');
    await form.getByRole('button', { name: 'Generate strong password' }).click();
    const generated = await form.locator('input[autocomplete="new-password"]').inputValue();
    assert.equal(generated.length, 20); assert.match(generated, /[A-Z]/); assert.match(generated, /[0-9]/);
    await check('add form');
    await page.screenshot({ path: path.join(shots, `vault-settings-add-${width}.png`), fullPage: true });
    await form.getByRole('button', { name: 'Save to vault' }).click();
    await page.getByRole('button', { name: /Generated login/ }).waitFor();
    assert.equal(await page.locator(`input[value="${generated}"]`).count(), 0, 'the generated password leaves the page after saving');

    // Reveal, copy, hide.
    await page.getByRole('button', { name: /Generated login/ }).click();
    await page.getByRole('button', { name: 'Reveal' }).click();
    await page.getByText(generated, { exact: true }).waitFor();
    await check('revealed');
    await page.screenshot({ path: path.join(shots, `vault-settings-revealed-${width}.png`), fullPage: true });
    await page.locator('.vault-revealed__item', { hasText: 'Password' }).getByRole('button', { name: 'Copy' }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), generated);
    await page.getByRole('button', { name: 'Hide', exact: true }).click();
    assert.equal(await page.getByText(generated, { exact: true }).count(), 0);

    // Per-item approval setting.
    await page.getByLabel('Approval for Generated login').selectOption('session');
    await page.waitForFunction(() => document.querySelector('select[aria-label="Approval for Generated login"]')?.value === 'session');
    const listed = await (await page.request.get(`${base}/api/vault/items`)).json();
    assert.equal(listed.items.find(i => i.label === 'Generated login').approval, 'session');

    // Edit the label, then delete with confirmation.
    await page.getByRole('button', { name: 'Edit' }).click();
    const edit = page.getByRole('form', { name: 'Edit Generated login' });
    await edit.getByLabel('Label').fill('Renamed login');
    await edit.getByRole('button', { name: 'Save changes' }).click();
    await page.getByRole('button', { name: /Renamed login/ }).waitFor();
    if (!(await page.getByRole('button', { name: 'Delete', exact: true }).isVisible())) await page.getByRole('button', { name: /Renamed login/ }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('button', { name: 'Delete item' }).click();
    await page.getByRole('button', { name: /Renamed login/ }).waitFor({ state: 'detached' });

    // Activity log.
    const audit = page.getByRole('region', { name: 'Vault activity' }).or(page.locator('.vault-audit'));
    await audit.getByText('Revealed').first().waitFor();
    await audit.getByText('Deleted').first().waitFor();
    await check('final');
    await page.screenshot({ path: path.join(shots, `vault-settings-${width}.png`), fullPage: true });
    assert.deepEqual(errors, []);
    // The page never put a secret in its URL.
    assert.doesNotMatch(page.url(), /Pa55|4242|generated/i);
    results.push(`${width}: ok`);
    await context.close();
  }

  // Secure chat form card at both widths: seed a pending card through the real tool, then save from the browser.
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' });
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const email = `vault-card-${width}@example.test`;
    assert.equal((await page.request.post(`${base}/api/auth/dev`, { data: { email, name: 'Card UI' } })).status(), 200);
    const { user } = await (await page.request.get(`${base}/api/auth/me`)).json();
    const seed = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      const { createBot } = await import('./server/src/bots.js');
      const { db } = await import('./server/src/db.js');
      const { toolMap } = await import('./server/src/agent/tools.js');
      const bot = createBot(${JSON.stringify(user.id)}, { name: 'Vault helper', isPrimary: true });
      db.prepare("UPDATE bot_setups SET onboarding_status='active',confirmed_at=? WHERE bot_id=?").run(Date.now(), bot.id);
      await toolMap.get('vault_request_login').impl({ site: 'https://portal.example', label: 'Portal', reason: 'To download your invoices.' }, { userId: ${JSON.stringify(user.id)}, botId: bot.id, depth: 0, enqueueBotMessage() {} });
      console.log(bot.id);`], { cwd: root, env: { ...env, SWARM_NO_SCHEDULER: '1' }, encoding: 'utf8' });
    assert.equal(seed.status, 0, seed.stderr);
    const botId = seed.stdout.trim().split('\n').at(-1);
    await page.goto(`${base}/#bot/${botId}`);
    const card = page.locator('.vault-card');
    await card.waitFor();
    await card.getByLabel('Username').fill('portal-person');
    await card.locator('input[autocomplete="new-password"]').fill('Portal-Card-Pa55');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 0, `${width} chat card: horizontal scroll ${overflow}px`);
    await page.screenshot({ path: path.join(shots, `vault-chat-card-${width}.png`) });
    await card.getByRole('button', { name: 'Save to vault' }).click();
    await card.getByText('Saved “Portal” to your vault').waitFor();
    const rows = await (await page.request.get(`${base}/api/bots/${botId}/rows?limit=50`)).text();
    assert.doesNotMatch(rows, /Portal-Card-Pa55|portal-person/);
    results.push(`${width} chat card: ok`);
    await context.close();
  }
  console.log(`Vault UI: ${results.join(', ')}`);
} finally {
  await browser.close();
  await stop();
}
