import assert from 'node:assert/strict';
import { test } from 'node:test';
import { externalHref, linkedText } from '../web/src/lib/externalLinks.ts';

const url = 'https://en.wikipedia.org/wiki/Mercury_(planet)';
for (const [name, text, expected = url] of [
  ['JSON URL field', `{"url":"${url}"}`],
  ['closing parenthesis', `(${url})`],
  ['closing quote and comma', `"${url}",`],
  ['closing quote and object', `"${url}"}`],
  ['single quoted URL', `'${url}'`],
  ['interior comma', `${url},next`, `${url},next`],
  ['object delimiter', `${url}}`],
  ['array delimiter', `${url}]`],
  ['backslash escape', `${url}\\n`],
  ['escaped closing quote', `${url}\\",`],
  ['sentence punctuation', `See ${url}.`],
]) test(`RESULT links retain balanced parentheses for ${name}`, () => {
  const parts = linkedText(text);
  assert.deepEqual(parts.filter(part => part.href), [{ text: expected, href: expected }]);
  assert.equal(parts.map(part => part.text).join(''), text, 'the full RESULT and copy text stay intact');
});
test('RESULT links keep unmatched closing punctuation outside a plain URL', () => {
  const text = '(https://example.com/a).';
  assert.deepEqual(linkedText(text).filter(part => part.href), [{ text: 'https://example.com/a', href: 'https://example.com/a' }]);
  assert.equal(linkedText(text).map(part => part.text).join(''), text);
});
test('RESULT links retain separate destinations in a JSON array', () => {
  const text = JSON.stringify([{ url }, { url: 'https://example.com/other' }]);
  assert.deepEqual(linkedText(text).filter(part => part.href).map(part => part.href), [url, 'https://example.com/other']);
  assert.equal(linkedText(text).map(part => part.text).join(''), text);
});
test('RESULT links still reject dangerous schemes and credentials', () => {
  for (const value of ['javascript:alert(1)', 'data:text/html,hello', 'vbscript:alert', 'file:///tmp/file', 'https://user:secret@example.com']) assert.equal(externalHref(value), undefined);
});
