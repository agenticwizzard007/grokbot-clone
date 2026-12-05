// Regenerates the fix 1205-b fixture images with local Chrome: a 320x220 bar chart (what a Bot renders on its
// computer) and a 1280x720 screen (what a computer screenshot returns). Run: node tests/fixtures/fix-1205-b/make-fixtures.mjs
import path from 'node:path';
import { chromium } from 'playwright';
const dir = path.dirname(new URL(import.meta.url).pathname);
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 320, height: 220 } });
const bars = [['Mon', 42], ['Tue', 58], ['Wed', 51], ['Thu', 73], ['Fri', 66]];
await page.setContent(`<body style="margin:0;background:#fff;font:12px system-ui;color:#333"><svg width="320" height="220" viewBox="0 0 320 220">
  <text x="16" y="22" font-size="13" font-weight="600">Weekly signups</text>
  <line x1="40" y1="190" x2="304" y2="190" stroke="#c9ced6"/>
  ${bars.map(([d, v], i) => `<rect x="${52 + i * 50}" y="${190 - v * 2}" width="30" height="${v * 2}" fill="#3043AB" rx="3"/><text x="${67 + i * 50}" y="206" text-anchor="middle" fill="#666">${d}</text><text x="${67 + i * 50}" y="${184 - v * 2}" text-anchor="middle" fill="#333">${v}</text>`).join('')}
</svg></body>`);
await page.screenshot({ path: path.join(dir, 'bar_chart.png') });
await page.setViewportSize({ width: 1280, height: 720 });
await page.setContent(`<body style="margin:0;font:18px system-ui;background:#eef1f5;height:720px">
  <div style="height:44px;background:#dfe3ea;display:flex;align-items:center;padding:0 16px;color:#555">https://example.com/</div>
  <div style="max-width:600px;margin:120px auto;background:#fff;border-radius:12px;padding:32px;box-shadow:0 6px 24px rgba(0,0,0,.12)"><h1 style="margin:0 0 16px">Example Domain</h1>
  <p style="color:#555;line-height:1.5">This domain is for use in documentation examples without needing permission.</p></div></body>`);
await page.screenshot({ path: path.join(dir, 'screen.png') });
await browser.close();
