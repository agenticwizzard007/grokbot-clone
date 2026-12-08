import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { redactText as server } from '../server/src/activity/redact.ts';
import { redactText as companion } from '../companion/cli-bridge.mjs';

for (const [name, redact] of [['server', server], ['companion', companion]] as const) {
  for (const [shape, input, expected] of [
    ['hyphenated plain text', 'a-'.repeat(50_000) + '!', 'a-'.repeat(50_000) + '!'],
    ['hyphenated secret key', 'a-'.repeat(50_000) + 'secret=value', 'a-'.repeat(50_000) + 'secret=[redacted]'],
    ['unterminated escaped quotes', 'secret="' + 'secret=\\"'.repeat(12_500), 'secret="[redacted]"' + 'secret=[redacted]"'.repeat(12_499)],
  ] as const) test(`${name} redactor scans ${shape} within 250 ms`, () => {
    const start = performance.now();
    const result = redact(input);
    const elapsed = performance.now() - start;
    // Check the budget first to keep baseline failure output bounded.
    assert.ok(elapsed < 250, `${shape} took ${elapsed.toFixed(3)} ms`);
    assert.equal(result, expected);
  });
}
