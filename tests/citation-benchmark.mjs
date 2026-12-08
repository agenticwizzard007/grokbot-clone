import { execFileSync, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { citationHelpers, unmatchedTicks } from './fixtures/citation-performance.mjs';
const baseline = 'bb9c81fcac7f0462928066fa4cf3bbe435ee0faa';
const [revision = 'head', shape, length] = process.argv.slice(2);
const shapes = ['slashes', 'title', 'backticks', 'redactor-dashes', 'redactor-key', 'percent', 'escapes', 'many-urls'];
if (!shape) {
  for (const name of shapes) for (const n of [10_000, 32_000, 100_000, 1_000_000]) {
    const run = spawnSync(process.execPath, [import.meta.filename, revision, name, String(n)], { encoding: 'utf8', timeout: 12_000 });
    console.log(run.status === 0 ? run.stdout.trim() : JSON.stringify({ revision, name, n, timeoutMs: 12000, error: run.error?.message ?? run.stderr }));
  }
} else {
  const source = revision === 'base' ? execFileSync('git', ['show', `${baseline}:companion/cli-bridge.mjs`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }) : undefined;
  const h = citationHelpers(undefined, source);
  const n = Number(length);
  const build = n => shape === 'title' ? 'a'.repeat(n) : shape === 'backticks' ? unmatchedTicks(n)
    : shape === 'redactor-dashes' ? 'a-'.repeat(n / 2) + '!'
    : shape === 'redactor-key' ? 'a-'.repeat(n / 2) + 'secret=value'
    : shape === 'percent' ? 'https://example.test/' + '%ab'.repeat(n / 3)
    : shape === 'escapes' ? 'https://example.test/' + '\\('.repeat(n / 2)
    : shape === 'many-urls' ? 'https://example.test/a '.repeat(n / 23)
    : 'https://example.test/' + '/'.repeat(n) + 'x';
  const observe = h.nativeSearchObserver('codex', () => {});
  const run = text => shape === 'title' ? h.citationMention(text, 'a'.repeat(text.length / 2))
    : shape === 'backticks' ? h.citationProse(text)
    : shape.startsWith('redactor') ? h.redactText(text)
    : shape === 'many-urls' ? observe.citeReply(JSON.stringify({text,tool_calls:[]}))
    : h.citationKey(text);
  for (let i = 0; i < 5; i++) run(build(1000));
  const input = build(n), start = performance.now();
  run(input);
  console.log(JSON.stringify({revision,name:shape,n,inputLength:input.length,ms:+(performance.now()-start).toFixed(3)}));
}
