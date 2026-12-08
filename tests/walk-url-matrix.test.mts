import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';
import { nativeSearchObserver } from '../companion/cli-bridge.mjs';
import { linkedText } from '../web/src/lib/externalLinks.ts';
import { searchUrlCases } from './fixtures/search-url-cases.mjs';

test('the standalone companion carries the generated web URL tokenizer without changes', () => {
  const source = fs.readFileSync(new URL('../web/src/lib/webUrlTokens.ts', import.meta.url), 'utf8');
  const generated = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const bridge = fs.readFileSync(new URL('../companion/cli-bridge.mjs', import.meta.url), 'utf8');
  assert.ok(bridge.includes('// BEGIN web URL tokens\n' + generated + '// END web URL tokens'), 'regenerate the standalone copy when the shared tokenizer changes');
});

function cite(provider: string, results: unknown) {
  const observe = nativeSearchObserver(provider, () => {});
  if (provider === 'codex') observe({ type: 'item.completed', item: { id: 'search', type: 'web_search', results } });
  else {
    observe({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebSearch', id: 'search', input: { query: 'fixture' } }] } });
    observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'search', content: results }] } });
  }
  return (text: string) => JSON.parse(observe.citeReply(JSON.stringify({ text, tool_calls: [] }))).text as string;
}
const href = (url: string) => {
  const parsed = new URL(url);
  return parsed.origin + (parsed.pathname + parsed.search + parsed.hash).replace(/[()[\]\\]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
};
for (const row of searchUrlCases) {
  test(`RESULT: ${row.name}`, () => {
    const parts = linkedText(row.text);
    assert.deepEqual(parts.filter(part => part.href).map(part => part.href), row.urls.map((url: string) => new URL(url).href));
    assert.equal(parts.map(part => part.text).join(''), row.text);
    assert.deepEqual(linkedText(parts.map(part => part.text).join('')), parts);
  });
  for (const provider of ['codex', 'claude']) {
    test(`${provider}: full URL duplicate detection for ${row.name}`, () => {
      const reply = cite(provider, (row.sources ?? row.urls).map((url: string) => ({ title: 'Reference', url })));
      assert.equal(reply(row.text), row.text, 'a complete supplied URL must not receive a duplicate Sources entry');
      assert.equal(reply(reply(row.text)), row.text);
    });
    test(`${provider}: string results retain the full URL for ${row.name}`, () => {
      const reply = cite(provider, row.text);
      const urls = [...new Set(row.urls.map((url: string) => new URL(url).href))] as string[];
      const expected = 'Summary.\n\nSources:\n' + urls.map(url => `- [${new URL(url).hostname.replace(/[\[\]]/g, '\\$&')}](${href(url)})`).join('\n');
      assert.equal(reply('Summary.'), expected, 'also checks that long URLs were actually collected');
      assert.equal(reply(expected), expected);
    });
  }
}
for (const provider of ['codex', 'claude']) {
  for (const [name, text] of [
    ['inline code', '`https://example.test/reference`'],
    ['multiple backtick code', '``use `https://example.test/reference` here``'],
    ['backtick fence', '```text\nhttps://example.test/reference\n```'],
    ['tilde fence', '~~~text\nhttps://example.test/reference\n~~~'],
    ['long fence', '````text\n```\nhttps://example.test/reference\n```\n````'],
  ]) test(`${provider}: ${name} gets a clickable source outside code`, () => {
    const reply = cite(provider, [{ title: 'Reference', url: 'https://example.test/reference' }]);
    const expected = `${text}\n\nSources:\n- [Reference](https://example.test/reference)`;
    assert.equal(reply(text), expected);
    assert.equal(reply(expected), expected);
  });
  test(`${provider}: a source used only in code is appended even when another source is linked`, () => {
    const reply = cite(provider, [{ title: 'Code', url: 'https://example.test/code' }, { title: 'Linked', url: 'https://example.test/linked' }]);
    const text = '`https://example.test/code` and [Linked](https://example.test/linked)';
    const expected = `${text}\n\nSources:\n- [Code](https://example.test/code)`;
    assert.equal(reply(text), expected); assert.equal(reply(expected), expected);
  });
  test(`${provider}: the same source in code and a real link is not appended`, () => {
    const reply = cite(provider, [{ title: 'Reference', url: 'https://example.test/reference' }]);
    const text = '`https://example.test/reference` and [Reference](https://example.test/reference)';
    assert.equal(reply(text), text);
  });
  test(`${provider}: an unfinished fence is closed before appending clickable sources`, () => {
    const reply = cite(provider, [{ title: 'Reference', url: 'https://example.test/reference' }]);
    const text = '```text\nhttps://example.test/reference';
    const expected = `${text}\n\`\`\`\n\nSources:\n- [Reference](https://example.test/reference)`;
    assert.equal(reply(text), expected); assert.equal(reply(expected), expected);
  });
  for (const text of ['https://example.test/a,b', "https://example.test/a'b", 'https://example.test/a*b', 'https://example.test/a_b', 'https://example.test/a?q=other', 'https://example.test/a?utm_source=chat']) {
    test(`${provider}: never deduplicates a truncated prefix of ${text}`, () => {
      const reply = cite(provider, [{ title: 'Reference', url: 'https://example.test/a' }]);
      assert.equal(reply(text), `${text}\n\nSources:\n- [Reference](https://example.test/a)`);
    });
  }
}
