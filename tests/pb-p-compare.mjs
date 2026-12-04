// Side by side images: Paper reference | app screens. Local files only.
// Usage: node tests/pb-p-compare.mjs REFDIR APPDIR OUTDIR [BEFOREDIR]
// Phone: reference 390 | app 320 | app 390. Desktop: reference 1280 | app 1280.
// With BEFOREDIR the app columns show before and after.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { SCREENS } from './pb-p-capture-screens.mjs';

const [refDir, appDir, outDir, beforeDir] = process.argv.slice(2).map(p => p && path.resolve(p));
fs.mkdirSync(outDir, { recursive: true });
const only = process.env.PBP_SLUGS?.split(',');
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const img = (dir, name, label) => fs.existsSync(path.join(dir, name)) ? `<figure><figcaption>${label}</figcaption><img src="${pathToFileURL(path.join(dir, name))}"></figure>` : `<figure><figcaption>${label}: missing</figcaption></figure>`;
try {
  for (const { slug } of SCREENS.filter(s => !only || only.includes(s.slug))) for (const theme of ['light', 'dark']) for (const kind of ['phone', 'desktop']) {
    const cells = kind === 'phone'
      ? [img(refDir, `${slug}-390-${theme}.png`, 'Paper 390'), ...(beforeDir ? [img(beforeDir, `${slug}-390-${theme}.png`, 'Before 390')] : [img(appDir, `${slug}-320-${theme}.png`, 'App 320')]), img(appDir, `${slug}-390-${theme}.png`, beforeDir ? 'After 390' : 'App 390')]
      : [img(refDir, `${slug}-1280-${theme}.png`, 'Paper 1280'), ...(beforeDir ? [img(beforeDir, `${slug}-1280-${theme}.png`, 'Before 1280')] : []), img(appDir, `${slug}-1280-${theme}.png`, beforeDir ? 'After 1280' : 'App 1280')];
    const scale = kind === 'desktop' ? (beforeDir ? 0.5 : 0.6) : 1;
    const html = path.join(outDir, '.compare.html');
    fs.writeFileSync(html, `<style>body{margin:0;background:#888;font:600 14px sans-serif}.row{display:flex;gap:12px;padding:12px;align-items:flex-start;width:max-content}figure{margin:0}figcaption{color:#fff;padding:0 0 6px}img{display:block;zoom:${scale}}</style><div class="row">${cells.join('')}</div>`);
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => Promise.all([...document.images].map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; }))));
    await page.locator('.row').screenshot({ path: path.join(outDir, `${slug}-${kind}-${theme}.png`) });
  }
} finally { await browser.close(); fs.rmSync(path.join(outDir, '.compare.html'), { force: true }); }
