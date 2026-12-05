// FIX-E items 2 and 3 in the real app, with review screenshots under docs/design/fix-1205-e.
// Item 2: a waiting question card whose prompt has a bare live screen URL shows a labelled link with the
// exact href, never the Bot id, and keeps its two sentences on two lines (390 and 1280).
// Item 3: the sidebar Usage card shows every connected plan row from the first paint while usage is
// still being checked, and neither its row count nor its height changes when the numbers arrive.
// Production build, local fixtures only (tests/fixtures/fix-e.seed.mts).
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fixDServer, fixDPage, cls, root } from './fix-d-fixture.mjs';

const shots = path.join(root, 'docs/design/fix-1205-e');
await mkdir(shots, { recursive: true });
const env = await fixDServer(path.join(root, '.context/fix-e-ui'), { seed: 'tests/fixtures/fix-e.seed.mts' });
const { fixture } = env.server;
const { qa } = fixture;
const href = `https://swarm-team-app.fly.dev/?screen=${qa.id}`;
const ID = /\b(bot|run|job)_[A-Za-z0-9-]{6,}/;
try {
  // Item 2: the question card.
  for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const { context, page, errors } = await fixDPage(env, { width, theme, botId: qa.id });
    await page.goto(`${env.server.base}/#bot/${fixture.slugs[qa.id]}`);
    await page.locator('.transcript__col:not(.is-settling) [data-row-seq]').first().waitFor({ state: 'attached' });
    const card = page.locator('.question-card').filter({ hasText: 'No Conductor settings have changed.' });
    await card.waitFor();
    await card.scrollIntoViewIfNeeded();
    const prompt = card.locator('.question-card__q');
    const link = prompt.getByRole('link', { name: 'the live screen', exact: true });
    assert.equal(await link.getAttribute('href'), href, `${width} ${theme}: exact href`);
    assert.equal(await prompt.locator('a').count(), 1, `${width} ${theme}: one link`);
    const text = await prompt.innerText();
    assert.equal(text, 'Please sign in on the live screen.\nNo Conductor settings have changed.', `${width} ${theme}: prompt text`);
    assert.doesNotMatch(await card.innerText(), ID, `${width} ${theme}: no internal id in the card`);
    assert.doesNotMatch(await card.innerText(), /https?:\/\//, `${width} ${theme}: no raw URL in the card`);
    const lines = await prompt.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
    });
    assert.ok(lines >= 2, `${width} ${theme}: two sentences on separate lines (${lines})`);
    await card.screenshot({ path: path.join(shots, `question-card-link-${width}-${theme}.png`) });
    assert.deepEqual(errors, [], `${width} ${theme}: page errors`);
    await context.close();
    console.log(`PASS question card link ${width} ${theme}`);
  }

  // Item 3: the sidebar Usage card. A first visit learns the connected plans, the next load shows both
  // rows from its first paint while the summary is held for 3 s, and nothing about the card changes.
  for (const width of [1280, 1024]) for (const theme of ['light', 'dark']) {
    const { context, page, errors } = await fixDPage(env, { width, theme, botId: fixture.coordinator.id });
    await page.goto(`${env.server.base}/#bot/${fixture.slugs[fixture.coordinator.id]}`);
    await page.locator('.sidebar-usage [data-connection="codex-cli"][data-state="available"]').waitFor();
    await page.waitForTimeout(500);
    await page.close();

    const next = await context.newPage();
    next.on('pageerror', error => errors.push(error.message));
    await next.route('**/*', route => new URL(route.request().url()).origin === env.server.base ? route.continue() : route.abort());
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await next.route('**/api/usage/summary', async route => {
      const response = await route.fetch();
      const base = await response.json();
      await held;
      const { planSummary } = await import('./fix-d-fixture.mjs');
      await route.fulfill({ json: planSummary(base) });
    });
    await next.addInitScript(() => {
      window.__usageFrames = [];
      const sample = () => {
        const card = document.querySelector('.sidebar-usage');
        if (card) window.__usageFrames.push({ rows: card.querySelectorAll('[data-connection]').length, ids: [...card.querySelectorAll('[data-connection]')].map(row => row.dataset.connection).join(','), height: Math.round(card.getBoundingClientRect().height * 2) / 2, text: card.innerText.includes('Loading usage') });
        if (window.__usageFrames.length < 600) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await next.goto(`${env.server.base}/#bot/${fixture.slugs[fixture.coordinator.id]}`);
    await next.locator('.sidebar-usage [data-connection]').first().waitFor();
    await next.waitForTimeout(1500);
    if (width === 1280) await next.locator('.sidebar-usage').screenshot({ path: path.join(shots, `sidebar-usage-checking-${theme}.png`) });
    const checking = await next.locator('.sidebar-usage [data-connection]').evaluateAll(rows => rows.map(row => ({ id: row.dataset.connection, state: row.dataset.state, text: row.innerText })));
    assert.deepEqual(checking.map(row => row.id), ['claude-cli', 'codex-cli'], `${width} ${theme}: both rows while checking`);
    assert.ok(checking.every(row => row.state === 'unavailable' && !/\d+(\.\d+)?% left/.test(row.text)), `${width} ${theme}: no numbers while checking`);
    release();
    await next.locator('.sidebar-usage [data-connection="codex-cli"][data-state="available"]').waitFor();
    await next.waitForTimeout(800);
    if (width === 1280) await next.locator('.sidebar-usage').screenshot({ path: path.join(shots, `sidebar-usage-loaded-${theme}.png`) });
    const frames = await next.evaluate(() => window.__usageFrames);
    assert.ok(frames.length > 20, 'sampled frames');
    assert.deepEqual([...new Set(frames.map(frame => frame.ids))], ['claude-cli,codex-cli'], `${width} ${theme}: the same two rows in every frame from the first paint`);
    assert.ok(!frames.some(frame => frame.text), `${width} ${theme}: never a bare Loading state`);
    const heights = [...new Set(frames.map(frame => frame.height))];
    assert.ok(Math.max(...heights) - Math.min(...heights) <= 1, `${width} ${theme}: card height stable (${heights.join(', ')})`);
    const { entries } = await cls(next);
    const sidebar = entries.filter(entry => entry.sources.some(source => source.includes('usage') || source.includes('sidebar'))).reduce((sum, entry) => sum + entry.value, 0);
    assert.ok(sidebar < 0.001, `${width} ${theme}: no sidebar layout shift (${sidebar})`);
    assert.deepEqual(errors, [], `${width} ${theme}: page errors`);
    await context.close();
    console.log(`PASS sidebar usage rows from first paint ${width} ${theme} (height ${heights.join(', ')})`);
  }
  console.log('PASS FIX-E UI: question card link, sidebar usage rows');
} finally {
  await env.close();
}
