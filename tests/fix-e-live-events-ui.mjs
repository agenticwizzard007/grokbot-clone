// FIX-E item 1: a chat stays still while live updates arrive. A fixture chat with Bot conversation
// (agent exchange) rows, a waiting question card and open run logs receives every live event type the
// client handles (roster, Bot, live status, activity, heartbeat, tasks, memories, setup, routines,
// computer, computer jobs, connections, messaging, synopses, usage, native exchanges, rows, drafts,
// handoffs, a dropped and resumed stream) while the viewport moves between 390, 768, 1024 and 1280.
// Total layout shift stays under 0.05 and the transcript is never hidden again after its first reveal.
// Production build, local fixtures only (tests/fixtures/fix-e.seed.mts). The event stream is a local
// stand-in for EventSource, driven from the test.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fixDServer, fixDPage, root } from './fix-d-fixture.mjs';

const evidence = path.join(root, '.context/fix-e-live');
const shots = path.join(root, 'docs/design/fix-1205-e');
const LIMIT = 0.05;
await mkdir(shots, { recursive: true });
const env = await fixDServer(evidence, { seed: 'tests/fixtures/fix-e.seed.mts' });
const { fixture } = env.server;
const { qa, coordinator, studio } = fixture;
const cookie = { cookie: 'swarm_session=fixd-token' };
const { bots } = await (await fetch(`${env.server.api}/api/bots`, { headers: cookie })).json();
const qaBot = bots.find(bot => bot.id === qa.id);
const { rows } = await (await fetch(`${env.server.api}/api/bots/${qa.id}/rows?limit=60`, { headers: cookie })).json();
const portal = rows.find(row => row.body.type === 'message' && row.body.text?.startsWith('Open the vendor portal'));
const lastTool = rows.findLast(row => row.body.type === 'tool-call');
assert.ok(portal && lastTool, 'fixture rows');

// Two Bot conversations just before the latest request, as the coordination layer lists them.
const participants = [qa, coordinator, studio].map(bot => ({ id: bot.id, name: bot.name, avatarShape: bot.avatarShape ?? 'teardrop', avatarColor: bot.avatarColor ?? 'blue' }));
const exchangeList = [
  { id: 'fixe-thread-a', firstSeq: 1, lastSeq: 3, createdAt: portal.createdAt - 4, messageCount: 3, version: 3, participants },
  { id: 'fixe-thread-b', firstSeq: 4, lastSeq: 5, createdAt: portal.createdAt - 2, messageCount: 2, version: 2, participants: participants.slice(0, 2) },
];
const exchangeMessages = [
  [qa.id, coordinator.id, 'The vendor portal needs a sign-in before the invoice can be downloaded.'],
  [coordinator.id, studio.id, 'Hold the banner export until the invoice total is confirmed.'],
  [studio.id, qa.id, 'Holding the export. Tell me when the total is known.'],
  [qa.id, coordinator.id, 'Waiting for the sign-in on the live screen.'],
  [coordinator.id, qa.id, 'Thanks. Keep me posted.'],
].map(([fromBotId, toBotId, text], n) => ({ id: `fixe-message-${n}`, seq: n + 1, fromBotId, toBotId, text, status: 'completed', kind: 'request', createdAt: portal.createdAt - 4 + n }));

