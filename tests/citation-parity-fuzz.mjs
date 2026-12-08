import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { citationHelpers, unmatchedTicks } from './fixtures/citation-performance.mjs';

const baseline = 'bb9c81fcac7f0462928066fa4cf3bbe435ee0faa';
const source = execFileSync('git', ['show', `${baseline}:companion/cli-bridge.mjs`], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
const base = citationHelpers(undefined, source), head = citationHelpers();
const count = Number(process.env.CITATION_FUZZ_CASES ?? 200_000);
let seed = 0x48_5b_19_31;
const random = n => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
const pick = values => values[random(values.length)];
const atoms = ['a', 'A', 'b', '0', '_', '-', '/', '%', '%ab', '%2f', '%zz', '\\', '\\(', '(', ')', '[', ']', '{', '}', '.', ',', ':', '=', '?', '&', '\n', '\r', '\t', ' ', '`', '``', '```', '~~~~', "'", '"', 'é', '中文', 'İ', 'Σ', '😀', '\ud800', '\udc00', '\u2028', '\u2029', 'secret', 'password', 'api_key', 'Token', 'code', 'authorization', '-----BEGIN PRIVATE KEY-----'];
const word = () => Array.from({ length: random(35) }, () => pick(atoms)).join('');
const urls = ['https://example.test/a', "https://en.wikipedia.org/wiki/Ender's_Game", 'https://example.test/a,b?q=x,y', 'https://example.test/a*b_c', 'https://en.wikipedia.org/wiki/Mercury_(planet)', 'HTTPS://EXAMPLE.TEST/a/#fragment', 'https://example.test/%ab%2f%FF', 'https://example.test/中文😀', 'https://example.test/secret=value', 'https://user:password@example.test/a'];
function observer(helpers, provider, sources) {
  const events = [], observe = helpers.nativeSearchObserver(provider, event => events.push(event));
  if (provider === 'codex') observe({ type: 'item.completed', item: { id: 'fixture', type: 'web_search', results: sources } });
  else {
    observe({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'fixture', name: 'WebSearch', input: { query: 'fixture' } }] } });
    observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'fixture', content: sources }] } });
  }
  return { observe, events };
}
let cases = 0, replies = 0;
function check(text, phrase, url, sources) {
  const context = () => `case ${cases}, seed ${seed >>> 0}: ${JSON.stringify({ text, phrase, url })}`;
  assert.equal(head.citationKey(url), base.citationKey(url), context());
  assert.equal(head.citationMention(text, phrase), base.citationMention(text, phrase), context());
  assert.deepEqual(head.citationProse(text), base.citationProse(text), context());
  assert.equal(head.redactText(text), base.redactText(text), context());
  for (const provider of ['codex', 'claude']) {
    const old = observer(base, provider, sources), current = observer(head, provider, sources);
    assert.deepEqual(current.events, old.events, context());
    const body = JSON.stringify({ text, tool_calls: [], extra: 'preserved' });
    const expected = old.observe.citeReply(body), actual = current.observe.citeReply(body);
    assert.equal(actual, expected, context());
    // Compare a second pass too; baseline idempotence quirks remain byte-for-byte intact.
    assert.equal(current.observe.citeReply(actual), old.observe.citeReply(expected), context());
    replies++;
  }
  cases++;
}
const edges = ['', ...urls, '`x`', '\\``x`', '```\nhttps://example.test/a', '~~~\nx\n~~~', '````\n```\nx\n```\n````', '\\`x`', 'a'.repeat(1024), unmatchedTicks(1024), 'https://example.test/' + '/'.repeat(1024) + 'x', 'https://example.test/' + '/'.repeat(1024), ...["'", '"', '\\', '\n', '\r', '\u2028', '\u2029'].flatMap(c => [`secret=${c}x${c}`, `-a-secret=${c}x${c}`, `3-secret=${c}x${c}`])];
for (const text of edges) for (const phrase of ['', 'x', 'a', 'A', '_', 'é', '😀', text]) check(text, phrase, pick(urls), [{ title: phrase, url: urls[0] }]);
for (let i = 0; i < count; i++) {
  let text = word(), phrase = random(2) ? word() : text.slice(random(text.length + 1));
  const url = random(2) ? pick(urls) : 'https://example.test/' + word();
  switch (i % 12) {
    case 0: text = `${text} [${url}](${url})`; break;
    case 1: text = `${text} \`${url}\``; break;
    case 2: text = `~~~${text}\n${url}\n~~~`; break;
    case 3: text = `${text} <a href="${url}">${phrase}</a>`; break;
    case 4: text = `secret="${text}" a-secret='${phrase}' ${url}`; break;
    case 5: text = `${phrase}${phrase}${text}`; break;
    case 6: text = Array.from({ length: 5 }, () => pick(urls)).join(' '); break;
    case 7: text = `a${phrase}0 _${phrase}_ ${phrase.toUpperCase()} ${text}`; break;
    case 8: text = `secret="${text}\\"${phrase}`; break;
  }
  const sources = i % 3 === 0 ? `Source: ${url}` : [{ title: phrase, url }, { title: 'Reference', url: pick(urls) }];
  check(text, phrase, url, sources);
  if ((i + 1) % 10000 === 0) console.log(JSON.stringify({ randomCases: i + 1, replies }));
}
console.log(JSON.stringify({ baseline, cases, replies, secondPassReplies: replies, helperComparisons: cases * 4, failures: 0 }));
