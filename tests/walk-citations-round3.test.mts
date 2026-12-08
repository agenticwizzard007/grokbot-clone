import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeSearchObserver } from '../companion/cli-bridge.mjs';

function observer(provider: string, results: unknown) {
  const observe = nativeSearchObserver(provider, () => {});
  if (provider === 'codex') observe({ type: 'item.completed', item: { id: 'search', type: 'web_search', results } });
  else {
    observe({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'search', name: 'WebSearch', input: { query: 'fixture' } }] } });
    observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'search', content: results }] } });
  }
  return (text: string) => JSON.parse(observe.citeReply(JSON.stringify({ text, tool_calls: [] }))).text as string;
}
const url = 'https://example.com/a';
const mercury = 'https://en.wikipedia.org/wiki/Mercury_(planet)';
for (const provider of ['codex', 'claude']) {
  for (const [name, text, source] of [
    ['bold', `**${url}**`, url],
    ['single quotes', `'${url}'`, url],
    ['strikethrough', `~~${url}~~`, url],
    ['trailing asterisk', `${url}*`, url],
    ['trailing underscore', `${url}_`, url],
    ['surrounding parentheses', `(${url})`, url],
    ['double quotes', `"${url}"`, url],
    ['raw HTML href', `<a href="${url}">Example</a>`, url],
    ['code span', `\`${url}\``, url],
    ['fenced code', `\`\`\`text\n${url}\n\`\`\``, url],
    ['URL as label', `[${url}](${url})`, url],
    ['balanced parentheses link', `[Wikipedia](${mercury})`, mercury],
    ['balanced parentheses bare URL', mercury, mercury],
    ['trailing slash host case and fragment', 'https://EXAMPLE.com/a/#section', url],
    ['autolink', `<${url}>`, url],
    ['period', `${url}.`, url],
    ['comma', `${url},`, url],
    ['encoded parentheses', `[Wikipedia](${mercury.replace('(planet)', '%28planet%29')})`, mercury],
  ]) test(`${provider}: preserves ${name} and recognises the source anywhere in the reply`, () => {
    const cite = observer(provider, [{ title: 'Example', url: source }]);
    const expected = text + (name === 'code span' || name === 'fenced code' ? `\n\nSources:\n- [Example](${source})` : '');
    assert.equal(cite(text), expected, 'code-only sources need a clickable entry; other reply text is unchanged');
    assert.equal(cite(cite(text)), expected, 'citation processing is idempotent');
    assert.equal(observer(provider, [])(text), text, 'no search results must not rewrite the reply either');
  });
  test(`${provider}: a different path is not treated as the supplied source`, () => {
    const cite = observer(provider, [{ title: 'Example', url }]);
    const text = `${url}-different`;
    assert.equal(cite(text), `${text}\n\nSources:\n- [Example](${url})`);
    assert.equal(cite(cite(text)), cite(text));
  });
  test(`${provider}: required secret redaction preserves surrounding reply formatting`, () => {
    const secret = `${url}?token=synthetic-secret`, safe = `${url}?token=%5Bredacted%5D`;
    const cite = observer(provider, [{ title: 'Example', url: secret }]);
    for (const [before, after] of [['**', '**'], ["'", "'"], ['~~', '~~'], ['', '*'], ['', '_'], ['(', ')'], ['"', '"'], ['<a href="', '">Example</a>'], ['`', '`'], ['```text\n', '\n```'], ['[Example](', ')']]) {
      const result = cite(before + secret + after);
      const codeOnly = before === '`' || before.startsWith('```');
      assert.equal(result, before + safe + after + (codeOnly ? `\n\nSources:\n- [Example](${safe})` : ''));
      assert.equal(cite(result), result);
    }
  });
}
test('Claude string results use the hostname when no page title was supplied', () => {
  const cite = observer('claude', `Reference: ${mercury}`);
  const text = cite('The summary is ready.');
  assert.equal(text, 'The summary is ready.\n\nSources:\n- [en.wikipedia.org](https://en.wikipedia.org/wiki/Mercury_%28planet%29)');
  assert.equal(cite(text), text);
});
