// Cloud browser adapter fix round 3: every way of submitting a slow form (click, type with submit, press Enter)
// sends the form exactly once and returns a success result, never an error that invites a retry.
// Real companion --multi, pinned Playwright MCP and headed Chrome against a local fixture server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';
import { startProbe, resultText, probeChrome } from '../../scripts/browser-latency-probe.mjs';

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
        const timer = setTimeout(async () => {
          timers.delete(timer);
          // The Chrome the companion launched for this Bot, by the pid Chrome reports for itself.
          const chrome = await probeChrome(probe);
          // Only that Chrome: its command line names this probe's profile and DevTools port 0. A pid that is not it
          // (late, or reused) is never signalled; it is recorded as 0 and the test fails saying so.
          let args = '';
          try { args = fs.readFileSync(`/proc/${chrome?.pid}/cmdline`, 'utf8'); } catch { /* gone */ }
          const ours = chrome?.pid && /--user-data-dir=[^\0]*swarm-browser-probe-/.test(args) && args.includes('--remote-debugging-port=0');
          if (ours) { process.kill(chrome.pid, 'SIGKILL'); killed.push(chrome.pid); } else killed.push(0);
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
  // The DevTools port of this Bot's current screen, as the companion launched it.
  const cdpPort = () => {
    const port = probe.screen()?.port;
    assert.ok(Number.isInteger(port), 'the companion reported this Bot\'s DevTools port');
    return port;
  };
  // What the companion said about this Bot's screen and Chrome (starts, restarts, exits, a lost X server).
  // Once the companion exited or its connection closed, everything: its process, how the server saw the connection
  // end, and its whole output.
  const companionLog = () => probe.lostConnection() ? probe.report() : `\n--- companion log ---\n${probe.logs().split('\n').filter(line => /Chrome for|Screen :|screen|Playwright/.test(line)).slice(-15).join('\n')}`;
  // When a wait fails, say what the browser looked like: which tabs, and whether the current one was drawing.
  const diagnose = async error => {
    const tabs = await probe.rpc('browser', { tool: 'browser_tabs', args: { action: 'list' } }).then(resultText, e => e.message);
    const drawing = await probe.rpc('browser', { tool: 'browser_evaluate', args: { function: 'async () => JSON.stringify({visibility: document.visibilityState, frame: await Promise.race([new Promise(r => requestAnimationFrame(() => r("drawn"))), new Promise(r => setTimeout(r, 1000, "no frame in 1 s"))])})' } }).then(resultText, e => e.message);
    error.message += `\n--- browser state ---\n${tabs}\n${drawing}\nDevTools: ${JSON.stringify(await probeChrome(probe))}${companionLog()}`;
    throw error;
  };
  const waitFor = (text, time = 10) => browser('browser_wait_for', { text, time }).catch(diagnose);
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
    // Which screens this run used (display and Xvfb pid), so a run's evidence shows them.
    if (process.env.SWARM_TEST_VERBOSE) console.log(probe.screenLines().join('\n'));
    await probe.close();
  });
  const browser = probe.browser;
  const submits = {
    click: () => browser('browser_click', { target: '#send' }).catch(diagnose),
    'type submit': () => browser('browser_type', { target: '#item', text: 'Fixture', submit: true }).catch(diagnose),
    'press Enter': async () => {
      await browser('browser_type', { target: '#item', text: 'Fixture' });
      return browser('browser_press_key', { key: 'Enter' }).catch(diagnose);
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
      assert.equal(r.isError, false, text + companionLog());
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
      assert.equal(r.isError, false, text + companionLog());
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
      await browser('browser_navigate', { url: `${base}/opener?ms=1000${query}` }).catch(diagnose);
      await browser('browser_click', { target: '#open' }).catch(diagnose);
      // Select the popup by its URL: a stray startup about:blank tab can also be open.
      const listed = resultText(await browser('browser_tabs', { action: 'list' }));
      const index = listed.match(/^- (\d+): .*\/form\?ms=/m)?.[1];
      assert.ok(index, listed);
      await browser('browser_tabs', { action: 'select', index: Number(index) });
      posts.length = 0;
      const r = await submit();
      const text = resultText(r);
      if (process.env.SWARM_TEST_VERBOSE) console.log(mode, how, JSON.stringify(text.slice(0, 400)));
      assert.equal(r.isError, false, text + companionLog());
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
      assert.ok(killed.length === 1 && killed[0] > 0, `the browser was killed (${JSON.stringify(killed)}, DevTools ${JSON.stringify(probe.screen())})`);
      if (process.env.SWARM_TEST_VERBOSE) console.log('crash', when, how, JSON.stringify(text.slice(0, 400)));
      assert.equal(posts.length, 1, `${how}: the form was submitted exactly once`);
      // The POST reached the server before the browser died, so the submit was sent: never an error or an empty
      // result. The browser may die before the result is read (the submit message) or just after (the new page).
      assert.ok(text.trim(), `${how}: the result is not empty`);
      assert.equal(r.isError, false, text + companionLog());
      assert.match(text, /The action was performed|Order received/);
      // With no page left, the result still names the page the form was sent to.
      if (/No page is open now/.test(text)) assert.match(text, /Loading URL: http:\/\/127\.0\.0\.1:\d+\/submit\?ms=/, text);
      // The next call starts the browser again.
      const next = await browser('browser_navigate', { url: `${base}/links` });
      assert.match(resultText(next), /Links fixture/);
      // ... and tells the Bot the browser restarted, so it checks the page before sending the form again.
      assert.match(resultText(next), /browser restarted since the last browser action/);
    }
  });
  await t.test('a submit whose response replaces itself by script succeeds', async () => {
    for (const [how, submit] of Object.entries(submits)) {
      await browser('browser_navigate', { url: `${base}/form?ms=1000&hop=1` });
      posts.length = 0;
      const r = await submit();
      const text = resultText(r);
      if (process.env.SWARM_TEST_VERBOSE) console.log('hop', how, JSON.stringify(text.slice(0, 400)));
      assert.equal(r.isError, false, text + companionLog());
      assert.doesNotMatch(text, /Execution context was destroyed|Target closed|### Error/);
      assert.equal(posts.length, 1, `${how}: the form was submitted exactly once`);
      await waitFor('Order received');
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
        assert.equal(r.isError, false, text + companionLog());
        assert.doesNotMatch(text, /TimeoutError|Timeout \d+ms exceeded|Execution context was destroyed|### Error/);
        assert.equal(posts.length, 1, 'the form was submitted exactly once');
        if (ms > 5000) assert.ok(took < ms - 500, `returns before the slow page arrives (${Math.round(took)} ms)`);
        if (!/Order received/.test(text)) {
          assert.match(text, /performed and the page is still loading/);
          assert.match(text, /Do not repeat it/);
          assert.match(text, /(Loading|Page) URL: http:\/\/127\.0\.0\.1:\d+\/submit\?ms=/, `the result names the submitted page:\n${text}${companionLog()}`);
        }
        await waitFor('Order received');
        assert.match(resultText(await browser('browser_snapshot')), /Order received/);
        assert.equal(posts.length, 1, 'still exactly one POST after the page loaded');
      });
    }
  }
});
