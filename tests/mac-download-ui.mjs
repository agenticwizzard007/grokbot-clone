// Public downloads and all three web surfaces, including metadata outages.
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
const asset = 'https://github.com/agenticwizzard007/grokbot-clone/releases/download/mac-latest/Swarm-macOS.dmg';
try {
  // Exercise the actual production server and the Vite proxy with no session.
  for (const origin of [server.api, server.base]) for (const method of ['GET', 'HEAD']) {
    for (const [path, file] of [['/download/mac', 'Swarm-macOS.dmg'], ['/download/mac/checksums', 'SHA256SUMS']]) {
      const response = await fetch(origin + path, { method, redirect: 'manual', headers: { 'sec-fetch-site': 'cross-site' } });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get('location'), asset.replace('Swarm-macOS.dmg', file));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal(await response.text(), '');
    }
  }
  console.log('PASS public download routes: GET and HEAD, no auth, exact Location, no-store, production and dev proxy');
  for (const kind of ['unsigned', 'signed', 'unknown']) for (const width of [320, 390, 1280]) for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, colorScheme: theme });
    await context.addInitScript(theme => localStorage.setItem('swarm.theme', theme), theme);
    // Complete the real server redirect with a tiny attachment, never a live download.
    await context.route(asset, route => route.fulfill({ status: 200,
      headers: { 'content-type': 'application/x-apple-diskimage', 'content-disposition': 'attachment; filename="Swarm-macOS.dmg"' }, body: 'test-dmg' }));
    // Local HTTP and Vite allow development connections. Exercise the HTTPS
    // production connect-src so metadata checks cannot pass through that allowance.
    for (const url of [server.api + '/', server.base + '/', server.base + '/link']) await context.route(url, async route => {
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
    for (const surface of ['landing', 'link', 'computer']) {
      if (surface === 'computer') await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
      await page.goto(surface === 'landing' ? server.api : `${server.base}/${surface === 'link' ? 'link' : '#settings/computer'}`);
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
      assert.match(copy, /drag Swarm to Applications/);
      if (kind === 'unsigned') {
        assert.match(copy, /Control-click Swarm and choose Open/);
        assert.match(copy, /macOS 15 or later/);
        assert.match(copy, /Privacy & Security > Open Anyway/);
      } else assert.doesNotMatch(copy, /unsigned|Control-click|Open Anyway/);
      assert.equal(await guidance.getByRole('link', { name: 'Installation details' }).getAttribute('href'), 'https://github.com/agenticwizzard007/grokbot-clone/releases/tag/mac-latest');
      const download = surface === 'landing' ? page.getByRole('link', { name: 'Download for Mac', exact: true })
        : surface === 'link' ? page.getByTestId('link-mac-app') : page.locator('[data-swarm-mac-download] > a').first();
      assert.equal(await download.getAttribute('href'), '/download/mac');
      assert.equal(await download.getAttribute('download'), null, 'plain navigation preserves the attachment filename');
      assert.equal(await download.getAttribute('target'), null, 'one click stays in this tab');
      const attachment = page.waitForEvent('download');
      await download.click();
      assert.equal((await attachment).suggestedFilename(), 'Swarm-macOS.dmg');
      if (surface === 'landing') {
        const phone = page.locator('input[type=tel]');
        await phone.fill('+15555550123');
        assert.equal(await phone.inputValue(), '+15555550123', 'download leaves the form usable');
      } else assert.equal(await page.locator('.mac-download-footer').count(), 0);
      assert.equal(await page.evaluate(async () => {
        try { await fetch('https://api.github.com/user', { credentials: 'omit' }); return 'allowed'; }
        catch { return 'blocked'; }
      }), 'blocked', 'other GitHub paths stay outside connect-src');
      await guidance.scrollIntoViewIfNeeded();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no horizontal overflow');
      await page.screenshot({ path: `${out}/${surface}-${kind}-${width}-${theme}.png` });
      passed++;
    }
    await context.close();
  }
  for (const [url, userAgent] of [[server.api + '/signin', undefined], [server.api, 'SwarmNative/1.0 (macOS)']]) {
    const context = await browser.newContext({ userAgent });
    const page = await context.newPage();
    await page.goto(url);
    await page.locator('.signin').waitFor();
    assert.equal(await page.locator('.mac-download-footer').count(), 0, 'download footer is only on the public web homepage');
    await context.close();
  }
  console.log(`Mac download UI: ${passed} passed, 0 failed`);
} finally { await browser.close(); await server.close(); }
