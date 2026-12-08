import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { redactText as server } from '../server/src/activity/redact.ts';
import { redactText as companion, nativeSearchObserver } from '../companion/cli-bridge.mjs';

for (const [name, redact] of [['server', server], ['companion', companion]] as const) {
  test(`${name} redactor scans 100k repeated JWT prefixes within 250 ms`, t => {
    for (const size of [10_000, 32_000, 100_000]) {
      const input = 'eyJ-'.repeat(size / 4);
      const started = performance.now();
      const result = redact(input);
      const ms = performance.now() - started;
      t.diagnostic(JSON.stringify({ name, size, ms: +ms.toFixed(3) }));
      assert.equal(result, input);
      if (size === 100_000) assert.ok(ms < 250, `JWT scan took ${ms.toFixed(3)} ms`);
    }
  });
}
for (const provider of ['codex', 'claude']) {
  test(`${provider} reply URL with 100k JWT prefixes finishes within 250 ms`, () => {
    const observe = nativeSearchObserver(provider, () => {});
    const reply = JSON.stringify({ text: 'https://example.test/' + 'eyJ-'.repeat(25_000), tool_calls: [] });
    const started = performance.now();
    const result = observe.citeReply(reply);
    const ms = performance.now() - started;
    assert.equal(result, reply);
    assert.ok(ms < 250, `reply JWT scan took ${ms.toFixed(3)} ms`);
  });
}
