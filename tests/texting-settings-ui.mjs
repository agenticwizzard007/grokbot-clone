import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import QRCode from 'qrcode';
import { layoutServer } from './layout-fixture.mjs';

const server = await layoutServer();
const output = '.context/texting-settings';
await fs.mkdir(output, { recursive: true });
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const number = '+15550100201';
  const smsLink = `sms:${number}?&body=LINK%20ABCD2345`;
  const qr = await QRCode.toDataURL(smsLink);
  const whatsapp = { number: '+15550100202', messageLink: 'https://wa.me/15550100202?text=LINK%20ABCD2345' };
  const line = { number, direct: true, connectCommand: 'hi', smsLink, whatsapp };
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const status = {
      account: { phone: null, email: 'fixture@example.test', signupSource: 'web' }, links: [],
      speech: { transcription: null, tts: null, voices: [] },
      prefs: { forward: 'all', activeBot: null, voiceReplies: 'voice-in', ttsVoice: null },
      invites: { allowance: 0 }, line, mergeAvailable: true,
    };
    await page.route('**/api/messaging', route => route.fulfill({ json: status }));
    await page.route('**/api/messaging/code', route => route.fulfill({ json: { ...line, code: 'ABCD2345', expiresAt: Date.now() + 900_000, qr } }));
    await page.goto(`${server.base}/#settings/messaging`);
    await page.getByRole('heading', { name: 'Text your agent' }).waitFor();
    await page.getByText(number, { exact: true }).waitFor();
    await page.getByText('Text us first.', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Get a link code' }).click();
    assert.equal(await page.getByRole('link', { name: 'Text this code to connect' }).getAttribute('href'), smsLink);
    assert.equal(await page.getByRole('link', { name: 'Text code on WhatsApp' }).getAttribute('href'), whatsapp.messageLink);
    assert.equal(await page.getByAltText('QR code to text your link code').isVisible(), width === 1280);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: `${output}/messaging-${width}.png`, fullPage: true });

    await page.getByRole('button', { name: 'Verify by code' }).click();
    await page.getByRole('textbox', { name: 'Phone number' }).waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Merge accounts' }).click();
    await page.getByText('This account keeps its primary Bot.', { exact: false }).waitFor();
    await context.clearCookies();
    await page.route('**/api/auth/me', route => route.fulfill({ json: { user: null, googleLogin: true } }));
    await page.goto('about:blank');
    await page.goto(server.base);
    await page.getByRole('link', { name: 'Continue with Google' }).waitFor();
    await page.getByRole('button', { name: 'Started by text? Continue with your phone' }).click();
    assert.equal(await page.getByRole('textbox', { name: 'Phone number' }).evaluate(el => el === document.activeElement), true);
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Settings > Messaging and the text-first sign-in option passed at 390px and 1280px.');
} finally {
  await browser?.close();
  await server.close();
}
