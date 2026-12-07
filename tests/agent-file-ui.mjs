import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const server = await layoutServer({ dist: 'web/dist' });
const db = new Database(server.dbPath);
const stamp = Date.now(), sourceId = server.fixture.bot.id;
db.prepare('UPDATE bots SET instructions=? WHERE id=?').run('Review the documentation. Cite the sources. password is fixture-password-for-ui', sourceId);
db.prepare('INSERT INTO skills(id,bot_id,name,description,body,created_at) VALUES(?,?,?,?,?,?)').run('ui-skill', sourceId, 'Research', 'Find reliable evidence.', 'Cite every source.', stamp);
db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES(?,?,?,?)').run('ui-memory', sourceId, 'Use concise paragraphs.', stamp);
db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES(?,?,?,?,?,?,1,?)').run('ui-routine', sourceId, 'Morning documentation review', 'Summarize changes.', '0 9 * * 1-5', 'UTC', stamp);
db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES(?,?,?,?,?,?,0,?)').run('ui-event', sourceId, 'New repository changes', 'Review the change.', 'event:GITHUB_PULL_REQUEST_EVENT', 'UTC', stamp);
db.close();
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
const screenshotDir = path.resolve('.context/agent-file'); fs.mkdirSync(screenshotDir, { recursive: true });
try {
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, acceptDownloads: true });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    const page = await context.newPage();
    const response = await page.request.get(`${server.base}/api/bots`); assert.ok(response.ok());
    const { bots } = await response.json(); const bot = bots.find(b => b.kind !== 'room' && !b.hidden);
    await page.goto(`${server.base}/#bot/${bot.id}/settings/general`);
    await page.getByRole('button', { name: 'Export agent', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Export agent', exact: true }).click();
    const review = page.getByRole('dialog', { name: 'Review export', exact: true });
    await review.getByRole('heading', { name: /items? (?:was|were) redacted/ }).waitFor();
    assert.ok(await review.getByText('Agent instructions', { exact: true }).count());
    assert.equal((await review.innerText()).includes('fixture-password-for-ui'), false);
    const reviewBounds = await review.evaluate(el => ({ left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, scroll: el.scrollWidth, client: el.clientWidth }));
    assert.ok(reviewBounds.left >= 0 && reviewBounds.right <= width + 1 && reviewBounds.scroll <= reviewBounds.client + 1, JSON.stringify(reviewBounds));
    await page.screenshot({ path: path.join(screenshotDir, `export-review-${width}.png`), fullPage: true, animations: 'disabled' });
    const downloadRequest = page.waitForRequest(request => /\/export\?review=/.test(request.url()));
    const pending = page.waitForEvent('download'); await review.getByRole('button', { name: 'Download', exact: true }).click(); const download = await pending;
    assert.ok(new URL((await downloadRequest).url()).searchParams.get('review'));
    assert.match(download.suggestedFilename(), /\.swarm-agent\.zip$/);
    const file = path.join(screenshotDir, `agent-${width}.zip`); await download.saveAs(file);
    assert.equal(fs.readFileSync(file).includes(Buffer.from('fixture-password-for-ui')), false);
    await page.screenshot({ path: path.join(screenshotDir, `export-${width}.png`), fullPage: true, animations: 'disabled' });
    // Open the Bots drawer on phones, where the sidebar is intentionally hidden.
    await page.goto(`${server.base}/#bot/${bot.id}`);
    if (width === 390) {
      const botsButton = page.getByRole('button', { name: /^(Bots|Your Bots|Open sidebar|Open navigation|Menu)$/ }).first();
      if (await botsButton.count()) await botsButton.click();
    }
    await page.getByRole('button', { name: 'Import agent', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Import agent', exact: true });
    await dialog.locator('input[type=file]').setInputFiles(file);
    await dialog.getByRole('heading', { name: 'Paused routines', exact: true }).waitFor();
    await page.screenshot({ path: path.join(screenshotDir, `preview-${width}.png`), fullPage: true, animations: 'disabled' });
    const bounds = await dialog.evaluate(el => ({ left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, scroll: el.scrollWidth, client: el.clientWidth }));
    assert.ok(bounds.left >= 0 && bounds.right <= width + 1 && bounds.scroll <= bounds.client + 1, JSON.stringify(bounds));
    const before = (await (await page.request.get(`${server.base}/api/bots`)).json()).bots.length;
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    const result = page.getByRole('dialog', { name: 'Agent imported', exact: true });
    await result.getByRole('button', { name: 'Review paused routines' }).waitFor();
    const title = result.getByRole('heading', { name: 'Agent imported', exact: true });
    await title.evaluate(el => { if (document.activeElement !== el) throw new Error('Import result title must receive focus'); });
    assert.ok((await title.boundingBox()).y >= 0);
    assert.ok(await result.getByRole('heading', { name: 'Event triggers to reconnect', exact: true }).count());
    assert.equal((await (await page.request.get(`${server.base}/api/bots`)).json()).bots.length, before + 1);
    await page.screenshot({ path: path.join(screenshotDir, `result-${width}.png`), fullPage: true, animations: 'disabled' });
    await result.getByRole('button', { name: 'Review paused routines' }).click();
    await page.waitForURL(/\/settings\/routines$/);
    await page.getByRole('button', { name: 'New routine', exact: true }).first().waitFor();
    assert.ok(await page.getByText('Morning documentation review', { exact: true }).count());
    assert.equal(await page.getByRole('switch', { name: 'Morning documentation review schedule on', exact: true }).isEnabled(), true);
    const reconnectNote = page.getByLabel('Imported event reconnect instructions', { exact: true });
    await reconnectNote.waitFor();
    assert.match(await reconnectNote.innerText(), /Connect GitHub, then recreate this event trigger/);
    await page.reload();
    await reconnectNote.waitFor();
    await reconnectNote.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(screenshotDir, `reconnect-settings-${width}.png`), fullPage: true, animations: 'disabled' });
    // Invalid input stays in the chooser and cannot submit an import.
    await page.goto(`${server.base}/#bot/${bot.id}`);
    if (width === 390) { const btn = page.getByRole('button', { name: /^(Bots|Your Bots|Open sidebar|Open navigation|Menu)$/ }).first(); if (await btn.count()) await btn.click(); }
    await page.getByRole('button', { name: 'Import agent', exact: true }).click();
    await page.getByRole('dialog', { name: 'Import agent', exact: true }).locator('input[type=file]').setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
    await page.getByRole('dialog', { name: 'Import agent', exact: true }).getByRole('alert').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Import', exact: true }).isDisabled(), true);
    await context.close();
    console.log(`Agent export/import UI passed at ${width}px`);
  }
} finally { await browser.close(); await server.close(); }
