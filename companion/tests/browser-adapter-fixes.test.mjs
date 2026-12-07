// Cloud browser adapter fix round 1 (real companion --multi, pinned Playwright MCP, headed Chrome on Xvfb).
// Fixtures run on a local HTTP server; no external site or model is used.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import { startProbe, resultText } from '../../scripts/browser-latency-probe.mjs';
import { cloudAdapterSha256, CLOUD_MCP_ARGS } from '../swarm-companion.mjs';

const page = (title, body) => `<!doctype html><title>${title}</title><body><main>${body}</main></body>`;
const within = (p, ms, label) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} did not return within ${ms} ms`)), ms).unref())]);

test('cloud browser adapter: late dialogs, slow submits and field-region refs', { timeout: 120000 }, async t => {
  const posts = [];
  const timers = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url.startsWith('/submit')) {
      posts.push(req.url);
      const delay = Number(new URL(req.url, 'http://x').searchParams.get('ms'));
      const timer = setTimeout(() => { timers.delete(timer); res.setHeader('content-type', 'text/html'); res.end(page('Submitted fixture', '<h1>Order received</h1>')); }, delay);
      timers.add(timer);
      return;
    }
    res.setHeader('content-type', 'text/html');
    if (req.url === '/dialog') {
      // The alert opens while the adapter reads the page after the click settled: the timer's busy loop
      // holds the page's main thread across the settle window, so the post-action evaluate is queued behind it.
      return res.end(page('Dialog fixture', `<button id="late" onclick="setTimeout(() => { const s = Date.now(); while (Date.now() - s < 400) {} alert('Late fixture dialog'); }, 50)">Open later</button><p>Dialog fixture</p>`));
    }
    const ms = req.url === '/form-slow' ? 6500 : 4500;
    res.end(page('Form fixture', `<form method="post" action="/submit?ms=${ms}"><label>Item <input id="item" name="item"></label><button id="send">Send order</button></form><button id="other">Other button</button>`));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const probe = await startProbe();
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
    await probe.close();
  });
  const browser = probe.browser;

  await t.test('a dialog that opens after a click settles never wedges the browser', async () => {
    await browser('browser_navigate', { url: `${base}/dialog` });
    const started = performance.now();
    const click = await within(browser('browser_click', { target: '#late' }), 8000, 'browser_click');
    assert.equal(click.isError, false);
    assert.match(resultText(click), /Late fixture dialog/);
    assert.match(resultText(click), /browser_handle_dialog/);
    const handled = await within(browser('browser_handle_dialog', { accept: true }), 8000, 'browser_handle_dialog');
    assert.equal(handled.isError, false, resultText(handled));
    assert.ok(performance.now() - started < 8000);
    const after = resultText(await browser('browser_snapshot'));
    assert.match(after, /Dialog fixture/);
  });

  await t.test('a submit slower than 4.5 s completes on the restored 5 s action budget, once', async () => {
    await browser('browser_navigate', { url: `${base}/form` });
    posts.length = 0;
    const r = await browser('browser_click', { target: '#send' });
    assert.equal(r.isError, false, resultText(r));
    assert.doesNotMatch(resultText(r), /TimeoutError|Timeout \d+ms exceeded/);
    assert.equal(posts.length, 1);
  });

  await t.test('a submit slower than the action budget reports submitted and still loading, never a retryable error', async () => {
    await browser('browser_navigate', { url: `${base}/form-slow` });
    posts.length = 0;
    const r = await browser('browser_click', { target: '#send' });
    const text = resultText(r);
    assert.equal(r.isError, false, text);
    assert.doesNotMatch(text, /TimeoutError|Timeout \d+ms exceeded/);
    assert.match(text, /performed and the page is still loading/);
    assert.match(text, /Do not repeat it/);
    await browser('browser_wait_for', { text: 'Order received', time: 5 });
    assert.match(resultText(await browser('browser_snapshot')), /Order received/);
    assert.equal(posts.length, 1, 'the form was submitted exactly once');
  });

  await t.test('a field-region observation keeps refs from the full page usable', async () => {
    const nav = resultText(await browser('browser_navigate', { url: `${base}/form` }));
    const other = nav.match(/button "Other button" \[ref=(\w+)\]/)?.[1];
    const item = nav.match(/textbox "Item" \[ref=(\w+)\]/)?.[1];
    assert.ok(other && item, nav);
    for (const target of ['#item', item]) {
      const typed = resultText(await browser('browser_type', { target, text: 'Fixture' }));
      assert.match(typed, /Field region/);
      assert.match(typed, /textbox "Item"/);
      assert.doesNotMatch(typed, /Other button/, 'the region is the field\'s form, not the page');
      const click = await browser('browser_click', { target: other });
      assert.equal(click.isError, false, resultText(click));
      assert.doesNotMatch(resultText(click), /not found in the current page snapshot/);
    }
  });
});

test('the committed latency artifact was measured with the shipped adapter and its MCP flags', () => {
  const artifact = JSON.parse(fs.readFileSync(new URL('../../docs/performance/browser-latency-after.json', import.meta.url), 'utf8'));
  assert.match(artifact.companionSha256, /^[0-9a-f]{64}$/);
  assert.equal(artifact.adapterSha256, cloudAdapterSha256(), 'the adapter changed: re-run scripts/browser-latency-probe.mjs --local and update docs/performance');
  assert.equal(CLOUD_MCP_ARGS[CLOUD_MCP_ARGS.indexOf('--timeout-action') + 1], '5000', 'actions keep the stock 5 second budget');
});
