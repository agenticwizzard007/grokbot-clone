// Local production app with a synthetic approval. No live sign-in or tool execution.
// Details opens to a plain summary; the raw JSON is hidden until Raw is opened.
import assert from 'node:assert/strict';
import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { preview } from '../web/node_modules/vite/dist/node/index.js';
import { chromium } from 'playwright';

const evidence = '.context/approval-details';
await mkdir(evidence, { recursive: true });
const outDir = path.resolve(evidence, 'dist');
await cp('web/dist', outDir, { recursive: true });
const vite = await preview({ root: path.resolve('web'), build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
process.env.UI_ORIGIN = `http://127.0.0.1:${vite.httpServer.address().port}`;
const { fixturePage, origin } = await import('./qa-r3-work-fixture.mjs');
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const secret = 'fixture-secret-value-0001';
const longNote = `${'Plain words for the reviewer. '.repeat(12)}FINAL WORDS`;
const args = {
  project_title: 'Quarterly release', notify_team: true, archived: false, priority: 2,
  labels: ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta'],
  owner: { displayName: 'Fixture Owner', email: 'owner@example.test' },
  api_key: secret, release_note: longNote,
};
const expected = [
  'Project title: Quarterly release', 'Notify team: Yes', 'Archived: No', 'Priority: 2',
  'Labels: alpha, beta, gamma, delta, epsilon and 2 more',
  'Owner: display name Fixture Owner, email owner@example.test', 'Api key: Hidden',
];
try {
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const { page, fixture, errors, writes } = await fixturePage(browser, { width, height: 900 }, { colorScheme: theme });
    await page.addInitScript(theme => localStorage.setItem('swarm.theme', theme), theme);
    fixture.bots[0].onboarding = { status: 'active', revision: 1 };
    const body = { type: 'card', card: 'approval', approvalId: 'details-fixture', title: 'Allow Fixture Bot to create a release?', detail: '', tool: 'FIXTUREAPP_CREATE_RELEASE', toolkit: 'fixtureapp', toolkitName: 'Fixture App', args, status: 'pending' };
    fixture.respond = async ({ path }) => {
      if (path.endsWith('/rows')) return { json: { generation: 1, rows: [{ botId: 'coordinator', generation: 1, seq: 1, updatedSeq: 1, kind: 'card', audience: 'user', createdAt: Date.now(), body }] } };
      if (path.endsWith('/suggested-apps')) return { json: { suggestions: [] } };
      // Background usage refresh, unrelated to the approval.
      if (path === '/api/usage/connections/refresh') return { status: 202, json: { ok: true } };
      return null;
    };
    try {
      await page.goto(`${origin}/#bot/coordinator`);
      const card = page.locator('.approval-card');
      await card.locator('.tool-preview').waitFor();
      const details = card.locator('details.tool-preview__details');
      const summary = details.locator(':scope > summary');
      const plain = details.locator('.approval-details__list');
      const raw = details.locator('details.approval-details__raw');
      const pre = raw.locator('pre');
      // Closed by default: neither the summary nor the JSON is visible.
      assert.equal(await details.evaluate(el => el.open), false);
      assert.equal(await plain.isVisible(), false);
      assert.equal(await pre.isVisible(), false);
      // Keyboard: focus the native summary and open it with Enter.
      await summary.focus();
      await page.keyboard.press('Enter');
      await plain.waitFor({ state: 'visible' });
      assert.equal(await details.evaluate(el => el.open), true);
      // Plain summary first, raw JSON still hidden.
      const items = (await plain.locator('li').allInnerTexts()).map(text => text.replace(/\s+/g, ' ').trim());
      assert.deepEqual(items.slice(0, expected.length), expected);
      assert.equal(await pre.isVisible(), false, 'raw JSON stays hidden until Raw is opened');
      assert.equal(await raw.evaluate(el => el.open), false);
      assert.ok(!(await details.innerText()).includes(secret), 'secret is hidden in the plain summary');
      assert.ok(!(await details.innerText()).includes('"project_title"'));
      const order = await details.evaluate(el => {
        const list = el.querySelector('.approval-details__list'), rawToggle = el.querySelector('.approval-details__raw');
        return !!(list.compareDocumentPosition(rawToggle) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      assert.equal(order, true, 'plain summary comes before Raw');
      // Accessible names come from native elements.
      assert.equal((await raw.locator(':scope > summary').innerText()).trim(), 'Raw');
      // Long values: 300 characters then Show more, which reveals the rest.
      const noteLine = plain.locator('li').filter({ hasText: 'Release note:' });
      const more = noteLine.getByRole('button', { name: 'Show more' });
      assert.equal(await more.getAttribute('aria-expanded'), 'false');
      assert.ok(!(await noteLine.innerText()).includes('FINAL WORDS'));
      await more.focus(); await page.keyboard.press('Enter');
      await noteLine.getByRole('button', { name: 'Show less' }).waitFor();
      assert.ok((await noteLine.innerText()).includes('FINAL WORDS'));
      await card.screenshot({ path: `${evidence}/summary-${width}-${theme}.png` });
      // Raw opens by keyboard and shows the exact arguments.
      await raw.locator(':scope > summary').focus();
      await page.keyboard.press('Enter');
      await pre.waitFor({ state: 'visible' });
      assert.deepEqual(JSON.parse(await pre.innerText()), args);
      await card.screenshot({ path: `${evidence}/raw-${width}-${theme}.png` });
      // Fits the viewport and nothing was written or approved.
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const box = await details.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width + 0.5, 'Details fits the width');
      const background = write => write.path.endsWith('/suggested-apps') || write.path === '/api/usage/connections/refresh';
      assert.deepEqual(errors.filter(error => !error.includes('/api/usage/connections/refresh')), []);
      assert.deepEqual(writes.filter(write => !background(write)), [], 'nothing is approved or written');
      console.log(`PASS approval details ${width} ${theme}: plain summary first, Show more, raw JSON only behind Raw`);
    } finally { await page.context().close(); }
  }
} finally { await browser.close(); await new Promise(resolve => vite.httpServer.close(resolve)); }
