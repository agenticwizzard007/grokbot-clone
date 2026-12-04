// node --import tsx --test tests/mobile-readiness.test.mts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const css = readFileSync(new URL('../web/src/styles/mobile-readiness.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Top-level blocks as [prelude, body], by brace matching. */
function blocks(source: string) {
  const out: [string, string][] = [];
  let depth = 0, start = 0, prelude = '';
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '{') { if (depth === 0) { prelude = source.slice(start, i).trim(); start = i + 1; } depth++; }
    else if (source[i] === '}') { depth--; if (depth === 0) { out.push([prelude, source.slice(start, i)]); start = i + 1; } }
  }
  return out;
}

const luminance = (hex: string) => {
  const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.replace('#', '').slice(i, i + 2), 16) / 255)
    .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('the phone stylesheet leaves desktop unchanged', () => {
  const top = blocks(css);
  assert.ok(top.length > 5);
  for (const [prelude, body] of top) {
    assert.match(prelude, /^@media /, `top-level rule outside a media query: ${prelude}`);
    if (/min-width:\s*761px/.test(prelude)) {
      // The only desktop rule keeps the new generic provider mark invisible, preserving the old empty slot.
      assert.deepEqual(blocks(body).map(([selector]) => selector), ['.provider-icon--generic']);
      assert.match(body, /visibility:\s*hidden/);
      continue;
    }
    assert.match(prelude, /max-width:\s*760px|pointer:\s*coarse|hover:\s*none/, `not phone or touch scoped: ${prelude}`);
  }
});

test('control borders reach 3:1 and placeholders 4.5:1 on their surfaces in both themes', () => {
  const tokenBlock = (selector: RegExp) => {
    const media = blocks(css).find(([, body]) => /--color-border-control/.test(body))!;
    const found = blocks(media[1]).find(([prelude]) => selector.test(prelude));
    assert.ok(found, `token block ${selector}`);
    const value = (name: string) => found![1].match(new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`))?.[1];
    return { border: value('color-border-control')!, placeholder: value('color-text-placeholder')! };
  };
  // Field and card surfaces from tokens.css and settings-reference.css.
  const themes = [
    { name: 'light', block: /^body$/, surfaces: ['#FFFFFF', '#FBFAF7', '#F5F6F7'], fields: ['#FFFFFF', '#F5F6F7', '#EDEFFA'] },
    { name: 'dark', block: /^:root\[data-theme='dark'\] body$/, surfaces: ['#1D2A3B', '#253348', '#223144', '#17222F'], fields: ['#1D2A3B', '#253348', '#223144'] },
    { name: 'Settings light', block: /^body:has\(\.settings-reference\)/, surfaces: ['#FFFFFF', '#FAFAFA', '#F4F4F4'], fields: ['#FFFFFF'] },
    { name: 'Settings dark', block: /^:root\[data-theme='dark'\] body:has/, surfaces: ['#202022', '#19191B', '#2D2D30'], fields: ['#202022'] },
  ];
  for (const theme of themes) {
    const { border, placeholder } = tokenBlock(theme.block);
    for (const surface of theme.surfaces) assert.ok(contrast(border, surface) >= 3, `${theme.name} control border ${border} on ${surface}: ${contrast(border, surface).toFixed(2)}`);
    for (const field of theme.fields) assert.ok(contrast(placeholder, field) >= 4.5, `${theme.name} placeholder ${placeholder} on ${field}: ${contrast(placeholder, field).toFixed(2)}`);
  }
  // The decorative card dividers stay as they were.
  const tokens = readFileSync(new URL('../web/src/styles/tokens.css', import.meta.url), 'utf8');
  assert.match(tokens, /--color-border-tertiary: #EBECEE;/);
  assert.match(tokens, /--color-border-secondary: #DCDEE0;/);
});

test('phone disclosure rows use a rotating chevron and a 44px minimum height', () => {
  const phone = blocks(css).filter(([prelude]) => /max-width:\s*760px/.test(prelude)).map(([, body]) => body).join('\n');
  assert.match(phone, /settings-disclosure[^{]*> summary \{[^}]*min-height: 52px/);
  assert.match(phone, /> summary::before \{ content: none; \}/);
  assert.match(phone, /\[open\] > summary::after \{ transform: rotate\(45deg\); \}/);
});
