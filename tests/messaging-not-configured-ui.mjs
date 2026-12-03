// Settings → Messaging on a server without a texting line explains why there is nothing to connect.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';

const evidence = path.resolve('.context/messaging-not-configured'); fs.mkdirSync(evidence, { recursive: true });
const server = await layoutServer();
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
try {
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, reducedMotion: 'reduce' });
    await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    await page.goto(`${server.base}/#settings/messaging`);
    const section = page.getByRole('region', { name: 'Phone connection' }).or(page.locator('section').filter({ has: page.getByRole('heading', { name: 'Phone connection', exact: true }) })).first();
    await section.getByText('Texting is not set up on this server yet. An administrator needs to enable it.', { exact: true }).waitFor();
    await section.getByText('Not set up', { exact: true }).waitFor();
    assert.equal(await section.getByRole('button', { name: 'Connect', exact: true }).count(), 0, 'No Connect action without a texting line');
    await page.screenshot({ path: path.join(evidence, `messaging-${width}.png`) });
    await context.close();
    console.log(`PASS Messaging not configured ${width}`);
  }
} finally { await browser.close(); await server.close(); }