/** Every live event type the client handles, in the order a busy chat can deliver them. */
function liveEvents(round) {
  const now = Date.now();
  const running = round % 2 === 0;
  const activity = { id: 1000 + round, key: `${qa.id}:${qaBot.generation}:${lastTool.seq}`, botId: qa.id, generation: qaBot.generation, seq: lastTool.seq, callId: lastTool.body.callId,
    runId: 'fixe-run', audience: 'user', tool: 'browser_navigate', app: 'Browser', appSlug: null, source: 'computer', action: 'Open', args: 'vendor portal', argsDetail: null,
    stepText: lastTool.body.label, status: 'done', startedAt: lastTool.body.startedAt, completedAt: lastTool.body.completedAt, durationMs: 2000, summary: lastTool.body.summary,
    result: null, resultTruncated: false, createdAt: lastTool.createdAt, updatedAt: now };
  return [
    { type: 'hello', serverTime: now },
    { type: 'roster' },
    { type: 'bot', bot: { ...qaBot, lastActivityAt: now } },
    { type: 'live', state: running
      ? { botId: qa.id, runId: 'fixe-run', revision: round + 1, audience: 'user', isRunning: false, activity: { kind: 'waiting_for_you', since: now }, awaiting: { reason: 'Waiting for your sign-in', since: now }, startedAt: now - 60_000 }
      : { botId: qa.id, runId: 'fixe-run', revision: round + 1, audience: 'user', isRunning: false, activity: null, awaiting: null, startedAt: null } },
    { type: 'activity', event: activity },
    { type: 'heartbeat', heartbeat: { botId: qa.id, runId: 'fixe-run', at: now, startedAt: now - 60_000, elapsedMs: 60_000, idleMs: 1000, stallAfterMs: 600_000, lastStep: null, stalled: false } },
    { type: 'tasks', botId: qa.id },
    { type: 'memories', botId: qa.id },
    { type: 'setup', botId: qa.id },
    { type: 'routines', botId: qa.id },
    { type: 'computer', state: running ? { status: 'running', orgoId: null, error: null, screens: [{ botId: qa.id, screenId: 'fixe-screen' }], provider: 'cloudvm' } : { status: 'suspended', orgoId: null, error: null, screens: [], provider: 'cloudvm' } },
    { type: 'computer-jobs', botId: qa.id },
    { type: 'connections' },
    { type: 'messaging' },
    { type: 'synopses' },
    { type: 'usage' },
    { type: 'native', cursor: 10 + round },
    { type: 'rows', botId: qa.id, generation: qaBot.generation, rows: [{ ...lastTool, updatedSeq: lastTool.updatedSeq + round + 1 }] },
    { type: 'draft', botId: qa.id, text: '' },
    { type: 'handoff', id: 'fixe-handoff', status: 'delivered' },
    { type: 'output', id: 'fixe-output', botId: qa.id },
    { type: 'ping' },
  ];
}

