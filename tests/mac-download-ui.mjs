// mac-3/mac-4: both real download surfaces follow release metadata, including outages.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
process.env.SESSION_SECRET = 'mac-download-test';
const { connectSources } = await import('../server/src/security/request.ts');

const server = await layoutServer({ allFlags: true });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const api = 'https://api.github.com/repos/agenticwizzard007/grokbot-clone/releases/tags/mac-latest';
const out = '.context/mac-download-ui';
fs.mkdirSync(out, { recursive: true });
let passed = 0;
try {
  for (const kind of ['unsigned', 'signed', 'unknown']) for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    // Vite does not emit production CSP. Exercise its real connect-src directive so
    // metadata tests cannot pass merely because the dev server allows every host.
    for (const url of [server.base + '/', server.base + '/link']) await context.route(url, async route => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': `connect-src ${connectSources().join(' ')} ws://${new URL(server.base).host}` } });
    });
    await context.route(api, async route => {
      assert.equal(route.request().headers().cookie, undefined, 'release request must not include a session');
      if (kind === 'unknown') return route.fulfill({ status: 503, json: {} });
      await route.fulfill({ json: { tag_name: 'mac-latest', draft: false,
        name: `Swarm for Mac 1.0.0 (88)${kind === 'unsigned' ? ', unsigned fallback' : ''}`,
        assets: ['Swarm-macOS.dmg', 'release-manifest.json', ...(kind === 'signed' ? ['appcast.xml'] : [])].map(name => ({ name, state: 'uploaded' })),
      } });
    });
    const page = await context.newPage();
    for (const surface of ['link', 'computer']) {
      if (surface === 'computer') await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
      await page.goto(`${server.base}/${surface === 'link' ? 'link' : '#settings/computer'}`);
      // The local-computer fixture replaces the initial cloud placeholder after loading.
      // Wait for its disclosure before selecting guidance, which exists in both renders.
      if (surface === 'computer') await page.locator('details > summary').filter({ hasText: /^Device access$/ }).waitFor();
      const guidance = page.locator(`[data-mac-release="${kind}"]`).first();
      await guidance.waitFor({ state: 'attached' });
      const disclosure = guidance.locator('xpath=ancestor::details');
      if (await disclosure.count() && await disclosure.getAttribute('open') === null) await disclosure.locator('summary').click();
      await guidance.waitFor();
      const copy = await guidance.innerText();
      assert.match(copy, /macOS 14 or later/);
      assert.match(copy, /drag Swarm into Applications/);
      if (kind === 'unsigned') {
        assert.match(copy, /Control-click Swarm and choose Open/);
        assert.match(copy, /macOS 15 or later/);
        assert.match(copy, /Privacy & Security > Open Anyway/);
      } else assert.doesNotMatch(copy, /unsigned|Control-click|Open Anyway/);
      assert.equal(await guidance.getByRole('link', { name: 'Installation details' }).getAttribute('href'), 'https://github.com/agenticwizzard007/grokbot-clone/releases/tag/mac-latest');
      const download = surface === 'link' ? page.getByTestId('link-mac-app') : page.locator('[data-swarm-mac-download] > a').first();
      assert.equal(await download.getAttribute('href'), 'https://github.com/agenticwizzard007/grokbot-clone/releases/download/mac-latest/Swarm-macOS.dmg');
      assert.equal(await page.evaluate(async () => {
        try { await fetch('https://api.github.com/user', { credentials: 'omit' }); return 'allowed'; }
        catch { return 'blocked'; }
      }), 'blocked', 'other GitHub paths stay outside connect-src');
      await guidance.scrollIntoViewIfNeeded();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow');
      await page.screenshot({ path: `${out}/${surface}-${kind}-${width}.png` });
      passed++;
    }
    await context.close();
  }
  console.log(`Mac download UI: ${passed} passed, 0 failed`);
} finally { await browser.close(); await server.close(); }
