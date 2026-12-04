// LS: source-level guards for layout stability. The browser measurement is
// tests/layout-shift-ui.mjs; these keep the structural pieces from drifting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const read = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('pane geometry that decides the first paint ships with the shell, not a lazy chunk', () => {
  const shell = read('web/src/styles/shell.css');
  assert.match(shell, /\.app \.has-bot-details > \.chat-pane \{ display: none; \}/);
  assert.match(shell, /\.app \.bot-details-pane \{ display: flex; flex: 1 1 0; width: 100%;/);
  assert.doesNotMatch(read('web/src/styles/bot-details.css'), /\.has-bot-details > \.chat-pane|\.app \.bot-details-pane \{/, 'one source of truth for the pane geometry');
  assert.match(read('web/src/AuthenticatedShell.tsx'), /import '\.\/styles\/shell\.css';/);
  assert.match(read('web/src/styles/base.css'), /\.flock-mark \{ display: inline-flex;/);
  assert.match(read('web/src/main.tsx'), /import '\.\/styles\/skeletons\.css';/);
});

test('fonts are WOFF2 subsets with metric-matched fallbacks and preloads', () => {
  const base = read('web/src/styles/base.css');
  assert.doesNotMatch(base, /\.ttf|truetype/);
  for (const weight of ['400', '500', '600']) for (const subset of ['latin', 'ext']) {
    assert.ok(fs.existsSync(new URL(`../web/src/assets/fonts/inter-${weight}-${subset}.woff2`, import.meta.url)), `${weight} ${subset}`);
    assert.match(base, new RegExp(`url\\('\\.\\./assets/fonts/inter-${weight}-${subset}\\.woff2'\\) format\\('woff2'\\)`));
  }
  // Ext faces come first, so the later Latin face wins for Latin text.
  assert.ok(base.indexOf('inter-600-ext') < base.indexOf('inter-400-latin'));
  // Both Instrument Sans family names resolve to one file, so headings swap once.
  assert.match(base, /font-family: 'Instrument Sans';[^}]*@fontsource-variable\/instrument-sans\/files\/instrument-sans-latin-wght-normal\.woff2/);
  for (const file of ['web/src/components/config/AgentConfiguration.tsx', 'web/src/components/config/TaskCards.tsx']) assert.doesNotMatch(read(file), /@fontsource-variable/);
  for (const face of ["'Inter Fallback'; font-weight: 400", "'Inter Fallback'; font-weight: 600 900", "'Inter Fallback Roboto'; font-weight: 400", "'Instrument Sans Fallback'; font-weight: 600 900"]) {
    assert.match(base, new RegExp(`font-family: ${face}; src: local\\([^;]+; size-adjust: [\\d.]+%; ascent-override: [\\d.]+%; descent-override: [\\d.]+%; line-gap-override: 0%; \\}`), face);
  }
  // The fallbacks are in the stacks only until the fonts are ready, so loaded pages
  // compute the same font stacks as before.
  assert.match(base, /:root:not\(\[data-fonts-ready\]\) \{\n {2}--font-stack: Inter, 'Inter Fallback', 'Inter Fallback Roboto', -apple-system/);
  assert.match(read('web/src/lib/fonts.ts'), /setAttribute\('data-fonts-ready', ''\)/);
  assert.match(read('web/src/main.tsx'), /markFontsReady\(\);/);
  const vite = read('web/vite.config.ts');
  for (const name of ['inter-400-latin', 'inter-600-latin', 'instrument-sans-latin-wght-normal']) assert.ok(vite.includes(name), name);
  assert.match(vite, /rel="preload" href="\$\{href\}" as="font" type="font\/woff2" crossorigin/);
});

test('fingerprinted fonts are cached as immutable by the app server', () => {
  const server = read('server/src/tenant-app.ts');
  assert.match(server, /javascript\|text\\\/css\|font\\\/woff2/);
  assert.match(server, /\\\.\(js\|css\|woff2\)\$/);
});

test('loading fallbacks are skeletons, not bare text', () => {
  const shell = read('web/src/AuthenticatedShell.tsx'), app = read('web/src/App.tsx');
  assert.doesNotMatch(shell, /role="status">Loading\.\.\.</);
  assert.match(shell, /<Suspense fallback=\{<DetailsSkeleton \/>\}><DetailsPanel/);
  assert.match(app, /<Suspense fallback=\{<BootSkeleton \/>\}><AuthenticatedApp/);
  assert.doesNotMatch(read('web/src/components/config/AgentConfiguration.tsx'), /Loading configuration\.\.\./);
  assert.match(read('web/src/styles/skeletons.css'), /@media \(prefers-reduced-motion: no-preference\) \{\n {2}\.skeleton-bar \{ animation:/);
});
