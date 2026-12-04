// PB-P screenshot matrix: Paper v3 references (generator renders) and the matching
// app screens on the local seeded layout fixture. Local data only, no live app.
// Usage:
//   node tests/pb-p-capture.mjs references OUTDIR          (needs HTML from gen/render.py in PAPER_HTML)
//   node tests/pb-p-capture.mjs app OUTDIR [ROOT]          (ROOT defaults to this checkout)
// Env: PBP_WIDTHS=320,390,1280  PBP_SLUGS=bots,tasks  PAPER_HTML=/tmp/paper-html
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { layoutServer } from './layout-fixture.mjs';
import { preparePbeState } from './paper-pbe-states.mjs';

import { SCREENS } from './pb-p-capture-screens.mjs';

const [mode, outArg, rootArg] = process.argv.slice(2);
const out = path.resolve(outArg || '.context/pb-p'); fs.mkdirSync(out, { recursive: true });
const widths = (process.env.PBP_WIDTHS || '320,390,1280').split(',').map(Number);
const only = process.env.PBP_SLUGS?.split(',');
const screens = SCREENS.filter(s => !only || only.includes(s.slug));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });

async function references() {
  const html = path.resolve(process.env.PAPER_HTML || '/tmp/paper-html');
  for (const { slug } of screens) for (const [device, width] of [['m', 390], ['d', 1280]]) for (const theme of ['light', 'dark']) {
    const file = path.join(html, `${slug}-${device}-${theme[0]}.html`);
    const page = await browser.newPage({ viewport: { width: width + 40, height: 1000 } });
    await page.goto('file://' + file); await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(150);
    await page.locator('#artboard').screenshot({ path: path.join(out, `${slug}-${width}-${theme}.png`) });
    await page.close();
  }
}

async function app() {
  const server = await layoutServer({ root: path.resolve(rootArg || '.') });
  const metrics = [];
  try {
    for (const width of widths) for (const theme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: { width, height: width <= 760 ? 844 : 900 }, reducedMotion: 'reduce', colorScheme: theme, locale: 'en-US', timezoneId: 'UTC' });
      await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
      await context.addInitScript(theme => { if (location.origin === 'null') return; localStorage.setItem('swarm.theme', theme); localStorage.setItem('swarm.sidebarCollapsed', '0'); }, theme);
      const page = await context.newPage(); page.setDefaultTimeout(15000);
      for (const s of screens) {
        const name = `${s.slug}-${width}-${theme}`;
        try {
          if (s.signedOut) await context.clearCookies(); else await context.addCookies([{ name: 'swarm_session', value: 'layout-test-token', url: server.base }]);
          await page.unrouteAll({ behavior: 'ignoreErrors' });
          if (s.code) await page.route('**/api/auth/phone/start', r => r.fulfill({ json: { id: 'layout-code', delivery: 'sent', textNumber: null, line: null } }));
          const hash = ((width <= 760 && s.phoneHash) || s.hash).replace('{bot}', server.fixture.bot.id).replace('{room}', server.fixture.room);
          await page.goto('about:blank'); await page.goto(server.base + '/' + hash);
          await page.locator(s.signedOut ? '.signin, .access-signin, .join' : '.shell-header:visible, .app-settings:visible').first().waitFor();
          if (s.code) {
            await page.locator('input[type=tel]').fill('+15555550123');
            await page.getByRole('button', { name: 'Continue with phone', exact: true }).click();
            await page.getByRole('textbox', { name: '6-digit code' }).waitFor();
          }
          await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(400);
          if (s.state) await preparePbeState(page, s.state, server.fixture.bot.id);
          if (s.type) {
            const lines = width > 760 && s.type > 1 ? 3 : s.type;
            await page.locator('.composer__input').fill(Array.from({ length: lines }, (_, i) => `Draft line ${i + 1} for the launch plan`).join('\n'));
          }
          if (s.picker) { await page.locator('.model-pill').click(); await page.locator('.model-menu').waitFor(); }
          if (s.nav) {
            if (width > 760) { await page.keyboard.press('Control+b'); await page.getByRole('button', { name: /Account & settings$/ }).click(); }
            else await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
          }
          await page.waitForTimeout(350);
          metrics.push({ name, ...(await page.evaluate(() => {
            const main = document.querySelector('[data-layout="page"]:not([hidden])');
            const r = main?.getBoundingClientRect(), cs = main && getComputedStyle(main);
            const content = main?.querySelector('.layout-page__content')?.getBoundingClientRect();
            return { page: main ? { type: main.dataset.pageType ?? main.className, width: r.width, padL: cs.paddingLeft, padR: cs.paddingRight, content: content?.width } : null,
              h1: [...document.querySelectorAll('h1')].filter(h => h.checkVisibility()).map(h => h.innerText),
              sections: [...document.querySelectorAll('.layout-section__header h2, .settings-reference h2')].filter(h => h.checkVisibility()).map(h => h.innerText),
              back: [...document.querySelectorAll('.shell-back, [class*="back"]')].filter(b => b.checkVisibility() && b.matches('button, a')).map(b => b.innerText.trim()).filter(Boolean),
              tabs: !!document.querySelector('.phone-tabs')?.checkVisibility(), sidebar: !!document.querySelector('.sidebar')?.checkVisibility(),
              hscroll: document.documentElement.scrollWidth > innerWidth + 1,
              // Rule 0.3: visible labels that are cut by ellipsis, line clamp or clipping.
              truncated: [...document.body.querySelectorAll('*')].filter(el => {
                if (!el.checkVisibility() || el.closest('.sr-only, [aria-hidden="true"], input, textarea, select') || ![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) return false;
                const cs = getComputedStyle(el);
                const cut = cs.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1 || cs.webkitLineClamp !== 'none' && el.scrollHeight > el.clientHeight + 1;
                return cut && (cs.textOverflow === 'ellipsis' || cs.webkitLineClamp !== 'none' || cs.overflowX === 'hidden' || cs.overflowX === 'clip');
              }).map(el => `${el.className || el.tagName}: ${el.innerText.trim().slice(0, 40)}`),
              // Rule 0.5: no em or en dashes in visible copy.
              dashes: (document.body.innerText.match(/[^\n]{0,30}[–—][^\n]{0,30}/g) || []) };
          })) });
          await page.screenshot({ path: path.join(out, `${name}.png`) });
          console.log('ok', name);
        } catch (e) { console.log('FAIL', name, e.message.split('\n')[0]); metrics.push({ name, error: e.message.split('\n')[0] }); }
      }
      await context.close();
    }
  } finally { await server.close(); }
  fs.writeFileSync(path.join(out, 'metrics.json'), JSON.stringify(metrics, null, 2));
}

try { await (mode === 'references' ? references() : app()); } finally { await browser.close(); }
