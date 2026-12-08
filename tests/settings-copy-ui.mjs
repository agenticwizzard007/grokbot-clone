// Settings copy, time zone and Loops card checks on the local layout fixture. No live account or provider.
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const server = await layoutServer({ customization: true });
// Stored before the connect prompt: the old error text, with its retry.
const notice = 'Something went wrong: Connect a subscription in Settings → Models & access, or add a model key in Settings → API keys.';
// A row stored before the tab was renamed keeps its old wording in the database.
const legacy = 'Reconnect your computer bridge in Settings → Subscriptions.';
const db = new Database(server.dbPath);
try {
  const { generation, next_seq: seq, rev } = db.prepare('SELECT generation,next_seq,rev FROM bots WHERE id=?').get(server.fixture.bot.id);
  const insert = db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,?,?,?,?,?,?)');
  insert.run(server.fixture.bot.id, generation, seq, rev + 1, 'notice', JSON.stringify({ type: 'notice', text: legacy, tone: 'error', terminal: true }), Date.now() - 1000);
  insert.run(server.fixture.bot.id, generation, seq + 1, rev + 2, 'notice', JSON.stringify({ type: 'notice', text: notice, tone: 'error', terminal: true, retry: { text: 'Hello, what can you do?' } }), Date.now());
  db.prepare('UPDATE bots SET next_seq=?, rev=? WHERE id=?').run(seq + 2, rev + 2, server.fixture.bot.id);
} finally { db.close(); }
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });

