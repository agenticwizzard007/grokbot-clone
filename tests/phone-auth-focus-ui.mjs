// Local browser fixtures: no SMS, provider calls or real accounts.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { createServer } from '../web/node_modules/vite/dist/node/index.js';

const evidence = '.context/phone-auth-focus';
await mkdir(evidence, { recursive: true });
const vite = await createServer({ root: `${process.cwd()}/web`, server: { host: '127.0.0.1', port: 0 } });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
let browser;

async function assertFocus(page, index) {
  await page.waitForFunction(expected => {
    const input = document.querySelector('.phone-auth__code');
    const boxes = [...document.querySelectorAll('.phone-auth__otp > span')];
    return (document.activeElement === input) === (expected !== null)
      && boxes.every((box, i) => (getComputedStyle(box).outlineStyle !== 'none') === (i === expected));
  }, index);
  const chrome = await page.locator('.phone-auth__code').evaluate(input => {
    const style = getComputedStyle(input);
    return { opacity: style.opacity, shadow: style.boxShadow, outline: style.outlineStyle };
  });
  assert.ok(chrome.opacity === '0' || (chrome.shadow === 'none' && chrome.outline === 'none'), 'Native input must not draw a full-field focus ring');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'No horizontal overflow');
}

async function clickDigit(page, index, touch) {
  const box = await page.locator('.phone-auth__otp > span').nth(index).boundingBox();
  const point = [box.x + box.width / 2, box.y + box.height / 2];
  if (touch) await page.touchscreen.tap(...point);
  else await page.mouse.click(...point);
}

