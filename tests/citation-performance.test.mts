import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { citationHelpers, unmatchedTicks } from './fixtures/citation-performance.mjs';

const helpers = citationHelpers();
for (const [name, build, run, expected, budget] of [
  ['slash suffix', (n: number) => 'https://example.test/' + '/'.repeat(n) + 'x', (s: string) => helpers.citationKey(s), (s: string) => s, 250],
  ['overlapping title', (n: number) => 'a'.repeat(n), (s: string) => helpers.citationMention(s, 'a'.repeat(s.length / 2)), () => false, 250],
  ['unmatched backticks', unmatchedTicks, (s: string) => helpers.citationProse(s), (s: string) => ({ text: s, fence: '' }), 50],
] as const) {
  test(`citation ${name} scans adversarial 100k text within ${budget} ms`, t => {
    for (let i = 0; i < 5; i++) run(build(1000));
    for (const size of [10_000, 32_000, 100_000]) {
      const input = build(size);
      const start = performance.now();
      const result = run(input);
      const ms = performance.now() - start;
      t.diagnostic(JSON.stringify({ name, size, ms: +ms.toFixed(3) }));
      assert.deepEqual(result, expected(input));
      if (size === 100_000) assert.ok(ms < budget, `${name} took ${ms.toFixed(3)} ms, budget ${budget} ms`);
    }
  });
}