try {
  for (const width of [390, 1280]) {
    // Exercise first-bootstrap capture independently at both sizes.
    const fixtureDb = new Database(server.dbPath);
    fixtureDb.prepare('UPDATE users SET timezone=NULL WHERE id=?').run(server.fixture.userId);
    fixtureDb.close();
    const context = await browser.newContext({ viewport: { width, height: 900 }, timezoneId: 'Europe/Malta', reducedMotion: 'reduce' });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    // Standalone has no platform administration, but discovery must return JSON instead of 404.
    const signup = await context.request.get(`${server.api}/api/platform/signup`);
    assert.equal(signup.status(), 200);
    assert.match(signup.headers()['content-type'], /application\/json/);
    assert.deepEqual(await signup.json(), { admin: false });
    assert.equal((await context.request.put(`${server.api}/api/platform/signup`, { data: { mode: 'open' } })).status(), 404, 'Standalone exposes no signup write handler');
    await context.addInitScript(id => localStorage.setItem('swarm.selectedBot', id), server.fixture.bot.id);
    // Record any notice paint that shows Markdown link syntax, from the very first frame.
    await context.addInitScript(() => {
      window.rawNoticeText = [];
      new MutationObserver(() => {
        for (const notice of document.querySelectorAll('.notice')) if (/\]\(#|\[Settings/.test(notice.textContent)) window.rawNoticeText.push(notice.textContent);
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    // Fix winter offset without stopping browser timers or network activity.
    await page.clock.setFixedTime(new Date('2026-12-08T12:00:00Z'));
    const errors = [], writes = [], captures = [];
    const capturedZone = { timezone: 'Europe/Malta', expectedUserId: server.fixture.userId };
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.url().endsWith('/api/auth/me') && request.method() !== 'GET') writes.push(request.postDataJSON()); });
    page.on('request', request => { if (request.url().endsWith('/api/account/timezone') && request.method() === 'POST') captures.push(request.postDataJSON()); });
    await page.route('**/api/handoff-settings', route => route.fulfill({ json: { settings: { enabled: true, agentHandoffs: 'team' } } }));
    await page.route('**/api/handoff-links?*', route => route.fulfill({ json: { links: [] } }));

    // 1. A stored no-model error is the owner-fixable connect prompt, not an error, and opens the existing tabs.
    const capture = page.waitForResponse(response => response.url().endsWith('/api/account/timezone') && response.request().method() === 'POST');
    await page.goto(`${server.base}/#bot/${server.fixture.bot.id}`);
    assert.equal((await capture).status(), 200, 'Bootstrap captures the browser zone');
    const card = page.locator('[data-testid="model-access-prompt"][data-variant="notice"]');
    const link = card.getByRole('link', { name: 'Connect a plan', exact: true });
    const keys = card.getByRole('link', { name: 'Add an API key', exact: true });
    await link.waitFor();
    await keys.waitFor();
    assert.equal(await link.getAttribute('href'), '#settings/subscriptions');
    assert.equal(await keys.getAttribute('href'), '#settings/keys');
    assert.equal(await page.locator('.notice.is-error').filter({ hasText: 'Connect a subscription' }).count(), 0, 'Not shown as an error');
    assert.doesNotMatch(await page.locator('.transcript').innerText(), /Something went wrong|Tap to retry/);
    // The thread already ends with the prompt, so the composer does not repeat it.
    assert.equal(await page.locator('[data-testid="model-access-prompt"][data-variant="dock"]').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.rawNoticeText), [], 'Raw Markdown syntax is never painted');
    assert.equal(await link.getAttribute('target'), null, 'The settings link stays in this tab');
    // The stored older wording shows the current tab name and opens the same tab.
    const old = page.locator('.notice.is-error').filter({ hasText: 'Reconnect your computer bridge' });
    assert.equal((await old.innerText()).trim(), 'Reconnect your computer bridge in Settings → Models & access.');
    assert.equal(await old.getByRole('link', { name: 'Settings → Models & access', exact: true }).getAttribute('href'), '#settings/subscriptions');
    await link.click();
    await page.waitForURL(/#settings\/subscriptions$/);
    await page.locator('.app-settings__page').waitFor();
    await page.waitForFunction(() => document.title === 'Settings · Models & access · Swarm');

    // 2. Bootstrap captures an unset zone; opening General/Account makes no further settings writes.
    await page.goto(`${server.base}/#settings/general`);
    const general = page.locator('.settings-general .layout-row').filter({ hasText: 'Time zone' });
    await general.waitFor();
    const themeRow = page.locator('.settings-general .layout-row').filter({ has: page.getByRole('radiogroup', { name: 'Theme', exact: true }) });
    for (const [theme, description] of [
      ['Dark', 'Dark uses a dark appearance.'],
      ['Light', 'Light uses a light appearance.'],
      ['System', 'System follows your device’s appearance.'],
    ]) {
      await themeRow.getByRole('radio', { name: theme, exact: true }).click();
      await themeRow.getByText(description, { exact: true }).waitFor();
      assert.equal(await themeRow.locator('.layout-row__subtitle').innerText(), description);
      assert.equal(await themeRow.getByRole('radio', { name: theme, exact: true }).getAttribute('aria-checked'), 'true');
      await themeRow.screenshot({ path: `.context/settings-theme-${theme.toLowerCase()}-${width}.png` });
    }
    assert.equal(await general.locator('.layout-row__subtitle').innerText(), '(UTC+01:00) Malta');
    await general.getByRole('button', { name: 'Change', exact: true }).click();
    await page.waitForURL(/#settings\/account$/);
    const account = page.getByRole('button', { name: /^Time zone:/ });
    assert.equal(await account.innerText(), '(UTC+01:00) Malta');
    // Sign out has its own section on phones only; desktop keeps it in the profile row menu.
    assert.equal(await page.locator('.account-signout').count(), width > 760 ? 0 : 1);
    const useBrowserZone = page.getByRole('button', { name: 'Use (UTC+01:00) Malta', exact: true });
    assert.equal(await useBrowserZone.count(), 0, 'A saved zone needs no fallback suggestion');
    assert.deepEqual(writes, [], 'Opening General and Account makes no settings writes beyond bootstrap capture');
    assert.deepEqual(captures, [capturedZone], 'Opening settings does not repeat bootstrap capture');

    // An explicit choice wins over the browser zone, including after another bootstrap.
    await account.click();
    await page.getByRole('combobox', { name: 'Search time zones', exact: true }).fill('Tokyo');
    const saveTokyo = page.waitForResponse(response => response.url().endsWith('/api/auth/me') && response.request().method() !== 'GET');
    await page.getByRole('option', { name: '(UTC+09:00) Tokyo', exact: true }).click();
    assert.equal((await saveTokyo).status(), 200);
    await page.reload();
    await page.getByRole('button', { name: 'Time zone: (UTC+09:00) Tokyo', exact: true }).waitFor();
    assert.equal(await useBrowserZone.count(), 0, 'A saved explicit choice is not replaced by the browser suggestion');
    await page.goto(`${server.base}/#settings/general`);
    await general.getByText('(UTC+09:00) Tokyo', { exact: true }).waitFor();
    assert.deepEqual(captures, [capturedZone], 'Bootstrap preserves an explicit saved zone');
    assert.deepEqual(writes, [{ timezone: 'Asia/Tokyo' }]);

    // The Use button remains useful if automatic capture is unavailable and the zone is still unset.
    const unsetDb = new Database(server.dbPath);
    unsetDb.prepare('UPDATE users SET timezone=NULL WHERE id=?').run(server.fixture.userId);
    unsetDb.close();
    await page.route('**/api/account/timezone', route => route.fulfill({ status: 503, json: { error: 'Capture temporarily unavailable' } }));
    const failedCapture = page.waitForResponse(response => response.url().endsWith('/api/account/timezone'));
    await page.reload();
    assert.equal((await failedCapture).status(), 503);
    await general.getByText('Not set (using UTC)', { exact: true }).waitFor();
    await general.getByRole('button', { name: 'Change', exact: true }).click();
    assert.equal(await account.innerText(), 'Not set (using UTC)');
    await useBrowserZone.waitFor();
    assert.deepEqual(writes, [{ timezone: 'Asia/Tokyo' }], 'Opening unset settings still makes no explicit save');
    const saveMalta = page.waitForResponse(response => response.url().endsWith('/api/auth/me') && response.request().method() !== 'GET');
    await useBrowserZone.click();
    assert.equal((await saveMalta).status(), 200);
    await page.getByRole('button', { name: 'Time zone: (UTC+01:00) Malta', exact: true }).waitFor();
    await page.unroute('**/api/account/timezone');
    await page.reload();
    await page.getByRole('button', { name: 'Time zone: (UTC+01:00) Malta', exact: true }).waitFor();
    await page.goto(`${server.base}/#settings/general`);
    await general.getByText('(UTC+01:00) Malta', { exact: true }).waitFor();
    assert.equal(await useBrowserZone.count(), 0);
    assert.deepEqual(writes, [{ timezone: 'Asia/Tokyo' }, { timezone: 'Europe/Malta' }]);
    assert.deepEqual(captures, [capturedZone, capturedZone], 'Explicit fallback save survives reload without another capture');

    // 3. The Loops card gives its disclosure row height and a divider on desktop; phone spacing is unchanged.
    await page.goto(`${server.base}/#settings/agents`);
    const open = page.getByRole('button', { name: 'Open Loops', exact: true });
    await open.waitFor();
    const geometry = await open.evaluate(button => {
      const card = button.closest('[data-layout="card"]'), summary = card.querySelector('.settings-disclosure > summary');
      const row = button.closest('.layout-row'), cardBox = card.getBoundingClientRect(), summaryBox = summary.getBoundingClientRect(), rowBox = row.getBoundingClientRect();
      return { summary: summaryBox.height, row: rowBox.height, divider: parseFloat(getComputedStyle(summary.parentElement).borderBottomWidth), summaryDivider: parseFloat(getComputedStyle(summary).borderBottomWidth),
        top: summaryBox.top - cardBox.top, bottom: cardBox.bottom - rowBox.bottom, left: summaryBox.left - cardBox.left, rowLeft: rowBox.left - cardBox.left };
    });
    assert.equal(geometry.row, 64, 'Loop activity keeps the settings row height');
    // Phones keep one black primary per screen: Open Loops is secondary there and the empty state is a sentence. Desktop is unchanged.
    assert.match(await open.getAttribute('class'), width > 760 ? /cfg-btn--primary/ : /cfg-btn--secondary/);
    await page.locator('.agents-links-empty').getByText(width > 760 ? 'No links' : 'No standing links yet', { exact: true }).waitFor();
    assert.equal(geometry.left, geometry.rowLeft, 'Disclosure and Loop activity share the card inset');
    if (width > 760) {
      assert.equal(geometry.summary, 64, 'Desktop disclosure is as tall as a settings row');
      assert.equal(geometry.divider, 1, 'Desktop disclosure is divided from Loop activity');
    } else {
      // Phones show the disclosure as a list row: 56px with a divider before Loop activity.
      assert.equal(geometry.summary, 56, 'Phone disclosure is a 56px row');
      assert.equal(geometry.summaryDivider, 1, 'Phone disclosure is divided from Loop activity');
    }
    await page.locator('.agents-settings summary').click();
    const limits = await page.locator('.agents-settings .settings-disclosure .layout-row').evaluateAll(rows => rows.map(row => parseFloat(getComputedStyle(row).marginTop)));
    assert.equal(limits.length, 6);
    if (width > 760) assert.deepEqual(limits, [0, 0, 0, 0, 0, 0], 'Desktop limit rows use row spacing alone');
    await page.locator('.agents-settings').screenshot({ path: `.context/settings-agents-loops-${width}.png` });
    assert.deepEqual(errors, []);
    await context.close();
    console.log(`PASS standalone signup, theme copy, time zone and Loops card at ${width}px`);
  }
} finally {
  await browser.close();
  await server.close();
}
