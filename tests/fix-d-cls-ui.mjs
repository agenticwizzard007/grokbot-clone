// FIX-D item 3: first-load layout shift stays under 0.05 on every screen the live QA measured, at
// 390, 768, 1024, 1280 and 1440 in light and dark, and live resizing leaves no broken layout.
// Production build, local fixtures only (tests/fixtures/fix-d.seed.mts): a long chat with run logs,
// cards, images and code blocks, a long named Bot, a workflow map and plan usage in the sidebar.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fixDServer, fixDPage, cls, root } from './fix-d-fixture.mjs';

const evidence = path.join(root, '.context/fix-d-cls');
const LIMIT = 0.05;
const widths = (process.env.FIXD_WIDTHS ?? '390,768,1024,1280,1440').split(',').map(Number);
const themes = ['light', 'dark'];
const env = await fixDServer(evidence);
const { fixture } = env.server;
const chat = bot => ({ name: `${bot.name} chat`, hash: `#bot/${fixture.slugs[bot.id]}`, botId: bot.id, ready: '.transcript__col:not(.is-settling) [data-row-seq]' });
const screens = [
  chat(fixture.coordinator), chat(fixture.qa), chat(fixture.studio),
  { name: 'Settings > Usage', hash: '#settings/usage', ready: '.usage-page:not([aria-busy]) .usage-report-card' },
  { name: 'Settings > Agents', hash: '#settings/agents', ready: '.agents-settings .layout-section' },
  { name: 'Tasks', hash: '#tasks', ready: '.workflow-plan__node' },
];
const results = [];
try {
  for (const width of widths) for (const theme of themes) for (const screen of screens) {
    const { context, page, errors } = await fixDPage(env, { width, theme, botId: screen.botId ?? fixture.coordinator.id });
    await page.goto(`${env.server.base}/${screen.hash}`);
    await page.locator(screen.ready).first().waitFor({ state: 'attached' });
    // Same window as the live measurement: load, then 2.5 s for late data, images and cards.
    await page.waitForTimeout(2500);
    const { value, entries } = await cls(page);
    if (screen.botId === fixture.coordinator.id && width === 1280 && theme === 'light') {
      // The long fixture chat really has the content that used to move after first paint.
      const content = await page.evaluate(() => ({
        runLogs: document.querySelectorAll('.transcript .steps').length,
        code: (document.querySelector('.transcript')?.textContent.match(/export function total/g) ?? []).length,
        images: document.querySelectorAll('.transcript img').length,
        cards: document.querySelectorAll('.transcript .card, .transcript .layout-card').length,
      }));
      assert.ok(content.runLogs > 0 && content.code > 0 && content.images > 0 && content.cards > 0, `fixture chat content: ${JSON.stringify(content)}`);
    }
    const sidebar = entries.filter(entry => entry.sources.some(source => source.includes('sidebar'))).reduce((sum, entry) => sum + entry.value, 0);
    results.push({ screen: screen.name, width, theme, cls: Number(value.toFixed(4)), sidebar: Number(sidebar.toFixed(4)), sources: entries.flatMap(entry => entry.sources).slice(0, 6) });
    console.log(`${value < LIMIT ? 'PASS' : 'FAIL'} CLS ${value.toFixed(4)} ${screen.name} ${width} ${theme}${entries.length ? ` (${[...new Set(entries.flatMap(entry => entry.sources))].slice(0, 4).join(', ')})` : ''}`);
    assert.deepEqual(errors, [], `${screen.name} ${width} ${theme}: page errors`);
    await context.close();
  }
  const failures = results.filter(result => result.cls >= LIMIT);
  await writeFile(path.join(evidence, 'cls.json'), JSON.stringify(results, null, 2));
  assert.deepEqual(failures, [], `CLS must stay under ${LIMIT} on every screen`);

  // Live resizing between phone, tablet and desktop widths: nothing overflows sideways, the chat stays
  // pinned to its latest message, the header name keeps one line and the composer stays on screen.
  for (const theme of themes) {
    const { context, page } = await fixDPage(env, { width: 1280, theme, botId: fixture.studio.id });
    await page.goto(`${env.server.base}/#bot/${fixture.slugs[fixture.studio.id]}`);
    await page.locator('.transcript__col:not(.is-settling) [data-row-seq]').first().waitFor({ state: 'attached' });
    for (const width of [390, 768, 1280, 768, 390, 1024, 1440, 1280]) {
      await page.setViewportSize({ width, height: width <= 760 ? 844 : 900 });
      await page.waitForTimeout(350);
      const layout = await page.evaluate(() => {
        const transcript = document.querySelector('.transcript');
        const composer = document.querySelector('.composer');
        const name = document.querySelector('#shell-chat-header .chat__pill-name');
        const rect = element => element?.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth - innerWidth,
          transcript: transcript ? { height: transcript.clientHeight, fromBottom: transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight, visible: getComputedStyle(transcript.querySelector('.transcript__col')).visibility } : null,
          composer: composer ? { left: rect(composer).left, right: rect(composer).right, bottom: rect(composer).bottom } : null,
          name: name ? { height: name.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(name).lineHeight) } : null,
          viewport: { width: innerWidth, height: innerHeight },
        };
      });
      const label = `resize ${theme} to ${width}`;
      assert.ok(layout.overflow <= 0, `${label}: no sideways overflow (${layout.overflow}px)`);
      assert.ok(layout.transcript && layout.transcript.height > 200, `${label}: transcript keeps its height`);
      assert.equal(layout.transcript.visible, 'visible', `${label}: transcript shown`);
      assert.ok(layout.transcript.fromBottom < 40, `${label}: still at the latest message (${layout.transcript.fromBottom}px from the bottom)`);
      assert.ok(layout.composer && layout.composer.left >= 0 && layout.composer.right <= layout.viewport.width + 0.5 && layout.composer.bottom <= layout.viewport.height + 0.5, `${label}: composer on screen`);
      assert.ok(layout.name && layout.name.height <= layout.name.lineHeight + 1, `${label}: Bot name on one line`);
      console.log(`PASS ${label}`);
    }
    for (const hash of ['#settings/usage', '#tasks']) {
      await page.goto(`${env.server.base}/${hash}`);
      await page.waitForTimeout(800);
      for (const width of [390, 1280, 768]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(300);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        assert.ok(overflow <= 0, `${hash} resize ${theme} to ${width}: no sideways overflow (${overflow}px)`);
      }
      console.log(`PASS resize ${hash} ${theme}`);
    }
    await context.close();
  }
} finally {
  await env.close();
}
