// Model picker v2 artboards: static HTML on the v3 tokens, rendered to PNG with Playwright.
// Usage: node docs/design/model-picker-v2/gen/build.mjs
// Writes docs/design/model-picker-v2/design/<state>-<width>-<theme>.png, html/<same>.html and index.html.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const out = path.resolve(here, '../design');
const htmlDir = path.join(out, 'html');
fs.mkdirSync(htmlDir, { recursive: true });
const marks = JSON.parse(fs.readFileSync(path.join(root, 'docs/design/paper/gen/marks.json'), 'utf8'));

const icon = {
  down: '<path d="m6 9 6 6 6-6"/>', right: '<path d="m9 18 6-6-6-6"/>', left: '<path d="m15 18-6-6 6-6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>', x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>', up: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
};
const i = (name, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24" aria-hidden="true">${icon[name]}</svg>`;
const mark = provider => `<svg class="mark ${provider === 'claude' ? 'claude' : ''}" viewBox="0 0 24 24" aria-hidden="true"><path d="${marks[provider === 'claude' ? 'claude' : 'openai'][0]}"/></svg>`;

// Real names and levels, verified against the installed CLIs (see DESIGN.md, Effort table).
const CODEX = ['GPT-6-Astra', 'GPT-6.1-Sol', 'GPT-6.1 Terra', 'GPT-6-Sol', 'GPT-6-Luna', 'GPT-5.6-Sol', 'GPT-5.6-Terra', 'GPT-5.6-Luna', 'GPT-5.5'];
const CLAUDE = ['Opus 5.5', 'Fable 5.2', 'Sonnet 5.5', 'Haiku 5.5', 'Opus 4.6', 'Haiku 4.5'];
const CODEX_LEVELS = [
  ['Low', 'Fast responses with lighter reasoning'], ['Medium', 'Balances speed and reasoning depth for everyday tasks'],
  ['High', 'Greater reasoning depth for complex problems'], ['Xhigh', 'Extra high reasoning depth for complex problems'],
  ['Max', 'Maximum reasoning depth for the hardest problems'], ['Ultra', 'Maximum reasoning with automatic task delegation'],
];
const CLAUDE_LEVELS = [['Low'], ['Medium'], ['High'], ['Extra'], ['Max']];

const STATES = {
  chip: { title: 'Closed composer chip', agent: { provider: 'claude', model: 'Fable 5.2', chip: 'Fable', effort: 'High' }, open: false },
  collapsed: { title: 'Open, providers collapsed', agent: { provider: 'codex', model: 'GPT-6-Sol', chip: 'GPT-6-Sol', effort: 'High', fast: true }, open: 'main', expanded: [] },
  expanded: { title: 'Open, active provider expanded (default)', agent: { provider: 'codex', model: 'GPT-6-Sol', chip: 'GPT-6-Sol', effort: 'High', fast: true }, open: 'main', expanded: ['codex'] },
  'effort-codex': { title: 'Effort submenu, Codex model (Ultra)', agent: { provider: 'codex', model: 'GPT-6-Sol', chip: 'GPT-6-Sol', effort: 'High', fast: true }, open: 'effort' },
  'effort-claude': { title: 'Effort submenu, Claude model (Extra)', agent: { provider: 'claude', model: 'Fable 5.2', chip: 'Fable', effort: 'High', fast: true }, open: 'effort' },
  'no-effort': { title: 'Model without effort (no Effort row)', agent: { provider: 'claude', model: 'Haiku 4.5', chip: 'Haiku 4.5', effort: null, fast: false }, open: 'main', expanded: ['claude'] },
};

function chip(agent, open) {
  return `<span class="chip${open ? ' open' : ''}">${mark(agent.provider)}<span class="name">${agent.chip}</span>${agent.effort ? `<span class="effort">${agent.effort}</span>` : ''}${i('down', 'chev')}</span>`;
}

function summary(agent) {
  const plan = agent.provider === 'codex' ? 'Codex CLI' : 'Claude Code';
  const controls = agent.effort || agent.fast ? `<div class="sum__controls">
      ${agent.effort ? `<div class="ctl ctl--effort"><span class="lbl">Effort</span><span class="ctl__value">${agent.effort}${i('right')}</span></div>` : '<div class="ctl ctl--effort"></div>'}
      ${agent.fast ? `<div class="ctl ctl--fast">${i('zap')}Fast<span class="switch"></span></div>` : ''}
    </div>` : '';
  return `<div class="sum"><div class="sum__model">${mark(agent.provider)}<div class="sum__text"><span class="sum__name">${agent.model}</span><span class="sum__plan">${plan}</span></div><span class="close">${i('x')}</span></div>${controls}</div>`;
}

function group(provider, models, open, selected) {
  const name = provider === 'codex' ? 'Codex CLI' : 'Claude Code';
  return `<div class="ghead${open ? ' is-open' : ''}">${mark(provider)}<span class="gname">${name}</span>${open ? '' : `<span class="count">${models.length}</span>`}${i('down', 'gchev')}</div>
  ${open ? `<div class="rows">${models.map(m => `<div class="row${m === selected ? ' sel' : ''}">${mark(provider)}<span class="rname">${m}</span>${m === selected ? i('check', 'check') : ''}</div>`).join('')}</div>` : ''}`;
}

function mainView(state) {
  const a = state.agent;
  const order = a.provider === 'codex' ? [['codex', CODEX], ['claude', CLAUDE.slice(0, 4)]] : [['claude', CLAUDE], ['codex', CODEX]];
  return `${summary(a)}
  <div class="search">${i('search')}Search models</div>
  <div class="list">${order.map(([p, models]) => group(p, models, state.expanded.includes(p), a.model)).join('')}</div>
  <div class="foot"><a>Manage plans</a><a>API keys</a><a>Usage</a><span class="spacer"></span><a>Edit</a></div>`;
}

function effortView(state) {
  const a = state.agent;
  const levels = a.provider === 'codex' ? CODEX_LEVELS : CLAUDE_LEVELS;
  const top = levels.at(-1)[0];
  return `<div class="vhead"><span class="back">${i('left')}Effort</span><span class="close">${i('x')}</span></div>
  <div class="vsub">${mark(a.provider)}${a.model}</div>
  <div class="rows" role="radiogroup">${levels.map(([label, desc]) => `<div class="opt${label === a.effort ? ' sel' : ''}"><span class="opt__text"><span class="opt__label${label === top ? ' uc' : ''}">${label}</span>${desc ? `<span class="opt__desc">${desc}</span>` : ''}</span>${label === a.effort ? i('check', 'check') : ''}</div>`).join('')}</div>`;
}

function artboard(key, width, theme) {
  const state = STATES[key];
  const phone = width < 760;
  const height = phone ? 844 : 900;
  const a = state.agent;
  const menu = state.open ? `${phone ? '<div class="scrim"></div>' : ''}<div class="menu" id="menu">${phone ? '<div class="grab"></div>' : ''}${state.open === 'effort' ? effortView(state) : mainView(state)}</div>` : '';
  const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="../../gen/picker.css"></head>
<body class="${theme}"><div id="artboard" class="${phone ? 'phone' : 'desktop'}" style="width:${width}px;height:${height}px">
  ${phone ? '' : '<div class="side"><div class="sk"></div><div class="sk"></div><div class="sk short"></div><div class="sk"></div><div class="sk"></div></div>'}
  <div class="main">
    <div class="head"><span class="avatar"></span><span><b>Atlas</b><small>${a.chip}${a.effort ? ` · ${a.effort}` : ''}</small></span></div>
    <div class="thread"><div class="bubble">Summarize the open pull requests for me.</div><div class="reply">Three are open. Two are waiting on review and one has failing checks.</div></div>
    <div class="dock"><div class="composer" id="composer"><span class="ibtn">${i('plus')}</span><span class="field">Message Atlas</span>${phone ? '<span></span>' : ''}<span id="chip">${chip(a, !!state.open)}</span><span class="ibtn cta">${i('up')}</span></div>${phone ? '' : '<div class="note">Atlas can make mistakes. Check important work.</div>'}</div>
  </div>
  ${menu}
</div>
<script>
  // Desktop: the popover sits 10 px above the composer, right aligned to its edge.
  const menu = document.getElementById('menu'), composer = document.getElementById('composer');
  if (menu && !document.getElementById('artboard').classList.contains('phone')) {
    const box = composer.getBoundingClientRect(), board = document.getElementById('artboard').getBoundingClientRect();
    menu.style.left = (box.right - board.left - menu.offsetWidth) + 'px';
    menu.style.bottom = (board.bottom - box.top + 10) + 'px';
  }
</script></body></html>`;
  // Phone layout: the composer controls row holds add, spacer, chip and send.
  return { html: phone ? html.replace('<span class="field">Message Atlas</span><span></span>', '<span class="field">Message Atlas</span><span class="ibtn" style="visibility:hidden"></span>') : html, height };
}

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const index = [];
const checks = [];
try {
  const page = await browser.newPage({ deviceScaleFactor: 2 });
  for (const key of Object.keys(STATES)) for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
    const name = `${key}-${width}-${theme}`;
    const { html, height } = artboard(key, width, theme);
    const file = path.join(htmlDir, `${name}.html`);
    fs.writeFileSync(file, html);
    await page.setViewportSize({ width, height });
    await page.goto(`file://${file}`);
    await page.evaluate(() => document.fonts.ready);
    // Design checks: no label overflows its box and the menu fits inside the artboard.
    const issues = await page.evaluate(() => {
      const found = [];
      const board = document.getElementById('artboard').getBoundingClientRect();
      for (const el of document.querySelectorAll('.menu *, .chip *')) {
        if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== 'visible') found.push(`overflow ${el.className}`);
      }
      const menu = document.getElementById('menu')?.getBoundingClientRect();
      if (menu && (menu.top < board.top || menu.left < board.left || menu.right > board.right + 0.5)) found.push('menu outside artboard');
      for (const row of document.querySelectorAll('.row, .ghead, .opt, .ctl, .foot a')) {
        const h = row.getBoundingClientRect().height; if (h && h < 36) found.push(`short ${row.className} ${h}`);
      }
      return found;
    });
    if (issues.length) checks.push(`${name}: ${issues.join('; ')}`);
    await page.locator('#artboard').screenshot({ path: path.join(out, `${name}.png`) });
    index.push({ name, title: STATES[key].title, width, theme });
  }
} finally { await browser.close(); }

fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Model picker v2 artboards</title>
<style>body{font:14px/20px Inter,system-ui,sans-serif;margin:24px;background:#F5F6F7;color:#18202A}h2{margin:32px 0 8px}figure{display:inline-block;margin:0 16px 16px 0;vertical-align:top}img{border:1px solid #DCDEE0;max-height:600px}figcaption a{color:#3043AB}</style>
<h1>Model picker v2 artboards</h1><p>Static HTML artboards on the v3 tokens (Paper was not reachable from the session). Click a caption to download the PNG.</p>
${Object.keys(STATES).map(key => `<h2>${STATES[key].title}</h2>${index.filter(x => x.name.startsWith(`${key}-`)).map(x => `<figure><img src="${x.name}.png" alt="${x.name}"><figcaption><a href="${x.name}.png" download>${x.name}.png</a></figcaption></figure>`).join('')}`).join('\n')}
`);
console.log(`${index.length} artboards written to ${path.relative(root, out)}`);
if (checks.length) { console.log(checks.join('\n')); process.exitCode = 1; }