try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  for (const width of [320, 390, 1280]) for (const theme of ['light', 'dark']) {
    for (const surface of ['platform', 'standalone', 'attach', 'reauth']) {
      const touch = width < 600;
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, hasTouch: touch, reducedMotion: 'reduce', serviceWorkers: 'block' });
      await context.addInitScript(theme => {
        localStorage.setItem('swarm.theme', theme);
        window.EventSource = class { close() {} };
      }, theme);
      const user = { id: 'focus-fixture', email: 'focus@example.test', name: 'Focus fixture' };
      const signedIn = surface === 'attach' || surface === 'reauth';
      const submitted = [];
      const messaging = { account: { email: user.email, phone: null }, links: [],
        line: { number: '+15550000002', connectCommand: 'connect fixture', smsLink: 'sms:+15550000002' },
        invites: { allowance: 0 }, prefs: { forward: 'engaged', activeBot: null, voiceReplies: 'off' }, speech: { voices: [] } };
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== base) return route.abort();
        if (!url.pathname.startsWith('/api/')) return route.continue();
        const send = (json, status = 200) => route.fulfill({ status, json });
        if (url.pathname === '/api/auth/me') return send({ user: signedIn ? user : null, platform: surface === 'platform', devLogin: false, googleLogin: true, appleLogin: true });
        if (url.pathname === '/api/auth/onboarding') return send({ platform: true, state: 'invite_accepted' });
        if (/\/phone\/start$/.test(url.pathname)) return send({ id: 'focus-challenge', delivery: 'sent' });
        if (/\/phone\/verify$/.test(url.pathname)) { submitted.push(route.request().postDataJSON()); return send({ error: 'This code has expired. Request a new one.' }, 400); }
        if (url.pathname === '/api/messaging') return send(messaging);
        if (url.pathname === '/api/auth/sessions') return send({ sessions: [] });
        if (url.pathname === '/api/cli/reauth' || url.pathname === '/api/account') return send({ error: 'Sign in again to continue.', code: 'reauth_required' }, 401);
        if (url.pathname === '/api/bots') return send({ bots: [], live: [] });
        if (url.pathname === '/api/computer') return send({ computer: { status: 'stopped', provider: 'local', desktop: false, screens: [] } });
        if (url.pathname === '/api/models') return send({ models: [], favourites: [], canFast: false });
        if (url.pathname === '/api/apps') return send({ apps: [], connected: [], connectedApps: [], categories: [], total: 0 });
        if (url.pathname.startsWith('/api/platform/')) return send({ admin: false, settings: null });
        return send({ error: 'No fixture for this endpoint.' }, 404);
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(`${base}/${surface === 'attach' ? '#settings/messaging' : signedIn ? '#settings/account' : ''}`);
      if (surface === 'attach') {
        await page.getByRole('button', { name: 'Connect', exact: true }).click();
      } else if (surface === 'reauth') {
        await page.getByRole('button', { name: 'Manage', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Delete account', exact: true }).click();
        await page.getByRole('button', { name: 'Delete my account', exact: true }).click();
        await page.getByRole('heading', { name: 'Confirm it’s you', exact: true }).waitFor();
      }
      const phone = page.getByLabel('Phone number', { exact: true });
      await phone.fill('+15550000001');
      assert.notEqual(await phone.evaluate(el => getComputedStyle(el).boxShadow), 'none', 'Ordinary phone inputs retain their focus indicator');
      await page.getByRole('button', { name: surface === 'attach' ? 'Send me a code' : 'Continue with phone', exact: true }).click();
      const input = page.getByRole('textbox', { name: '6-digit code', exact: true });
      await input.waitFor();
      await assertFocus(page, 0);
      assert.equal(await input.getAttribute('autocomplete'), 'one-time-code');
      assert.equal(await input.getAttribute('inputmode'), 'numeric');
      await clickDigit(page, 0, touch);
      await assertFocus(page, 0);
      await input.pressSequentially('12');
      await assertFocus(page, 2);
      await input.pressSequentially('a');
      assert.equal(await input.inputValue(), '12', 'Non-digits do not change the code or the active digit');
      await assertFocus(page, 2);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `${evidence}/${surface}-${width}-${theme}.png`, fullPage: true });
      await input.press('ArrowLeft');
      await assertFocus(page, 1);
      await input.press('End');
      await input.press('Backspace');
      assert.equal(await input.inputValue(), '1');
      await assertFocus(page, 1);
      // Pasting a formatted SMS fills all six digits and places the caret at the end.
      await input.evaluate(el => {
        const clipboardData = new DataTransfer();
        clipboardData.setData('text', '123 456');
        el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
      });
      assert.equal(await input.inputValue(), '123456');
      await assertFocus(page, 5);
      await clickDigit(page, 2, touch);
      await assertFocus(page, 2);
      await input.pressSequentially('9');
      assert.equal(await input.inputValue(), '129456', 'Clicking a filled digit allows correcting that digit');
      await assertFocus(page, 3);
      await input.press('Tab');
      await assertFocus(page, null);
      assert.equal(await page.getByRole('button', { name: surface === 'attach' ? 'Connect this number' : 'Verify', exact: true }).evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Shift+Tab');
      assert.equal(await input.evaluate(el => el === document.activeElement), true);
      // Whole-value input covers browser autofill, which must stay a native input operation.
      await input.fill('654321');
      await assertFocus(page, 5);
      await input.press('Enter');
      await page.getByRole('alert').filter({ hasText: 'This code has expired.' }).waitFor();
      assert.deepEqual(submitted, [{ id: 'focus-challenge', code: '654321' }]);
      assert.equal(await input.getAttribute('aria-invalid'), 'true');
      await assertFocus(page, 5);
      const borders = await page.locator('.phone-auth__otp > span').evaluateAll(boxes => boxes.map(box => getComputedStyle(box).borderColor));
      assert.equal(new Set(borders).size, 1, 'All cells retain the invalid-code border');
      await input.press('Backspace');
      await assertFocus(page, 5);
      assert.equal(await input.getAttribute('aria-invalid'), 'false');
      assert.deepEqual(errors, []);
      await context.close();
      console.log(`PASS ${surface} ${width}px ${theme}: focus, typing, click/tap editing, paste, autofill-style input, keyboard and errors`);
    }
  }
} finally {
  await browser?.close();
  await vite.close();
}
