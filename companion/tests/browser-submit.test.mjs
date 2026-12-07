// Cloud browser adapter fix round 3: every way of submitting a slow form (click, type with submit, press Enter)
// sends the form exactly once and returns a success result, never an error that invites a retry.
// Real companion --multi, pinned Playwright MCP and headed Chrome against a local fixture server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { startProbe, resultText } from '../../scripts/browser-latency-probe.mjs';

const page = (title, body) => `<!doctype html><title>${title}</title><body><main>${body}</main></body>`;

test('slow form submits: click, type submit and press Enter each POST once and succeed', { timeout: 240000 }, async t => {
  const posts = [];
  const timers = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    res.setHeader('content-type', 'text/html');
    if (url.pathname === '/no-content') { posts.push(req.url); res.statusCode = 204; return res.end(); }
    if (url.pathname === '/file') { posts.push(req.url); res.setHeader('content-type', 'application/octet-stream'); res.setHeader('content-disposition', 'attachment; filename="fixture.bin"'); return res.end('fixture'); }
    if (url.pathname === '/links') return res.end(page('Links fixture', '<a id="empty" href="/no-content">No content</a> <a id="file" href="/file">Download</a><p>Links fixture</p>'));
    if (req.method === 'POST' && url.pathname === '/submit') {
      posts.push(req.url);
      const timer = setTimeout(() => { timers.delete(timer); res.end(page('Submitted fixture', '<h1>Order received</h1>')); }, Number(url.searchParams.get('ms')));
      timers.add(timer);
      return;
    }
    res.end(page('Form fixture', `<form method="post" action="/submit?ms=${Number(url.searchParams.get('ms'))}"><label>Item <input id="item" name="item"></label><button id="send">Send order</button></form>`));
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
  const submits = {
    click: () => browser('browser_click', { target: '#send' }),
    'type submit': () => browser('browser_type', { target: '#item', text: 'Fixture', submit: true }),
    'press Enter': async () => {
      await browser('browser_type', { target: '#item', text: 'Fixture' });
      return browser('browser_press_key', { key: 'Enter' });
    },
  };
  await t.test('a navigation that ends without a new page (204, download) is not reported as still loading', async () => {
    await browser('browser_navigate', { url: `${base}/links` });
    for (const target of ['#empty', '#file']) {
      posts.length = 0;
      const started = performance.now();
      const r = await browser('browser_click', { target });
      const text = resultText(r);
      assert.equal(r.isError, false, text);
      assert.equal(posts.length, 1);
      assert.doesNotMatch(text, /still loading|Loading URL/);
      assert.ok(performance.now() - started < 3000, `${target} returned without waiting for a commit`);
    }
  });
  for (const ms of [4000, 7000]) {
    for (const [how, submit] of Object.entries(submits)) {
      await t.test(`${how} with a ${ms / 1000} s POST`, async () => {
        await browser('browser_navigate', { url: `${base}/form?ms=${ms}` });
        posts.length = 0;
        const started = performance.now();
        const r = await submit();
        const took = performance.now() - started;
        const text = resultText(r);
        if (process.env.SWARM_TEST_VERBOSE) console.log(how, ms, Math.round(took), JSON.stringify(text.slice(0, 400)));
        assert.equal(r.isError, false, text);
        assert.doesNotMatch(text, /TimeoutError|Timeout \d+ms exceeded|Execution context was destroyed|### Error/);
        assert.equal(posts.length, 1, 'the form was submitted exactly once');
        if (ms > 5000) assert.ok(took < ms - 500, `returns before the slow page arrives (${Math.round(took)} ms)`);
        if (!/Order received/.test(text)) {
          assert.match(text, /performed and the page is still loading/);
          assert.match(text, /Do not repeat it/);
          assert.match(text, /(Loading|Page) URL: http:\/\/127\.0\.0\.1:\d+\/submit\?ms=/, "the result names the submitted page");
        }
        await browser('browser_wait_for', { text: 'Order received', time: 10 });
        assert.match(resultText(await browser('browser_snapshot')), /Order received/);
        assert.equal(posts.length, 1, 'still exactly one POST after the page loaded');
      });
    }
  }
});
