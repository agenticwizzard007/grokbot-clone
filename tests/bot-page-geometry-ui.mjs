// Same selectors and measurements on main and the PR, with no redesigned-header dependency.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import { botPageServer, botPageContext, openBotPage } from './bot-page-fixture.mjs';
const server = await botPageServer(), browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
let result;
try {
  const context = await botPageContext(browser, server, 1024), page = await context.newPage();
  await openBotPage(page, server, '/details/files');
  result = await page.evaluate(() => {
    const required = selector => { const el = [...document.querySelectorAll(selector)].find(el => el.checkVisibility() && el.getBoundingClientRect().width > 0); if (!el) throw new Error(`Missing common element: ${selector}`); return el; };
    const avatar = required('.shell-header .bot-avatar').getBoundingClientRect(), action = required('.shell-header__open-chat').getBoundingClientRect();
    const tabs = required('.pb-bot-tabs').getBoundingClientRect();
    const cards = [...document.querySelectorAll('.pb-details [data-layout="card"]')].filter(el => el.checkVisibility() && el.getBoundingClientRect().width > 0).map(el => el.getBoundingClientRect());
    if (!cards.length) throw new Error('Missing content cards');
    const content = { left: Math.min(...cards.map(r => r.left)), right: Math.max(...cards.map(r => r.right)) };
    const header = { left: avatar.left, right: action.right };
    const widths = [...document.querySelectorAll('.pb-bot-tabs button')].filter(el => el.checkVisibility() && el.getBoundingClientRect().width > 0).map(el => {
      const style = getComputedStyle(el), children = [...el.children];
      return { label: el.textContent, actual: el.getBoundingClientRect().width, intrinsic: children.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0) + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth) + (parseFloat(style.columnGap) || 0) * Math.max(0, children.length - 1) };
    });
    return { header, content, tabs: { left: tabs.left, width: tabs.width }, widths, sidebar: required('.sidebar').getBoundingClientRect().width };
  });
  result.issues = [];
  const check = (ok, text) => { if (!ok) result.issues.push(text); };
  check(result.sidebar > 200, 'Sidebar is open');
  check(Math.abs(result.header.left - result.tabs.left) <= 1 && Math.abs(result.tabs.left - result.content.left) <= 1, `Shared left edge: header ${result.header.left}, tabs ${result.tabs.left}, cards ${result.content.left}`);
  check(Math.abs((result.header.right - result.header.left) - (result.content.right - result.content.left)) <= 1, `Content width ${result.content.right - result.content.left} equals header ${result.header.right - result.header.left}`);
  for (const tab of result.widths) check(Math.abs(tab.actual - tab.intrinsic) <= 1, `Intrinsic tab ${tab.label}: ${tab.actual} vs ${tab.intrinsic}`);
  console.log(JSON.stringify(result, null, 2));
  console.log(`${result.issues.length ? 'FAIL' : 'PASS'} Artifacts 1024 geometry, ${result.issues.length} failures`);
} finally { await browser.close(); await server.close(); }
if (process.env.GEOMETRY_REPORT) fs.writeFileSync(process.env.GEOMETRY_REPORT, JSON.stringify(result, null, 2) + '\n');
assert.deepEqual(result.issues, []);