const results = [];
try {
  for (const theme of ['light', 'dark']) {
    const { context, page, errors } = await fixDPage(env, { width: 1280, theme, botId: qa.id });
    // The live stream stand-in: the test emits events, drops the stream and holds or allows the reconnect.
    await context.addInitScript(() => {
      window.__stream = { hold: false, pending: [], source: null, opened: 0 };
      window.EventSource = class {
        static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
        constructor() {
          this.readyState = 0; window.__stream.source = this;
          const open = () => { if (this.readyState === 2) return; this.readyState = 1; window.__stream.opened++; this.onopen?.(); };
          if (window.__stream.hold) window.__stream.pending.push(open); else setTimeout(open, 0);
        }
        close() { this.readyState = 2; }
        addEventListener() {}
        removeEventListener() {}
      };
      window.__emit = events => { for (const event of events) window.__stream.source?.onmessage?.({ data: JSON.stringify(event) }); };
      window.__drop = () => { window.__stream.hold = true; window.__stream.source?.onerror?.(); };
      window.__resume = () => { window.__stream.hold = false; for (const open of window.__stream.pending.splice(0)) open(); };
    });
    await page.route('**/api/team/exchanges**', async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('botId') !== qa.id) return route.fulfill({ json: { exchanges: [], nextBefore: null } });
      if (url.pathname === '/api/team/exchanges') return route.fulfill({ json: { exchanges: exchangeList, nextBefore: null } });
      const after = Number(url.searchParams.get('after')), through = Number(url.searchParams.get('through'));
      return route.fulfill({ json: { messages: exchangeMessages.filter(message => message.seq > after && message.seq <= through), nextAfter: null } });
    });
    await page.goto(`${env.server.base}/#bot/${fixture.slugs[qa.id]}`);
    await page.locator('.transcript__col:not(.is-settling) [data-row-seq]').first().waitFor({ state: 'attached' });
    await page.locator('.question-card').last().waitFor();

    // Fixture content: Bot conversation rows (one open), a waiting question card and open run logs.
    const exchange = page.locator('.agent-exchange__toggle').last();
    await exchange.waitFor();
    await exchange.click();
    await page.locator('.agent-exchange__messages li').first().waitFor();
    const toggles = page.locator('.steps__toggle[aria-expanded="false"]');
    for (let n = 0; n < 3 && await toggles.count(); n++) await toggles.last().click();
    await page.locator('.transcript').evaluate(element => { element.scrollTop = element.scrollHeight; });
    await page.waitForTimeout(1200);
    const content = await page.evaluate(() => ({
      exchanges: document.querySelectorAll('.transcript .agent-exchange').length,
      openExchanges: document.querySelectorAll('.transcript .agent-exchange.is-open').length,
      questions: document.querySelectorAll('.transcript .question-card').length,
      openRunLogs: document.querySelectorAll('.transcript .steps__toggle[aria-expanded="true"]').length,
    }));
    assert.ok(content.exchanges >= 1 && content.openExchanges >= 1 && content.questions >= 1 && content.openRunLogs >= 1, `fixture content: ${JSON.stringify(content)}`);

    // From here on, no input: every shift counts. Watch for the transcript hiding or remounting.
    await page.evaluate(() => {
      window.__cls = { value: 0, entries: [] };
      const first = document.querySelector('.transcript');
      window.__rehide = [];
      new MutationObserver(() => {
        const col = document.querySelector('.transcript__col');
        if (!col) window.__rehide.push('transcript removed');
        else if (col.classList.contains('is-settling')) window.__rehide.push('transcript hidden to settle again');
        else if (document.querySelector('.transcript') !== first) window.__rehide.push('transcript remounted');
        else if (getComputedStyle(col).visibility !== 'visible') window.__rehide.push('transcript invisible');
      }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style'] });
    });

    const widths = [390, 768, 1024, 1280, 768, 1024, 1280, 390, 1024, 1280];
    for (const [round, width] of widths.entries()) {
      await page.setViewportSize({ width, height: width <= 760 ? 844 : 900 });
      await page.waitForTimeout(150);
      await page.evaluate(events => window.__emit(events), liveEvents(round));
      await page.waitForTimeout(250);
      // A dropped stream (as after a deploy): long enough for the connection notice, then resumed and resynced.
      if (round === 2 || round === 7) {
        await page.evaluate(() => window.__drop());
        await page.waitForTimeout(5800);
        const notice = page.locator('.chat .connection-feedback');
        assert.ok(await notice.isVisible(), 'the connection notice shows while the stream is down');
        if (theme === 'light') await page.screenshot({ path: path.join(shots, `connection-lost-overlay-${width}.png`) });
        await page.evaluate(() => window.__resume());
        await page.waitForTimeout(600);
      }
      // A reconnect without a visible gap: the resync reloads Bots, rows, the computer and every list.
      if (round === 4) {
        await page.evaluate(() => window.__drop());
        await page.waitForTimeout(1200);
        await page.evaluate(() => window.__resume());
        await page.waitForTimeout(600);
      }
    }
    // The model picker opened and closed with Escape (it reloads the model catalog), then more live events.
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: width <= 760 ? 844 : 900 });
      await page.waitForTimeout(300);
      await page.locator('.composer .model-pill').click();
      await page.waitForTimeout(700);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await page.evaluate(events => window.__emit(events), liveEvents(20));
      await page.waitForTimeout(1200);
    }
    await page.waitForTimeout(1500);
    const { value, entries } = await page.evaluate(() => window.__cls);
    const rehide = await page.evaluate(() => window.__rehide);
    const opened = await page.evaluate(() => window.__stream.opened);
    const sources = [...new Set(entries.flatMap(entry => entry.sources))];
    results.push({ theme, cls: Number(value.toFixed(4)), entries, rehide, opened });
    console.log(`${value < LIMIT ? 'PASS' : 'FAIL'} live events + resize ${theme}: CLS ${value.toFixed(4)}${sources.length ? ` (${sources.slice(0, 8).join(', ')})` : ''}`);
    if (theme === 'light') {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(shots, 'live-events-after-1280.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(shots, 'live-events-after-390.png') });
    }
    assert.ok(opened >= 4, `the stream reconnected (${opened} opens)`);
    assert.deepEqual([...new Set(rehide)], [], `${theme}: the transcript never hides again after its first reveal`);
    assert.ok(value < LIMIT, `${theme}: total CLS ${value.toFixed(4)} must stay under ${LIMIT}: ${JSON.stringify(entries.slice(0, 10))}`);
    assert.deepEqual(errors, [], `${theme}: page errors`);
    await context.close();
  }
  console.log('PASS FIX-E live events: no layout shift and no re-hide while events arrive and the viewport resizes');
} finally {
  await writeFile(path.join(evidence, 'live-events.json'), JSON.stringify(results, null, 2)).catch(() => {});
  await env.close();
}
