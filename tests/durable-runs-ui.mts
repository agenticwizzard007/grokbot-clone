import { botSlug } from '../server/src/lib/user-routes.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { fixture } from './fixtures/durable-runs-harness.mts';
const f = await fixture();
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const evidence = path.resolve('.context/durable-runs');
fs.mkdirSync(evidence, { recursive: true });
try {
  const id = await f.send('write-fixture');
  await f.until(() => f.calls().includes('inflight'), 'write inflight');
  await f.stop(); await f.start();
  await f.until(() => f.rows().some(r => r.checkpoint?.jobId === id), 'checkpoint');
  const context = await browser.newContext();
  const login = await context.request.post(`${f.base}/api/auth/dev`, { data: { email: 'fixture@example.test', name: 'Fixture' } });
  assert.equal(login.status(), 200);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(botId => localStorage.setItem('swarm.selectedBot', botId), f.bot.id);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${f.base}/#bot/${botSlug(f.bot)}`);

    const card = page.locator(`[data-recovery-job="${id}"]`);
    await card.waitFor();
    for (const section of ['Completed', 'Unknown', 'Remaining']) await card.getByText(section, { exact: true }).waitFor();
    await card.locator('img').waitFor();
    assert.ok(await card.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0));
    await card.getByRole('button', { name: 'Resume', exact: true }).waitFor();
    await card.scrollIntoViewIfNeeded();
    const bounds = await card.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
    await page.screenshot({ path: `${evidence}/checkpoint-${width}.png` });
  }
  await page.locator(`[data-recovery-job="${id}"]`).getByRole('button', { name: 'Resume', exact: true }).click();
  await f.until(() => f.rows().some(r => r.text?.includes('Please confirm whether the message was sent.')), 'UI resumes verification');
  assert.equal(f.calls().filter(x => x === 'external-write').length, 1);
  assert.deepEqual(errors, []);
  console.log('PASS checkpoint UI at 1280px and 390px, Resume verifies without replay');
} finally { await browser.close(); await f.cleanup(); }

// fix2 F1/F4: a run resumed after a drain shows one run log that continues across a quiet divider, with no Retry.
const g = await fixture();
const browser2 = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
try {
  const id = await g.send('drain-fixture');
  await g.until(() => g.calls().includes('inflight'), 'action in flight');
  g.signal('SIGTERM'); await g.until(() => g.logs().includes('[shutdown] drain start'), 'drain');
  fs.writeFileSync(`${g.root}/release`, 'finish'); await g.until(g.exited, 'parked');
  await g.start(); await g.until(() => g.job(id).state === 'completed', 'resumed and completed');
  const context = await browser2.newContext();
  assert.equal((await context.request.post(`${g.base}/api/auth/dev`, { data: { email: 'fixture@example.test', name: 'Fixture' } })).status(), 200);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(botId => localStorage.setItem('swarm.selectedBot', botId), g.bot.id);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${g.base}/#bot/${botSlug(g.bot)}`);
    const log = page.locator(`[data-run-job="${id}"]`);
    await log.first().waitFor();
    assert.equal(await log.count(), 1, 'the resumed steps continue the same run log');
    if (!(await log.getAttribute('class'))?.includes('is-open')) await log.locator('.steps__toggle').click();
    const divider = log.locator('[data-resumed-divider]');
    await divider.waitFor();
    assert.equal((await divider.textContent())?.trim(), 'Resumed after an app update and restart');
    assert.match(await log.locator('.steps__toggle').textContent() ?? '', /Run log · 4 steps/);
    assert.equal(await log.getByText('Queued', { exact: true }).count(), 0, 'no stale queued step after completion');
    assert.equal(await page.locator('[data-resumed-note]').count(), 0, 'the note lives inside the run log');
    assert.equal(await page.getByRole('button', { name: 'Retry' }).count(), 0);
    await log.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${evidence}/resumed-run-log-${width}.png` });
  }
  assert.deepEqual(errors, []);
  console.log('PASS resumed run keeps one run log with a quiet divider and no Retry at 1280px and 390px');
} finally { await browser2.close(); await g.cleanup(); }
