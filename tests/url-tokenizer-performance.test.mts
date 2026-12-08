import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { webUrlTokens as web } from '../web/src/lib/webUrlTokens.ts';
import { webUrlTokens as companion } from '../companion/cli-bridge.mjs';

const prefix = 'https://example.test/';
const sizes = [10_000, 32_000, 100_000];
// Leaves ample room for shared CI CPUs, while rejecting the old multi-second scan.
const budgetMs = 250;
for (const [name, tokenize] of [['web', web], ['companion', companion]] as const) {
  for (const tail of [false, true]) test(`${name}: 100k punctuation ${tail ? 'at the tail' : 'before a letter'} finishes within 250 ms`, t => {
    for (let i = 0; i < 10; i++) tokenize(prefix + '.'.repeat(128) + 'x');
    let largestMs = 0;
    for (const size of sizes) {
      const text = prefix + '.'.repeat(size) + (tail ? '' : 'x');
      const started = performance.now();
      const tokens = tokenize(text);
      const elapsedMs = performance.now() - started;
      t.diagnostic(JSON.stringify({ tokenizer: name, shape: tail ? 'tail' : 'interior', size, elapsedMs: Number(elapsedMs.toFixed(3)) }));
      assert.deepEqual(tokens, [{ index: 0, url: tail ? prefix : text }]);
      if (size === 100_000) largestMs = elapsedMs;
    }
    assert.ok(largestMs < budgetMs, `100k punctuation took ${largestMs.toFixed(3)} ms; budget is ${budgetMs} ms`);
  });

  test(`${name}: trimming matches the previous regex on deterministic random and adversarial URLs`, () => {
    const punctuation = ".,;:!?'*_~";
    const alphabet = punctuation + 'abcXYZ019/-=&%é中文';
    const samples = ['', 'x', punctuation, ...[...punctuation].flatMap(char => [char.repeat(1024), char.repeat(1024) + 'x', 'x' + char.repeat(1024)])];
    let seed = 0x12345678;
    const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
    for (let i = 0; i < 1000; i++) {
      let value = '';
      const length = next() % 256;
      for (let j = 0; j < length; j++) value += alphabet[next() % alphabet.length];
      samples.push(value);
    }
    for (const sample of samples) {
      const text = prefix + sample;
      assert.deepEqual(tokenize(text), [{ index: 0, url: text.replace(/[.,;:!?'*_~]+$/, '') }]);
    }
    // Trimming must not move the scan boundary or change following token indices.
    const text = `${prefix}one*** ${prefix}two...x, ${prefix}three~~~`;
    assert.deepEqual(tokenize(text), ['one', 'two...x', 'three'].map(part => ({ index: text.indexOf(prefix + part), url: prefix + part })));
  });
}
