// Axe plus the keyboard contract. Uses only the isolated layout fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { chromium } from 'playwright';
import { botPageServer, botPageContext, botPageRoutes, openBotPage } from './bot-page-fixture.mjs';
const server = await botPageServer(), browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const results = [];
const record = (test, width, theme, issues) => { results.push({ test, width, theme, issues }); console.log(`${issues.length ? 'FAIL' : 'PASS'} ${test} ${width} ${theme}${issues.length ? ': ' + JSON.stringify(issues) : ''}`); };
const widths = (process.env.A11Y_WIDTHS || '320,390,768,1024,1280').split(',').map(Number);
async function keyboard(page, section) {
  const setup = section === 'setup';
  await openBotPage(page, server, setup ? '/details/setup/responsibilities' : '/settings/general');
  const nav = page.getByRole(setup ? 'tablist' : 'navigation', { name: setup ? 'Bot configuration sections' : 'Bot settings sections', exact: true });
  const selected = nav.locator(setup ? '[role=tab][aria-selected=true]:visible' : '[aria-current=true]:visible');
  await selected.waitFor();
  const stops = await nav.locator(setup ? '[role=tab]' : '[data-nav-index], button').evaluateAll(els => els.filter(el => el.checkVisibility() && el.tabIndex === 0 && !el.classList.contains('priority-nav__more')).length);
  assert.equal(stops, 1, 'Exactly one Tab stop in the section navigation');
  await selected.focus();
  const sequence = setup ? [['ArrowRight','harness'],['End','history'],['Home','responsibilities'],['ArrowLeft','history'],['ArrowRight','responsibilities']] : [['ArrowRight','skills'],['End','analytics'],['Home','general'],['ArrowLeft','analytics'],['ArrowRight','general']];
  for (const [key, expected] of sequence) {
    const oldPanel = setup ? null : await page.locator('.bot-settings-page__content').elementHandle();
    await page.keyboard.press(key);
    await page.waitForFunction(({setup, expected}) => {
      const el = document.querySelector(setup ? '[role=tab][aria-selected=true]' : '.pb-settings-tabs [aria-current=true]');
      return el?.textContent?.trim().toLowerCase() === expected && (location.hash.endsWith('/' + expected) || setup && expected === 'responsibilities' && location.hash.endsWith('/setup'));
    }, { setup, expected }, { timeout: 3000 }).catch(error => { throw new Error(`${section} ${key} expected ${expected}: ${error.message}`); });
    assert.ok(await selected.evaluate(el => el === document.activeElement), 'Arrow activation moves focus with selection');
    if (setup) {
      const id = await selected.getAttribute('aria-controls');
      assert.ok(id && await page.locator(`[id="${id}"]`).isVisible(), 'Selected tab shows its controlled panel');
      assert.equal(await page.locator('[role=tabpanel]:visible').count(), 1);
    } else {
      assert.equal(await oldPanel.evaluate(el => el.isConnected), false, 'Arrow activation replaces the Settings panel');
      assert.ok(await page.locator('.bot-settings-page__content').isVisible());
    }
  }
  // A real Tab key leaves the tabs, rather than visiting every unselected tab.
  await page.keyboard.press('Tab');
  assert.equal(await nav.locator('[role=tab], [data-nav-index]').evaluateAll(els => els.some(el => el === document.activeElement)), false);
}
// Tasks filter: a radiogroup with one Tab stop where arrow keys move focus and select, as on main.
async function tasksFilter(page) {
  await openBotPage(page, server, '/details/tasks');
  const group = page.getByRole('radiogroup', { name: 'Task filter', exact: true });
  await group.waitFor();
  const radios = group.getByRole('radio');
  assert.deepEqual(await radios.allTextContents(), ['Open', 'Done', 'All']);
  const checked = () => group.locator('[role=radio][aria-checked=true]');
  assert.equal(await checked().count(), 1, 'Exactly one checked radio');
  assert.equal(await radios.evaluateAll(els => els.filter(el => el.tabIndex === 0).length), 1, 'Exactly one Tab stop in the Task filter');
  await checked().focus();
  for (const [key, expected] of [['ArrowRight','Done'],['ArrowRight','All'],['ArrowRight','Open'],['ArrowLeft','All'],['ArrowDown','Open'],['ArrowUp','All'],['Home','Open'],['End','All']]) {
    await page.keyboard.press(key);
    await page.waitForFunction(expected => {
      const el = document.querySelector('[role=radiogroup][aria-label="Task filter"] [role=radio][aria-checked=true]');
      return el?.textContent?.trim() === expected && el === document.activeElement && el.tabIndex === 0;
    }, expected, { timeout: 3000 }).catch(error => { throw new Error(`tasks ${key} expected ${expected}: ${error.message}`); });
  }
  await page.keyboard.press('Tab');
  assert.equal(await radios.evaluateAll(els => els.some(el => el === document.activeElement)), false, 'Tab leaves the radiogroup');
}
try {
  const queue = widths.flatMap(width => ['light','dark'].map(theme => ({ width, theme })));
  await Promise.all(Array.from({length: 2}, async () => { while (queue.length) {
    const {width,theme} = queue.shift(), context = await botPageContext(browser,server,width,theme), page = await context.newPage();
    page.setDefaultTimeout(10000);
    if (process.env.A11Y_MODE !== 'keyboard') for (const [tab,suffix] of botPageRoutes.filter(([,suffix]) => suffix)) {
      if (process.env.A11Y_TABS && !process.env.A11Y_TABS.split(',').includes(tab)) continue;
      try {
        await openBotPage(page,server,suffix);
        if (suffix.includes('/setup')) await page.getByRole('tablist', {name:'Bot configuration sections'}).waitFor();
        // Check closed and open overflow states. Axe includes all bot page content.
        const scan = async () => (await new AxeBuilder({page}).include('.shell-header').include('.pb-details, .pb-bot-settings').analyze()).violations.filter(v => ['critical','serious'].includes(v.impact)).map(v => ({id:v.id,impact:v.impact,nodes:v.nodes.map(n=>({target:n.target,summary:n.failureSummary}))}));
        const issues = await scan();
        for (const more of await page.locator('.priority-nav__more:visible').all()) {
          await more.click(); issues.push(...await scan());
          await page.keyboard.press('Escape');
        }
        for (const nav of await page.getByRole('tablist').all()) {
          assert.ok(await nav.evaluate(el => [...el.children].every(child => child.getAttribute('role') === 'tab')), 'Tablists contain only tabs');
          assert.equal(await nav.getByRole('menu').count(),0);
          assert.equal(await nav.getByRole('button',{name:'More',exact:true}).count(),0);
        }
        if (suffix.includes('/setup')) {
          // Verify the semantic group in Chrome's actual accessibility tree,
          // including when display:contents lets the outer row own its layout.
          const session = await context.newCDPSession(page);
          const {nodes} = await session.send('Accessibility.getFullAXTree');
          await session.detach();
          const list = nodes.find(node => !node.ignored && node.role?.value === 'tablist' && node.name?.value === 'Bot configuration sections');
          assert.ok(list, 'Setup tablist is exposed to assistive technology');
          assert.ok(list.childIds?.length && list.childIds.every(id => nodes.find(node => node.nodeId === id)?.role?.value === 'tab'), 'Accessible tablist owns only tabs');
        }
        record('axe/'+tab,width,theme,issues);
      } catch(e) { record('axe/'+tab,width,theme,[e.message]); }
    }
    if (process.env.A11Y_MODE !== 'axe') for (const section of ['setup','settings','tasks']) {
      try { await (section === 'tasks' ? tasksFilter(page) : keyboard(page,section)); record('keyboard/'+section,width,theme,[]); }
      catch(e) { record('keyboard/'+section,width,theme,[e.message]); }
    }
    await context.close();
  }}));
} finally { await browser.close(); await server.close(); }
if (process.env.A11Y_REPORT) fs.writeFileSync(process.env.A11Y_REPORT, JSON.stringify(results,null,2)+'\n');
const failed = results.filter(r=>r.issues.length).length;
console.log(`${results.length-failed}/${results.length} accessibility cases passed`);
assert.equal(failed,0);
