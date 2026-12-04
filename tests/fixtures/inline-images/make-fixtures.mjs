// Regenerates the local image fixtures for the inline image tests. No network.
//   node tests/fixtures/inline-images/make-fixtures.mjs
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const dir = path.dirname(new URL(import.meta.url).pathname);
const write = (name, data) => fs.writeFileSync(path.join(dir, name), data);

/** A small animated GIF: two frames, four colours, codes kept at three bits by frequent clear codes. */
function gif(width, height, frames) {
  const bytes = [...Buffer.from('GIF89a'), width & 255, width >> 8, height & 255, height >> 8, 0xf1, 0, 0,
    0x24, 0x63, 0xeb, 0xf5, 0xf7, 0xfa, 0x10, 0xb9, 0x81, 0x1f, 0x2a, 0x37, // palette: blue, light, green, ink
    0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0];
  for (const paint of frames) {
    bytes.push(0x21, 0xf9, 4, 0, 50, 0, 0, 0, 0x2c, 0, 0, 0, 0, width & 255, width >> 8, height & 255, height >> 8, 0, 2);
    const codes = [];
    for (let i = 0; i < width * height; i++) { if (i % 2 === 0) codes.push(4); codes.push(paint(i % width, Math.floor(i / width))); }
    codes.push(5);
    const data = []; let acc = 0, bits = 0;
    for (const code of codes) { acc |= code << bits; bits += 3; while (bits >= 8) { data.push(acc & 255); acc >>= 8; bits -= 8; } }
    if (bits) data.push(acc & 255);
    for (let i = 0; i < data.length; i += 255) { const block = data.slice(i, i + 255); bytes.push(block.length, ...block); }
    bytes.push(0);
  }
  bytes.push(0x3b);
  return Buffer.from(bytes);
}
const ring = (shift) => (x, y) => { const d = Math.hypot(x - 80, y - 80); return d < 30 ? 3 : d < 64 ? (Math.floor((d + shift) / 12) % 2 ? 0 : 2) : 1; };
write('pulse.gif', gif(160, 160, [ring(0), ring(6)]));

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.setContent('<canvas></canvas>');
const draw = (spec) => page.evaluate(async ({ width, height, type, title, subtitle, hue }) => {
  const canvas = document.querySelector('canvas'); canvas.width = width; canvas.height = height;
  const g = canvas.getContext('2d');
  const bg = g.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, `hsl(${hue} 70% 46%)`); bg.addColorStop(1, `hsl(${(hue + 50) % 360} 74% 30%)`);
  // PNG stays flat so the fixture is small; lossy formats get the gradient.
  g.fillStyle = type === 'image/png' ? `hsl(${hue} 62% 40%)` : bg; g.fillRect(0, 0, width, height);
  g.globalAlpha = 0.16; g.fillStyle = '#fff';
  for (let i = 0; i < 7; i++) { g.beginPath(); g.arc(width * (0.62 + i * 0.07), height * (0.2 + (i % 3) * 0.3), height * (0.1 + i * 0.03), 0, Math.PI * 2); g.fill(); }
  g.globalAlpha = 1; g.fillStyle = '#fff';
  const unit = Math.min(width, height);
  g.font = `700 ${Math.round(unit * 0.11)}px sans-serif`; g.fillText(title, unit * 0.09, height * 0.48);
  g.font = `400 ${Math.round(unit * 0.05)}px sans-serif`; g.globalAlpha = 0.86; g.fillText(subtitle, unit * 0.09, height * 0.48 + unit * 0.1);
  const url = canvas.toDataURL(type, 0.82);
  return url.slice(url.indexOf(',') + 1);
}, spec);
const shots = [
  ['hero.png', { width: 1200, height: 627, type: 'image/png', title: 'Spring launch', subtitle: 'Hero image, 1200 x 627', hue: 210 }],
  ['banner-01.png', { width: 1200, height: 627, type: 'image/png', title: 'Banner 01', subtitle: 'Launch week, 1200 x 627', hue: 200 }],
  ['banner-02.jpg', { width: 1200, height: 627, type: 'image/jpeg', title: 'Banner 02', subtitle: 'Launch week, 1200 x 627', hue: 260 }],
  ['banner-03.webp', { width: 1200, height: 627, type: 'image/webp', title: 'Banner 03', subtitle: 'Launch week, 1200 x 627', hue: 150 }],
  ['square.jpg', { width: 1080, height: 1080, type: 'image/jpeg', title: 'Post', subtitle: 'Square, 1080 x 1080', hue: 20 }],
  ['tall.webp', { width: 600, height: 2400, type: 'image/webp', title: 'Tall', subtitle: '600 x 2400', hue: 300 }],
];
for (const [name, spec] of shots) write(name, Buffer.from(await draw(spec), 'base64'));
await browser.close();
console.log('Wrote', fs.readdirSync(dir).filter(f => !f.endsWith('.mjs')).join(', '));
