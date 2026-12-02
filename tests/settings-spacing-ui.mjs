import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const server = await layoutServer({ customization: true });
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  args: ['--no-sandbox'],
});
const line = { number: '+14155550100', connectCommand: 'LINK ABC123', smsLink: 'sms:+14155550100', whatsapp: null };
const qr = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="148" height="148"%3E%3Crect width="148" height="148" fill="white"/%3E%3C/svg%3E';
const status = {
  account: { phone: null, email: null, signupSource: 'web' },
  links: [],
  prefs: { forward: 'all', activeBot: null, voiceReplies: 'off', ttsVoice: null },
  speech: { transcription: null, speech: null, voices: [] },
  invites: { allowance: 0 },
  line,
};

function near(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) <= 1, `${label} must be ${expected}px, got ${actual}px`);
}

async function checkPhoneForm(form, width) {
  const geometry = await form.evaluate(panel => {
    const card = panel.closest('[data-layout="card"]');
    const row = panel.previousElementSibling;
    const cardStyle = getComputedStyle(card);
    const cardBox = card.getBoundingClientRect();
    const panelBox = panel.getBoundingClientRect();
    const first = panel.firstElementChild.getBoundingClientRect();
    const buttons = [...panel.querySelectorAll('[data-layout="button-group"] button')];
    return {
      divider: parseFloat(getComputedStyle(row).borderBottomWidth),
      top: first.top - row.getBoundingClientRect().bottom,
      bottom: cardBox.bottom - parseFloat(cardStyle.borderBottomWidth) - buttons.at(-1).getBoundingClientRect().bottom,
      left: panelBox.left - cardBox.left - parseFloat(cardStyle.borderLeftWidth),
      right: cardBox.right - panelBox.right - parseFloat(cardStyle.borderRightWidth),
      buttons: buttons.map(button => button.getBoundingClientRect().toJSON()),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  assert.equal(geometry.divider, 1, 'The row has one divider above the form');
  near(geometry.top, 16, 'Form top inset');
  near(geometry.bottom, 16, 'Card bottom inset');
  near(geometry.left, 16, 'Card left inset');
  near(geometry.right, 16, 'Card right inset');
  assert.ok(geometry.overflow <= 1, 'Expanded messaging has no page overflow');

  const [first, ...others] = geometry.buttons;
  for (const button of geometry.buttons) {
    assert.ok(button.height >= 44, 'Action hit area is at least 44px');
    near(button.width, first.width, 'Equal button widths');
  }
  for (const button of others) {
    assert.equal(button.top > first.top, width <= 760, 'Actions stack on phone');
  }
}

try {
  for (const width of [320, 390, 500, 768, 1280]) for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, reducedMotion: 'reduce' });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(theme => {
      localStorage.setItem('swarm.theme', theme);
      localStorage.setItem('swarm.sidebarCollapsed', '0');
    }, theme);
    const page = await context.newPage();
    let messaging = status;
    await page.route('**/api/messaging', route => route.fulfill({ json: messaging }));
    await page.route('**/api/messaging/code', route => route.fulfill({ json: { ...line, code: 'ABC123', expiresAt: Date.now() + 900000, qr } }));
    await page.route('**/api/messaging/phone/start', route => route.fulfill({ json: { id: 'fixture-code', delivery: 'sent', textNumber: null, line: null } }));
    await page.goto(server.base + '/#settings/messaging');

    const card = page.locator('.access-messaging [data-layout="card"]').first();
    const connect = card.getByRole('button', { name: 'Connect', exact: true });
    const phoneForm = card.locator('.msg-phone-form');
    await connect.click();
    await checkPhoneForm(phoneForm, width);
    if (theme === 'light' && (width === 390 || width === 1280)) {
      await page.screenshot({ path: `.context/settings-messaging-expanded-${width}-light.png` });
    }
    await phoneForm.getByLabel('Phone number').fill('+14155550101');
    await phoneForm.getByRole('button', { name: 'Send me a code' }).click();
    await phoneForm.getByRole('textbox', { name: '6-digit code' }).waitFor();
    await checkPhoneForm(phoneForm, width);
    await phoneForm.getByRole('button', { name: 'Cancel', exact: true }).click();

    await connect.click();
    await phoneForm.getByRole('button', { name: 'Use a link code' }).click();
    const link = card.locator('.msg-connect');
    await link.waitFor();
    const linkGeometry = await link.evaluate(panel => {
      const card = panel.closest('[data-layout="card"]');
      const cardBottom = card.getBoundingClientRect().bottom - parseFloat(getComputedStyle(card).borderBottomWidth);
      const panelTop = panel.getBoundingClientRect().top;
      const divider = parseFloat(getComputedStyle(panel).borderTopWidth);
      const children = [...panel.children].map(child => child.getBoundingClientRect());
      return {
        divider,
        top: Math.min(...children.map(child => child.top)) - panelTop - divider,
        bottom: cardBottom - Math.max(...children.map(child => child.bottom)),
        overflow: panel.scrollWidth - panel.clientWidth,
      };
    });
    assert.equal(linkGeometry.divider, 1, 'The link-code panel has one divider');
    near(linkGeometry.top, 16, 'Link-code top inset');
    near(linkGeometry.bottom, 16, 'Link-code bottom inset');
    assert.ok(linkGeometry.overflow <= 1, 'Link code fits the card');

    messaging = {
      ...status,
      links: [{ channel: 'sms', channelName: 'SMS', status: 'connected', phone: '+14155550101', error: null }],
    };
    await page.reload();
    await card.getByRole('button', { name: 'Manage' }).click();
    await page.getByRole('menuitem', { name: 'Disconnect' }).click();
    await checkPhoneForm(phoneForm, width);
    await context.close();
    console.log(`PASS Messaging entry, link code, and disconnect at ${width}px ${theme}`);
  }
} finally {
  await browser.close();
  await server.close();
}
