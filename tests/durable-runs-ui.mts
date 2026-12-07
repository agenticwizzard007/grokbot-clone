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
