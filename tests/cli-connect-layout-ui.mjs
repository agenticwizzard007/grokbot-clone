// Production UI with offline CLI sessions. Run after npm run build -w web.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { preview } from '../web/node_modules/vite/dist/node/index.js';
import { chromium } from 'playwright';

const evidence = '.context/cli-connect';
await mkdir(evidence, { recursive: true });
const vite = await preview({ root: `${process.cwd()}/web`, preview: { host: '127.0.0.1', port: 0 } });
process.env.UI_ORIGIN = `http://127.0.0.1:${vite.httpServer.address().port}`;
const { shellFixture } = await import('./paper-shell-fixture.mjs');
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
let lastPage;

try {
  for (const width of (process.env.CLI_WIDTHS || '1280,390,320').split(',').map(Number)) for (const theme of (process.env.CLI_THEMES || 'light,dark').split(',')) for (const provider of (process.env.CLI_PROVIDERS || 'claude,codex').split(',')) {
    const { page, fixture, errors, writes } = await shellFixture(browser, width, theme);
    lastPage = page;
    const fallback = fixture.respond;
    const providerName = provider === 'claude' ? 'Claude' : 'ChatGPT';
    const cliName = provider === 'claude' ? 'Claude Code' : 'Codex';
    let state = 'running';
    const status = { runtime: 'server', connected: true, selected: null, serverLoginAvailable: true, providers: {
      claude: { installed: true, authenticated: false, subscription: false }, codex: { installed: true, authenticated: false, subscription: false },
    } };
    const session = () => ({ id: 'fixture-login', provider, state, output: '', cursor: 1, reset: false,
      ...(state === 'failed' ? { error: 'This sign-in link has expired. Start a new sign-in to continue.' } : {}),
    });
    fixture.respond = args => {
      const { path, method, request } = args;
      if (path === '/api/cli' || path === '/api/cli/refresh') return { json: status };
      if (path === '/api/cli/login') {
        state = 'running';
        const host = provider === 'claude' ? 'claude.com' : 'auth.openai.com';
        return { json: { ...session(), output: `Opening browser to sign in…\r\n\r\nIf the browser did not open, visit:\r\nhttps://${host}/oauth/authorize?client_id=fixture&response_type=code&state=${'example'.repeat(35)}\r\n\r\nPaste code here if prompted > ` } };
      }
      if (path === '/api/cli/login/fixture-login/input') {
        assert.equal(request.postDataJSON().data, 'fixture-code\r');
        state = 'verifying';
        return { json: {} };
      }
      if (path === '/api/cli/login/fixture-login/resize') return { json: {} };
      if (path === '/api/cli/login/fixture-login') return { json: method === 'DELETE' ? {} : session() };
      return fallback(args);
    };
    await page.goto(`${process.env.UI_ORIGIN}/#settings/subscriptions`);
    const trigger = page.locator(`[data-provider="${provider}"].layout-row`).getByRole('button', { name: 'Connect', exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: `Connect ${providerName}`, exact: true });
    const screenshot = async name => {
      await dialog.locator('.settings-connect-sheet__scroll').evaluate(el => { el.scrollTop = 0; });
      await page.screenshot({ path: `${evidence}/${provider}-${width}-${theme}-${name}.png` });
    };
    if (width !== 320) await screenshot('ready');
    const start = () => dialog.getByRole('button', { name: `Continue with ${providerName}`, exact: true }).click();
    await start();
    const terminal = dialog.getByRole('region', { name: `${cliName} login terminal` });
    const field = terminal.getByLabel('Authorization code', { exact: true });
    await page.waitForFunction(() => document.querySelector('.cli-login-terminal')?.dataset.state === 'running');
    const geometry = await dialog.evaluate(root => {
      const bounds = root.getBoundingClientRect();
      const screen = root.querySelector('.cli-login-terminal__screen');
      const close = root.querySelector('.settings-connect-sheet__close').getBoundingClientRect();
      const console = root.querySelector('.cli-login-terminal__console').getBoundingClientRect();
      const form = root.querySelector('.cli-login-terminal__code').getBoundingClientRect();
      const input = root.querySelector('.cli-login-terminal__code-field').getBoundingClientRect();
      return {
        inViewport: bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight + 1,
        screenHeight: screen.getBoundingClientRect().height,
        theme: getComputedStyle(screen).getPropertyValue('--subscription-terminal-bg').trim(),
        viewportBackground: getComputedStyle(root.querySelector('.xterm-viewport')).backgroundColor,
        consoleBackground: getComputedStyle(root.querySelector('.cli-login-terminal__console')).backgroundColor,
        toolbar: getComputedStyle(root.querySelector('.cli-login-terminal__header')).display,
        closeWidth: close.width,
        noOverlap: console.bottom <= form.top && input.left >= bounds.left && input.right <= bounds.right,
        overflow: root.scrollWidth > root.clientWidth || document.documentElement.scrollWidth > innerWidth,
        isPortal: !root.closest('.subscription-settings'),
        terminalRowsHeight: root.querySelector('.xterm-screen').getBoundingClientRect().height,
        terminalAvailableHeight: root.querySelector('.xterm').clientHeight - parseFloat(getComputedStyle(root.querySelector('.xterm')).paddingTop) - parseFloat(getComputedStyle(root.querySelector('.xterm')).paddingBottom),
      };
    });
    assert.equal(geometry.isPortal, true, 'Regression exercises the real settings portal');
    assert.ok(geometry.terminalRowsHeight <= geometry.terminalAvailableHeight, 'Terminal fits complete rows without clipping its last line');
    assert.equal(geometry.inViewport, true);
    assert.equal(geometry.screenHeight, 180, 'Terminal is bounded, including long authorization URLs');
    assert.ok(geometry.theme, 'Terminal theme survives portal rendering');
    assert.equal(geometry.viewportBackground, geometry.consoleBackground, 'Terminal padding uses the active theme instead of the default black');
    assert.equal(geometry.toolbar, 'flex');
    assert.ok(geometry.closeWidth <= 44, 'Close is a corner control');
    assert.equal(geometry.noOverlap, true);
    assert.equal(geometry.overflow, false);
    if (width <= 760) assert.equal(await dialog.evaluate(el => el.getBoundingClientRect().height), await page.evaluate(() => innerHeight), 'Phone sheet fills the viewport');
    await dialog.getByRole('button', { name: 'Close connection' }).focus();
    await page.keyboard.press('Shift+Tab');
    assert.equal(await dialog.locator('summary').evaluate(el => el === document.activeElement), true, 'Connection options are reachable by keyboard');
    await page.keyboard.press('Tab');
    assert.equal(await dialog.getByRole('button', { name: 'Close connection' }).evaluate(el => el === document.activeElement), true, 'Focus stays within the dialog');
    assert.equal(await terminal.getByRole('button', { name: `Connect ${cliName}`, exact: true }).isDisabled(), true);
    await field.fill('fixture-code');
    assert.equal(await field.getAttribute('type'), 'password');
    await terminal.getByRole('button', { name: 'Show code', exact: true }).click();
    assert.equal(await field.getAttribute('type'), 'text');
    await terminal.getByRole('button', { name: 'Hide code', exact: true }).click();
    await screenshot('running');
    await field.press('Enter');
    await terminal.getByText('Verifying', { exact: true }).waitFor();
    assert.equal(await field.count(), 0, 'Verification clears and removes code input');
    if (width === 390) await screenshot('verifying');
    status.providers[provider] = { installed: true, authenticated: true, subscription: true };
    status.selected = provider;
    state = 'connected';
    await terminal.getByRole('heading', { name: `${cliName} connected`, exact: true }).waitFor();
    assert.equal(await terminal.locator('.cli-login-terminal__screen').isVisible(), false);
    await terminal.getByRole('button', { name: 'View login details', exact: true }).click();
    assert.equal(await terminal.locator('.cli-login-terminal__screen').isVisible(), true);
    await terminal.getByRole('button', { name: 'Hide login details', exact: true }).click();
    if (width !== 320) await screenshot('connected');
    await terminal.getByRole('button', { name: 'Done', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });

    // A failed session offers recovery, and closing an active session cancels it.
    status.providers[provider] = { installed: true, authenticated: false, subscription: false };
    status.selected = null;
    await page.reload();
    await trigger.click();
    await start();
    await page.waitForFunction(() => document.querySelector('.cli-login-terminal')?.dataset.state === 'running');
    state = 'failed';
    await terminal.getByText('This sign-in link has expired. Start a new sign-in to continue.').waitFor();
    if (width !== 320) await screenshot('failed');
    await terminal.getByRole('button', { name: 'Close login terminal', exact: true }).click();
    await start();
    await page.waitForFunction(() => document.querySelector('.cli-login-terminal')?.dataset.state === 'running');
    const cancelled = writes.filter(w => w.method === 'DELETE').length;
    await field.focus();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForTimeout(100);
    assert.equal(writes.filter(w => w.method === 'DELETE').length, cancelled + 1);
    assert.equal(await trigger.evaluate(el => el === document.activeElement), true, 'Close restores focus to the connection trigger');
    assert.deepEqual(errors, []);
    console.log(`PASS ${provider} ${width} ${theme}: layout, code, verification, success, recovery, cancellation`);
    await page.close();
  }
} catch (error) {
  if (lastPage && !lastPage.isClosed()) {
    await lastPage.screenshot({ path: `${evidence}/failure.png` });
    console.error((await lastPage.locator('body').innerText()).slice(-3000));
  }
  throw error;
} finally {
  await browser.close();
  await new Promise(resolve => vite.httpServer.close(resolve));
}
