// FIX-D items 1, 4 (row display), 5, 6 and 7 in the real app at 390 and 1280 (768 for the header), with
// the review screenshots under docs/design/fix-1205-d. Production build, local fixtures only.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixDServer, fixDPage, planSummary, root, shots } from './fix-d-fixture.mjs';

const env = await fixDServer(path.join(root, '.context/fix-d-ui'));
const { fixture } = env.server;
const chatUrl = bot => `${env.server.base}/#bot/${fixture.slugs[bot.id]}`;
const settled = page => page.locator('.transcript__col:not(.is-settling) [data-row-seq]').first().waitFor({ state: 'attached' });
try {
  // Screenshots of each chat after first load, light and dark.
  for (const width of [390, 768, 1280]) for (const theme of ['light', 'dark']) {
    const { context, page } = await fixDPage(env, { width, theme, botId: fixture.qa.id });
    await page.goto(chatUrl(fixture.qa));
    await settled(page);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(shots, `chat-after-load-${width}-${theme}.png`) });
    await context.close();
  }

  for (const width of [390, 1280]) {
    const { context, page, errors } = await fixDPage(env, { width, botId: fixture.coordinator.id });
    await page.goto(chatUrl(fixture.coordinator));
    await settled(page);

    // Item 1: the stored sign-in message renders one real link with its exact target.
    const message = page.locator('.bubble', { hasText: 'so I can continue' }).last();
    await message.scrollIntoViewIfNeeded();
    const link = message.getByRole('link', { name: 'sign in on my screen', exact: true });
    await link.waitFor();
    assert.equal(await link.getAttribute('href'), `https://swarm-team-app.fly.dev/?screen=${fixture.coordinator.id}`);
    const text = await message.locator('.md').innerText();
    assert.ok(!text.includes('[sign in') && !text.includes(']('), `${width}: no literal markdown link text (${text})`);
    assert.equal(await message.locator('.md a').count(), 1, `${width}: exactly one link`);
    await message.screenshot({ path: path.join(shots, `markdown-link-fixed-${width}.png`) });

    // Item 5: the composer + menu keeps each label and hint on one line, inside the viewport.
    await page.getByRole('button', { name: 'More actions' }).click();
    const menu = page.locator('.composer__plus-anchor .menu');
    await menu.waitFor();
    const rows = await menu.evaluate(element => {
      const box = element.getBoundingClientRect();
      return { left: box.left, right: box.right, viewport: innerWidth, items: [...element.querySelectorAll('.menu__item')].map(item => {
        const label = item.querySelector('.menu__label'), hint = item.querySelector('.menu__hint');
        const line = node => node && Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight));
        return { label: label.textContent, labelLines: line(label), hintLines: line(hint), clipped: label.scrollWidth > label.clientWidth + 1 };
      }) };
    });
    assert.ok(rows.left >= 0 && rows.right <= rows.viewport, `${width}: menu inside the viewport`);
    for (const item of rows.items) {
      assert.equal(item.labelLines, 1, `${width}: "${item.label}" on one line`);
      if (item.hintLines !== undefined && item.hintLines !== null) assert.equal(item.hintLines, 1, `${width}: hint of "${item.label}" on one line`);
      assert.ok(!item.clipped, `${width}: "${item.label}" shown in full`);
    }
    assert.deepEqual(rows.items.filter(item => ['Attach files', 'Dictate a message'].includes(item.label)).map(item => item.label), ['Attach files', 'Dictate a message']);
    await page.screenshot({ path: path.join(shots, `plus-menu-${width}.png`) });
    await page.keyboard.press('Escape');

    // Item 6: workflow map labels show in full; every node keeps its full label as a tooltip.
    await page.goto(`${env.server.base}/#tasks`);
    const map = page.locator('.workflow-plan__viewport');
    await map.waitFor();
    const expand = page.getByRole('button', { name: 'Expand chart' });
    if (await expand.count()) await expand.click();
    const nodes = await page.$$eval('.workflow-plan__node', elements => elements.map(node => {
      const label = node.querySelector('strong');
      return { title: node.title, text: label.textContent, clipped: label.scrollHeight > label.clientHeight + 1, inside: label.getBoundingClientRect().bottom <= node.getBoundingClientRect().bottom + 0.5 };
    }));
    const labels = [fixture.workflow.trigger, ...fixture.workflow.steps, fixture.workflow.output];
    assert.deepEqual(nodes.map(node => node.text), labels);
    for (const node of nodes) {
      assert.ok(!node.clipped && node.inside, `${width}: "${node.text.slice(0, 40)}" is shown in full`);
      assert.equal(node.title, node.text, `${width}: node keeps its full label as a tooltip`);
    }
    await map.scrollIntoViewIfNeeded();
    await map.screenshot({ path: path.join(shots, `workflow-map-labels-${width}.png`) });

    // Item 4 display: the Claude row shows real plan numbers when Claude Code reported them.
    await page.goto(`${env.server.base}/#settings/usage`);
    const claude = page.locator('.usage-page [data-connection="claude-cli"]');
    await claude.waitFor();
    assert.match(await claude.innerText(), /5-hour session[\s\S]*58% left/);
    assert.match(await claude.innerText(), /Weekly limit[\s\S]*17.5% left/);
    assert.doesNotMatch(await claude.innerText(), /Not shared/);
    await claude.screenshot({ path: path.join(shots, `usage-claude-row-${width}.png`) });
    assert.deepEqual(errors, [], `${width}: page errors`);
    await context.close();
  }

  // Item 4 display: with no reading yet, the Claude row says Awaiting update, never Not shared or 0.
  {
    const { context, page } = await fixDPage(env, { width: 1280, botId: fixture.coordinator.id, summary: base => planSummary(base, { claude: { state: 'unavailable', reason: 'checking', checkedAt: null, windows: [] } }) });
    await page.goto(`${env.server.base}/#settings/usage`);
    const claude = page.locator('.usage-page [data-connection="claude-cli"]');
    await claude.waitFor();
    const text = await claude.innerText();
    assert.match(text, /Awaiting update/);
    assert.doesNotMatch(text, /Not shared|\b0%/);
    await claude.screenshot({ path: path.join(shots, 'usage-claude-awaiting-1280.png') });
    await context.close();
  }

  // Item 7: at 768 the long Bot name stays on one line in the chat header, with an ellipsis and its title.
  for (const width of [768, 1280, 390]) {
    const { context, page } = await fixDPage(env, { width, botId: fixture.studio.id });
    await page.goto(chatUrl(fixture.studio));
    await settled(page);
    const name = page.locator('#shell-chat-header .chat__pill-name');
    const geometry = await name.evaluate(element => ({ height: element.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(element).lineHeight), overflow: getComputedStyle(element).textOverflow, whiteSpace: getComputedStyle(element).whiteSpace, title: element.title }));
    assert.ok(geometry.height <= geometry.lineHeight + 1, `${width}: Bot name on one line (${geometry.height}px)`);
    assert.equal(geometry.whiteSpace, 'nowrap');
    assert.equal(geometry.overflow, 'ellipsis');
    assert.equal(geometry.title, 'Brand Banner Studio');
    await page.locator('.shell-header').first().screenshot({ path: path.join(shots, `chat-header-${width}.png`) });
    await context.close();
  }
  console.log('PASS FIX-D UI: markdown link, + menu, workflow labels, Claude usage row, header name');
} finally {
  await env.close();
}
