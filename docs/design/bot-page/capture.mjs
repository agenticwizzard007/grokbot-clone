import fs from 'node:fs';
import { chromium } from 'playwright';
import { botPageServer, botPageContext, botPageRoutes, openBotPage } from '../../../tests/bot-page-fixture.mjs';
const phase = process.argv[2] || 'after';
const folder = new URL(`../../../.context/bpl/evidence/${phase}/`, import.meta.url); fs.mkdirSync(folder, { recursive: true });
const server = await botPageServer();
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
try {
  for (const width of [1024, 390, 1280]) {
    const context = await botPageContext(browser, server, width);
    const page = await context.newPage();
    for (const [tab, suffix] of botPageRoutes.filter(([tab])=>!process.env.BOT_PAGE_TABS||process.env.BOT_PAGE_TABS.split(',').some(prefix=>tab.startsWith(prefix)))) {
      await openBotPage(page, server, suffix);
      await page.screenshot({ path: new URL(`${tab}-${width}.png`, folder).pathname });
      console.log(`CAPTURE ${phase} ${tab} ${width}`);
    }
    await context.close();
  }
} finally { await browser.close(); await server.close(); }
