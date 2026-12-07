import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

// Execute the exact native-injected script against DOM fixtures. No app account,
// computer connection, server API or native signing is involved.
const swift = readFileSync('apple/Swarm/iOS/MacLink.swift', 'utf8');
const source = /static let viewerScript = #"""\n([\s\S]*?)\n\s*"""#/.exec(swift)?.[1];
assert.ok(source);
let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] }); });
after(async () => { await browser?.close(); });

async function fixture(t, origin = 'https://swarm.example.test') {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  t.after(() => page.close());
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head>
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <style>.viewer { position: fixed; inset: 0; display: flex; flex-direction: column; }
    .viewer__top { min-height: 88px; }.viewer__screen { flex: 1; min-height: 0; }
    .viewer.is-mini { inset: auto; width: 200px; height: 140px; }</style></head>
    <body><input aria-label="Ordinary text"><main id="mount"></main></body></html>` }));
  await page.goto(origin);
  await page.evaluate(() => {
    window.notices = [];
    window.webkit = { messageHandlers: { swarmComputerScreen: { postMessage: value => window.notices.push(value) } } };
  });
  return page;
}
const install = (page, origin = 'https://swarm.example.test') => page.evaluate(`(${source})(${JSON.stringify(origin)})`);
const viewer = page => page.evaluate(() => {
  document.querySelector('#mount').innerHTML = '<section class="viewer"><header class="viewer__top">Computer</header><div class="viewer__screen">Screen</div><footer class="viewer__bar">Take over</footer></section>';
});
const state = async (page, value) => page.waitForFunction(value => window.notices.at(-1)?.fullscreen === value, value);

test('native chrome follows full viewer, minimize, restore and close without duplicating installation', async t => {
  const page = await fixture(t);
  await install(page);
  await state(page, false);
  const styles = await page.locator('style').count();
  await viewer(page);
  await state(page, true);
  await install(page);
  assert.equal(await page.locator('style').count(), styles);
  await page.locator('.viewer').evaluate(e => e.classList.add('is-mini'));
  await state(page, false);
  assert.equal(await page.locator('.viewer').evaluate(e => e.getBoundingClientRect().height), 140);
  await page.locator('.viewer').evaluate(e => e.classList.remove('is-mini'));
  await state(page, true);
  await page.locator('.viewer').evaluate(e => e.remove());
  await state(page, false);
});

test('viewer fits landscape and the keyboard-visible viewport, including its scroll offset', async t => {
  const page = await fixture(t);
  await install(page);
  await viewer(page);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForFunction(() => document.querySelector('.viewer').getBoundingClientRect().height === visualViewport.height);
  assert.equal(await page.locator('.viewer__top').evaluate(e => getComputedStyle(e).minHeight), '44px');
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 210 });
    Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, value: 24 });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  assert.deepEqual(await page.locator('.viewer').evaluate(e => ({ height: e.getBoundingClientRect().height, top: e.getBoundingClientRect().top })), { height: 210, top: 24 });
});

test('Mac full-screen uses the same presentation contract while inline Mac keeps native chrome', async t => {
  const page = await fixture(t);
  await install(page);
  await page.evaluate(() => { document.querySelector('#mount').innerHTML = '<div class="mac-screen"><div class="mac-screen__canvas"></div></div>'; });
  await state(page, false);
  await page.evaluate(() => {
    const viewer = document.createElement('section'); viewer.className = 'viewer mac-fullscreen';
    document.querySelector('#mount').append(viewer);
    viewer.append(document.querySelector('.mac-screen'));
  });
  await state(page, true);
  await page.locator('.viewer').evaluate(e => e.remove());
  await state(page, false);
});

test('touch zoom is suppressed only on control surfaces and ordinary page zoom is retained', async t => {
  const page = await fixture(t);
  const viewport = await page.locator('meta[name=viewport]').getAttribute('content');
  await install(page);
  await viewer(page);
  assert.equal(await page.locator('.viewer__screen').evaluate(e => getComputedStyle(e).touchAction), 'auto');
  await page.locator('.viewer').evaluate(e => e.classList.add('is-control'));
  assert.equal(await page.locator('.viewer__screen').evaluate(e => getComputedStyle(e).touchAction), 'none');
  assert.equal(await page.locator('input').evaluate(e => getComputedStyle(e).touchAction), 'auto');
  assert.equal(await page.locator('meta[name=viewport]').getAttribute('content'), viewport);
  await page.evaluate(() => document.querySelector('#mount').insertAdjacentHTML('beforeend', '<div class="mac-screen is-control"><div class="mac-screen__canvas"></div></div>'));
  assert.equal(await page.locator('.mac-screen__canvas').evaluate(e => getComputedStyle(e).touchAction), 'none');
});

test('other origins and child frames cannot change native presentation', async t => {
  const page = await fixture(t, 'https://other.example.test');
  const styles = await page.locator('style').count();
  await install(page);
  assert.equal(await page.locator('style').count(), styles);
  assert.deepEqual(await page.evaluate(() => window.notices), []);
  await page.evaluate(() => { const frame = document.createElement('iframe'); frame.srcdoc = '<p>Child</p>'; document.body.append(frame); });
  const frame = page.frames().find(f => f !== page.mainFrame());
  await frame.waitForSelector('p');
  await frame.evaluate(`(${source})(location.origin)`);
  assert.equal(await frame.evaluate(() => !!window.__swarmIOSComputerScreen), false);
});

test('teardown removes observers, style and viewport adjustments', async t => {
  const page = await fixture(t);
  const styles = await page.locator('style').count();
  await install(page);
  await viewer(page);
  await state(page, true);
  const count = await page.evaluate(() => { window.__swarmIOSComputerScreen.dispose(); return window.notices.length; });
  await page.locator('.viewer').evaluate(e => e.remove());
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  assert.equal(await page.evaluate(() => window.notices.length), count);
  assert.equal(await page.locator('style').count(), styles);
  assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--swarm-ios-viewer-height')), '');
});
