// Cloud browser adapter fix round 3: every way of submitting a slow form (click, type with submit, press Enter)
// sends the form exactly once and returns a success result, never an error that invites a retry.
// Real companion --multi, pinned Playwright MCP and headed Chrome against a local fixture server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import { startProbe, resultText } from '../../scripts/browser-latency-probe.mjs';

/** SIGKILL the Chrome browser process listening on this DevTools port; how many were killed. No pkill: its
 *  option parsing differs between procps versions. */
function killChrome(port) {
  let n = 0;
  for (const pid of fs.readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
    let args;
    try { args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { continue; }
    if (args.includes(`--remote-debugging-port=${port}`)) { try { process.kill(Number(pid), 'SIGKILL'); n++; } catch { /* gone */ } }
  }
  return n;
}

const page = (title, body) => `<!doctype html><title>${title}</title><body><main>${body}</main></body>`;

test('slow form submits: click, type submit and press Enter each POST once and succeed', { timeout: 240000 }, async t => {
  const posts = [];
  const killed = [];
  const timers = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    res.setHeader('content-type', 'text/html');
    if (url.pathname === '/no-content') { posts.push(req.url); res.statusCode = 204; return res.end(); }
    if (url.pathname === '/file') { posts.push(req.url); res.setHeader('content-type', 'application/octet-stream'); res.setHeader('content-disposition', 'attachment; filename="fixture.bin"'); return res.end('fixture'); }
    if (url.pathname === '/landed') return setTimeout(() => res.end(page('Landed fixture', '<h1>Order received</h1>')), 300);
    if (url.pathname === '/opener') return res.end(page('Opener fixture', `<button id="open" onclick="window.open('/form?ms=${Number(url.searchParams.get('ms'))}&${url.searchParams.get('kill') ? 'kill' : 'close'}=1')">Open checkout</button>`));
    if (url.pathname === '/links') return res.end(page('Links fixture', '<a id="empty" href="/no-content">No content</a> <a id="file" href="/file">Download</a><p>Links fixture</p>'));
    if (req.method === 'POST' && url.pathname === '/submit') {
      posts.push(req.url);
      // crash=1: the whole browser dies while the submit is in flight (a crash, or the machine killed it).
      // crash=after: the response arrives and the browser dies while the new page is being read.
      if (url.searchParams.get('crash')) {
        const after = url.searchParams.get('crash') === 'after';
        if (after) res.end(page('Submitted fixture', '<h1>Order received</h1>'));
        const timer = setTimeout(() => {
          timers.delete(timer);
          killed.push(killChrome(cdpPort()));
        }, after ? 60 : 300);
        timers.add(timer);
        return;
      }
      // kill=1: the tab is closed while its submit is in flight (the browser or another tool closed it).
      if (url.searchParams.get('kill')) {
        const timer = setTimeout(async () => {
          timers.delete(timer);
          const port = cdpPort();
          const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page' && /\/form\?.*kill=1/.test(t.url));
          if (target) await fetch(`http://127.0.0.1:${port}/json/close/${target.id}`);
          // The response never comes; destroying the connection would make Chrome retry the POST on a new one.
        }, 300);
        timers.add(timer);
        return;
      }
      // close=1: the response closes its window (a checkout popup), so the page being read is gone.
      // hop=1: the response replaces itself by script, so the document being read is destroyed.
      const body = url.searchParams.get('close') ? '<h1>Order received</h1><script>window.close()</script>'
        : url.searchParams.get('hop') ? '<p>Redirecting</p><script>location.replace("/landed")</script>' : '<h1>Order received</h1>';
      const timer = setTimeout(() => { timers.delete(timer); res.end(page('Submitted fixture', body)); }, Number(url.searchParams.get('ms')));
      timers.add(timer);
      return;
    }
    const extra = ['close', 'hop', 'kill', 'crash'].filter(k => url.searchParams.get(k)).map(k => `&${k}=${encodeURIComponent(url.searchParams.get(k))}`).join('');
    res.end(page('Form fixture', `<form method="post" action="/submit?ms=${Number(url.searchParams.get('ms'))}${extra}"><label>Item <input id="item" name="item"></label><button id="send">Send order</button></form><button id="helper" type="button" onclick="window.open('/links')">Open help</button>`));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  let probe;
  probe = await startProbe();
  // The screen's DevTools port, read once: the companion log keeps only its last 8000 characters.
  let port = null;
  const cdpPort = () => {
    port ??= 9200 + Number(probe.logs().match(/Screen :(\d+) ready/)?.[1]);
    assert.ok(Number.isInteger(port), 'the screen display is known');
    return port;
  };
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
  // The same submits without asserting success: when the browser dies, the result is checked by hand.
  const call = (tool, args) => probe.rpc('browser', { tool, args });
  const rawSubmits = {
    click: () => call('browser_click', { target: '#send' }),
    'type submit': () => call('browser_type', { target: '#item', text: 'Fixture', submit: true }),
    'press Enter': async () => {
      await browser('browser_type', { target: '#item', text: 'Fixture' });
      return call('browser_press_key', { key: 'Enter' });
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
  // Chrome shows another tab while the Bot's current tab stays the form: a window the page opened, or the startup
  // about:blank tab that a slow Chrome opens after Playwright already made its own page. A background tab gets no
  // animation frames (clicks never become "stable") and no key presses (Enter submits nothing).
  for (const [front, show] of [
    ['a popup the page opened', () => browser('browser_click', { target: '#helper' })],
    ['a blank tab Chrome opened', () => fetch(`http://127.0.0.1:${cdpPort()}/json/new?about:blank`, { method: 'PUT' }).then(r => assert.ok(r.ok))],
  ]) await t.test(`a slow submit works while ${front} is in front`, async () => {
    for (const [how, submit] of Object.entries(submits)) {
      await browser('browser_navigate', { url: `${base}/form?ms=4000` });
      await show();
      posts.length = 0;
      const r = await submit();
      const text = resultText(r);
      assert.equal(r.isError, false, text);
      assert.doesNotMatch(text, /TimeoutError|Timeout \d+ms exceeded/);
      assert.equal(posts.length, 1, `${how}: the form was submitted exactly once`);
      assert.match(text, /Order received|performed and the page is still loading/);
      const tabs = resultText(await browser('browser_tabs', { action: 'list' }));
      const extra = tabs.match(/^- (\d+): (?!\(current\))/m)?.[1];
      if (extra) await browser('browser_tabs', { action: 'close', index: Number(extra) });
    }
  });
  for (const [mode, query] of [['response closes its popup', ''], ['tab is closed while it is in flight', '&kill=1']]) await t.test(`a submit whose ${mode} reports the submit, never an error`, async () => {
    for (const [how, submit] of Object.entries(submits)) {
      await browser('browser_navigate', { url: `${base}/opener?ms=1000${query}` });
      await browser('browser_click', { target: '#open' });
      // Select the popup by its URL: a stray startup about:blank tab can also be open.
      const listed = resultText(await browser('browser_tabs', { action: 'list' }));
      const index = listed.match(/^- (\d+): .*\/form\?ms=/m)?.[1];
      assert.ok(index, listed);
      await browser('browser_tabs', { action: 'select', index: Number(index) });
      posts.length = 0;
      const r = await submit();
      const text = resultText(r);
      if (process.env.SWARM_TEST_VERBOSE) console.log(mode, how, JSON.stringify(text.slice(0, 400)));
      assert.equal(r.isError, false, text);
      assert.doesNotMatch(text, /Target page, context or browser has been closed|Target closed|### Error/);
      assert.equal(posts.length, 1, `${how}: the form was submitted exactly once`);
      assert.match(text, /The action was performed/);
      // The popup is gone; the Bot carries on in the opener.
      const tabs = resultText(await browser('browser_tabs', { action: 'list' }));
      assert.doesNotMatch(tabs, /Form fixture|Submitted fixture/, tabs);
      assert.match(tabs, /Opener fixture/);
    }
  });
  for (const when of ['before', 'after']) await t.test(`a submit whose browser dies ${when} its response arrives reports the submit, and the next call works`, async () => {
    for (const [how, submit] of Object.entries(rawSubmits)) {
      await browser('browser_navigate', { url: `${base}/form?ms=1000&crash=${when}` });
      posts.length = 0;
      killed.length = 0;
      const r = await submit();
      const text = resultText(r);
      await new Promise(resolve => setTimeout(resolve, 400));
      assert.ok(killed.length === 1 && killed[0] >= 1, `the browser was killed (${JSON.stringify(killed)})`);
      if (process.env.SWARM_TEST_VERBOSE) console.log('crash', when, how, JSON.stringify(text.slice(0, 400)));
      assert.equal(posts.length, 1, `${how}: the form was submitted exactly once`);
      // The POST reached the server before the browser died, so the submit was sent: never an error or an empty
      // result. The browser may die before the result is read (the submit message) or just after (the new page).
      assert.ok(text.trim(), `${how}: the result is not empty`);
      assert.equal(r.isError, false, text);
      assert.match(text, /The action was performed|Order received/);
      // The next call starts the browser again.
      const next = await browser('browser_navigate', { url: `${base}/links` });
      assert.match(resultText(next), /Links fixture/);
    }
  });
  await t.test('a submit whose response replaces itself by script succeeds', async () => {
    for (const [how, submit] of Object.entries(submits)) {
      await browser('browser_navigate', { url: `${base}/form?ms=1000&hop=1` });
      posts.length = 0;
      const r = await submit();
      const text = resultText(r);
      if (process.env.SWARM_TEST_VERBOSE) console.log('hop', how, JSON.stringify(text.slice(0, 400)));
      assert.equal(r.isError, false, text);
      assert.doesNotMatch(text, /Execution context was destroyed|Target closed|### Error/);
      assert.equal(posts.length, 1, `${how}: the form was submitted exactly once`);
      await browser('browser_wait_for', { text: 'Order received', time: 10 });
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
