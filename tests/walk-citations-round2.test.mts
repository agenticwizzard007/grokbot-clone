import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeSearchObserver } from '../companion/cli-bridge.mjs';

function cite(provider: string, text: string, results: { title: string; url: string }[] = [], annotations: { title: string; url: string }[] = []) {
  const observe = nativeSearchObserver(provider, () => {});
  if (provider === 'codex') observe({ type: 'item.completed', item: { id: 'cite', type: 'web_search', results } });
  else {
    observe({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'cite', name: 'WebSearch', input: { query: 'fixture' } }] } });
    observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cite', content: results }] } });
  }
  if (provider === 'codex') observe({ type: 'item.completed', item: { type: 'agent_message', annotations } });
  else observe({ type: 'assistant', message: { content: [{ type: 'text', citations: annotations }] } });
  return JSON.parse(observe.citeReply(JSON.stringify({ text, tool_calls: [] }))).text as string;
}
const source = (url: string, title = 'Example') => ({ title, url });
for (const provider of ['codex', 'claude']) {
  for (const [name, text, url] of [
    ['URL as its own label', 'See [https://example.com/page](https://example.com/page).', 'https://example.com/page'],
    ['balanced parentheses', '[Wikipedia](https://en.wikipedia.org/wiki/Mercury_(planet))', 'https://en.wikipedia.org/wiki/Mercury_(planet)'],
    ['autolink', 'See <https://example.com/page>.', 'https://example.com/page'],
    ['trailing slash and host case', '[Example](https://EXAMPLE.com)', 'https://example.com/'],
    ['fragments', '[Example](https://example.com/page#section)', 'https://example.com/page#other'],
    ['encoded parentheses', '[Wikipedia](https://en.wikipedia.org/wiki/Mercury_(planet))', 'https://en.wikipedia.org/wiki/Mercury_%28planet%29'],
  ]) test(`${provider}: preserves ${name} and does not append the linked source`, () => {
    assert.equal(cite(provider, text, [source(url)]), text);
  });
  test(`${provider}: linkifies bare URLs with punctuation outside the link`, () => {
    const input = 'See https://example.com/a. Also https://example.com/b, and (https://example.com/c). Read https://en.wikipedia.org/wiki/Mercury_(planet).';
    const output = cite(provider, input);
    assert.equal(output, 'See <https://example.com/a>. Also <https://example.com/b>, and (<https://example.com/c>). Read <https://en.wikipedia.org/wiki/Mercury_(planet)>.');
    assert.equal(cite(provider, output), output, 'processing a reply twice is stable');
  });
  test(`${provider}: leaves a reply with no URLs or sources unchanged`, () => {
    assert.equal(cite(provider, 'Nothing was found.'), 'Nothing was found.');
    assert.equal(cite(provider, '`https://example.com/code`'), '`https://example.com/code`', 'code is not plain text');
  });
  test(`${provider}: normalises already linked sources and skips a redundant source list`, () => {
    const reply = '[Example](https://example.com) reports growth.';
    assert.equal(cite(provider, reply, [source('https://example.com/'), source('https://other.test', 'Other')]), reply);
  });
  test(`${provider}: prefers mentioned titles and domains and caps citations at eight`, () => {
    const results = Array.from({ length: 24 }, (_, i) => source(`https://publisher${i}.test/story`, `Report ${i}`));
    const selected = results.slice(14);
    const output = cite(provider, selected.map(s => s.title).join('; ') + ' report growth.', results);
    assert.equal((output.match(/^- \[/gm) ?? []).length, 8);
    for (const s of selected.slice(0, 8)) assert.ok(output.includes(`](${s.url})`));
    assert.ok(!output.includes('](https://publisher0.test/story)'));
    const domain = cite(provider, 'publisher23.test reports growth.', results);
    assert.equal((domain.match(/^- \[/gm) ?? []).length, 1);
    assert.ok(domain.includes('](https://publisher23.test/story)'));
  });
  test(`${provider}: lists at most five titled sources when usage cannot be inferred`, () => {
    const results = Array.from({ length: 24 }, (_, i) => source(`https://publisher${i}.test/story`, `Report ${i}`));
    const output = cite(provider, 'Here is the summary.', results);
    assert.equal((output.match(/^- \[/gm) ?? []).length, 5);
    for (const s of results.slice(0, 5)) assert.ok(output.includes(`[${s.title}](${s.url})`));
  });
  test(`${provider}: explicit citation annotations remain alongside mentioned search results`, () => {
    const output = cite(provider, 'Example reports growth.', [source('https://example.com/story')], [source('https://annotation.test/story', 'Annotation')]);
    assert.ok(output.includes('[Example](https://example.com/story)'));
    assert.ok(output.includes('[Annotation](https://annotation.test/story)'));
    assert.equal((output.match(/^- \[/gm) ?? []).length, 2);
    const full = cite(provider, 'Example reports growth.', Array.from({ length: 24 }, (_, i) => source(`https://example.com/story${i}`)), [source('https://annotation.test/story', 'Annotation')]);
    assert.ok(full.includes('[Annotation](https://annotation.test/story)'));
    assert.equal((full.match(/^- \[/gm) ?? []).length, 8);
  });
  test(`${provider}: secret URLs remain redacted without breaking link delimiters`, () => {
    const output = cite(provider, 'See [Reference](https://example.com/page?token=synthetic-secret).');
    assert.doesNotMatch(output, /synthetic-secret/);
    assert.match(output, /^See \[Reference\]\(https:\/\/example.com\/page\?token=.*\)\.$/);
    assert.equal(cite(provider, output), output);
    const selfLabel = cite(provider, '[https://example.com/page?token=synthetic-secret](https://example.com/page?token=synthetic-secret)');
    assert.doesNotMatch(selfLabel, /synthetic-secret/);
    assert.match(selfLabel, /^\[https:\/\/example.com\/page\?token=.*\]\(https:\/\/example.com\/page\?token=.*\)$/);
    assert.equal(cite(provider, selfLabel), selfLabel);
  });
}
