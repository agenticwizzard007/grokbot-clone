// No plan and no API key, on the local layout fixture (it has neither). No live account or provider.
// 1. Before a send, the connect prompt sits above the composer and its buttons open the existing Settings tabs.
// 2. A send shows the message once and the connect prompt, never an error, a retry or a duplicate.
// 3. Tap to retry re-runs the request on the same message and never adds a user bubble.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const evidence = '.context/model-access'; fs.mkdirSync(evidence, { recursive: true });
const server = await layoutServer();
const botId = server.fixture.bot.id;
const dock = '[data-testid="model-access-prompt"][data-variant="dock"]';
const inline = '[data-testid="model-access-prompt"][data-variant="notice"]';

/** Writes a failed request (the user's message and its error notice with retry) like an older run left it. */
function seedFailure(text) {
  const db = new Database(server.dbPath);
  try {
    const { generation, next_seq: seq, rev } = db.prepare('SELECT generation,next_seq,rev FROM bots WHERE id=?').get(botId);
    const insert = db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES(?,?,?,?,?,?,?)');
    insert.run(botId, generation, seq, rev + 1, 'message', JSON.stringify({ type: 'message', role: 'user', text, audience: 'user' }), Date.now() - 1000);
    insert.run(botId, generation, seq + 1, rev + 2, 'notice', JSON.stringify({ type: 'notice', text: 'Something went wrong: Provider unavailable', tone: 'error', terminal: true, retry: { text }, audience: 'user' }), Date.now());
    db.prepare('UPDATE bots SET next_seq=?, rev=? WHERE id=?').run(seq + 2, rev + 2, botId);
    return seq + 1;
  } finally { db.close(); }
}
/** What the server's retry does to the notice: mark it as re-run on its original message. */
function markRetried(seq) {
  const db = new Database(server.dbPath);
  try {
    const { generation, rev } = db.prepare('SELECT generation,rev FROM bots WHERE id=?').get(botId);
    const body = JSON.parse(db.prepare('SELECT body FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, generation, seq).body);
    db.prepare('UPDATE rows SET body=?, updated_seq=? WHERE bot_id=? AND generation=? AND seq=?').run(JSON.stringify({ ...body, retriedJobId: 'fixture-retry-job' }), rev + 1, botId, generation, seq);
    db.prepare('UPDATE bots SET rev=? WHERE id=?').run(rev + 1, botId);
  } finally { db.close(); }
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
try {
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const label = `${width}-${theme}`;
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme, reducedMotion: 'reduce' });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    await context.addInitScript(([id, theme]) => { if (location.origin === 'null') return; localStorage.setItem('swarm.selectedBot', id); localStorage.setItem('swarm.theme', theme); }, [botId, theme]);
    // Each pass starts from an empty conversation.
    assert.equal((await context.request.post(`${server.base}/api/bots/${botId}/fresh`)).status(), 200);
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    const errors = [], sends = [], retries = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.method() !== 'POST') return;
      if (url.pathname === `/api/bots/${botId}/messages`) sends.push(request.postDataJSON());
      if (/\/rows\/\d+\/retry$/.test(url.pathname)) retries.push(url.pathname);
    });
    const chat = async () => {
      // A full load each time: going to the same hash would only be a same-document navigation.
      await page.goto('about:blank');
      await page.goto(`${server.base}/#bot/${botId}`);
      await page.locator('.composer__input:not([disabled])').waitFor();
    };

    // 1. Before any send: the prompt is above the composer, inside its width, and does not cover it.
    await chat();
    const prompt = page.locator(dock);
    await prompt.waitFor();
    assert.equal(await prompt.locator('strong').innerText(), 'Connect a plan to start chatting');
    assert.match(await prompt.locator('p').innerText(), /needs a Claude or ChatGPT plan, or your own API key, to reply\.$/);
    const connect = prompt.getByRole('link', { name: 'Connect a plan', exact: true });
    const addKey = prompt.getByRole('link', { name: 'Add an API key', exact: true });
    assert.equal(await connect.getAttribute('href'), '#settings/subscriptions');
    assert.equal(await addKey.getAttribute('href'), '#settings/keys');
    assert.match(await connect.getAttribute('class'), /btn--primary/);
    assert.match(await addKey.getAttribute('class'), /btn--secondary/);
    const [box, composer] = await Promise.all([prompt.boundingBox(), page.locator('.composer').boundingBox()]);
    assert.ok(box.y + box.height <= composer.y + 0.5, `${label}: the prompt sits above the composer`);
    assert.ok(box.x >= composer.x - 0.5 && box.x + box.width <= composer.x + composer.width + 0.5, `${label}: within the composer width`);
    assert.ok(box.x >= 0 && box.x + box.width <= width, `${label}: on screen`);
    // Scrolled to the end, the thread's last item clears the prompt (the thread reserves its height).
    await page.waitForFunction(() => document.querySelector('.transcript__dock-space'));
    const lastBottom = await page.locator('.transcript').evaluate(element => {
      element.scrollTop = element.scrollHeight;
      return [...element.querySelectorAll('.transcript__col > *')].at(-1).getBoundingClientRect().bottom;
    });
    assert.ok(lastBottom <= (await prompt.boundingBox()).y + 0.5, `${label}: the last item scrolls clear of the prompt`);
    await page.screenshot({ path: `${evidence}/${label}-before-send.png` });

    // The buttons open Models & access (where the plan connect cards are) and API keys.
    await connect.click();
    await page.waitForURL(/#settings\/subscriptions$/);
    await page.waitForFunction(() => document.title === 'Settings · Models & access · Swarm');
    await page.locator('.app-settings__page').waitFor();
    await chat();
    await page.locator(dock).getByRole('link', { name: 'Add an API key', exact: true }).click();
    await page.waitForURL(/#settings\/keys$/);
    await page.waitForFunction(() => document.title === 'Settings · API keys · Swarm');
    await chat();

    // 2. Sending anyway: one bubble and the connect prompt in the thread. No error, no retry.
    const text = `Hello, what can you do? (${label})`;
    await page.locator('.composer__input').fill(text);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.locator(inline).waitFor();
    assert.equal(await page.locator(inline).locator('strong').innerText(), 'Connect a plan to get a reply');
    assert.equal(await page.locator(inline).getByRole('link', { name: 'Connect a plan', exact: true }).getAttribute('href'), '#settings/subscriptions');
    assert.equal(await page.locator(inline).getByRole('link', { name: 'Add an API key', exact: true }).getAttribute('href'), '#settings/keys');
    // Long enough for any automatic retry to show up.
    await page.waitForTimeout(2500);
    assert.equal(await page.locator('.bubble.is-user').filter({ hasText: text }).count(), 1, `${label}: the message shows once`);
    assert.equal(await page.locator('.bubble.is-failed').count(), 0, `${label}: not shown as failed`);
    assert.equal(await page.locator('.failed-send, .notice.is-error').count(), 0);
    assert.doesNotMatch(await page.locator('.transcript').innerText(), /Something went wrong|Retried|Retrying|Tap to retry/);
    assert.equal(sends.length, 1, `${label}: one send, no automatic resend`);
    assert.deepEqual(retries, [], `${label}: no automatic retry`);
    assert.equal(await page.locator(dock).count(), 0, `${label}: the thread already ends with the prompt`);
    await page.screenshot({ path: `${evidence}/${label}-after-send.png` });

    // 3a. Tap to retry while there is still no plan or key: no new bubble, the connect prompt instead of an error.
    assert.equal((await context.request.post(`${server.base}/api/bots/${botId}/fresh`)).status(), 200);
    const failed = 'Summarize my notes.';
    const noticeSeq = seedFailure(failed);
    await chat();
    const caption = page.locator('.failed-send__retry');
    await caption.waitFor();
    assert.equal(await page.locator('.bubble.is-user').filter({ hasText: failed }).count(), 1);
    await caption.click();
    await page.locator(dock).waitFor();
    assert.equal(await page.locator('.bubble.is-user').filter({ hasText: failed }).count(), 1, `${label}: no duplicate on a refused retry`);
    assert.equal(await page.locator('.failed-send__error').count(), 0, 'shown as the connect prompt, not an error');
    assert.equal(sends.length, 1, 'Retry never sends a new message');
    assert.deepEqual(retries, [`/api/bots/${botId}/rows/${noticeSeq}/retry`]);

    // 3b. A retry the server accepts re-runs the same message: still one bubble, and its failure clears.
    await page.route(`**/api/bots/${botId}/rows/${noticeSeq}/retry`, async route => {
      markRetried(noticeSeq);
      await route.fulfill({ json: { jobIds: ['fixture-retry-job'], replayed: false } });
    });
    await caption.click();
    await page.locator('.failed-send__retry').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.bubble.is-user').filter({ hasText: failed }).count(), 1, `${label}: no duplicate after retry`);
    assert.equal(await page.locator('.bubble.is-failed').count(), 0);
    assert.doesNotMatch(await page.locator('.transcript').innerText(), /Retried|Tap to retry/);
    assert.equal(sends.length, 1, 'Retry never sends a new message');
    // A reload keeps it single.
    await chat();
    await page.locator('.bubble.is-user').filter({ hasText: failed }).waitFor();
    assert.equal(await page.locator('.bubble.is-user').filter({ hasText: failed }).count(), 1);
    assert.equal(await page.locator('.failed-send__retry').count(), 0);

    assert.deepEqual(errors, []);
    await context.close();
    console.log(`PASS model access prompt ${label}`);
  }
} finally {
  await browser.close();
  await server.close();
}
