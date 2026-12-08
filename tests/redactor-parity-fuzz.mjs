import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { citationHelpers } from './fixtures/citation-performance.mjs';
const baseline = 'bb9c81fcac7f0462928066fa4cf3bbe435ee0faa';
const source = execFileSync('git', ['show', `${baseline}:companion/cli-bridge.mjs`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
const base = citationHelpers(undefined, source), head = citationHelpers();
let seed = 0xbaba1234;
const random = n => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
const pick = values => values[random(values.length)];
const chars = [...'aAZ09_-+.', 'é', '\ud800'];
const token = () => Array.from({length:random(32)}, () => pick(chars)).join('');
const quotes = ['', "'", '"'], spaces = ['', ' ', '\t', '\r\n', '\u2028'];
const values = ['value', '[redacted]', '[redacted-extra]', 'two words', '\\', '\\"', "\\'", '\\\n', '\\\r', 'a"b', "a'b", 'a:b@host', 'abc://user:password@host', '"', "'", '\n', '\ud800'];
for (let i = 0; i < 200_000; i++) {
  const parts = [];
  for (let j = 0; j < 1 + i % 4; j++) {
    const key = pick(['secret', 'password', token() + pick(['-secret', '_password', 'secret', 'password']), 'api_key', '2fa_code', 'x-api-key', 'client_secret', 'token', 'auth']);
    parts.push(token() + pick(quotes) + key + pick(quotes) + pick(spaces) + pick([':', '=', ':=', '']) + pick(spaces) + pick(quotes) + pick(values) + pick(quotes));
  }
  parts.push(token() + '://user:' + pick(values) + pick(['@host', '/', '', '://user:pass@host']));
  const text = parts.join(pick([' ', '', '\n', ';']));
  assert.equal(head.redactText(text), base.redactText(text), `case ${i}, seed ${seed >>> 0}: ${JSON.stringify(text)}`);
}
console.log(JSON.stringify({baseline, cases:200000, failures:0}));
