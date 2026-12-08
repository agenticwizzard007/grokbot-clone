import fs from 'node:fs';

// Exercise private helpers without adding exports to the downloaded standalone bridge.
export function citationHelpers(file = new URL('../../companion/cli-bridge.mjs', import.meta.url), source = fs.readFileSync(file, 'utf8')) {
  const start = source.indexOf('// BEGIN activity redactor');
  const end = source.indexOf('/** Codex exec emits whole items');
  return new Function(source.slice(start, end).replace(/^export /gm, '').replace(/^\{ isSecretKey \};$/m, '') +
    '\nreturn { citationKey, citationComponent, citationMention, citationProse, nativeSearchObserver, redactText, redactValue, webUrlTokens };')();
}

export function unmatchedTicks(size) {
  const parts = ['prefix '];
  let length = 7;
  for (let n = 1; length + n + 3 <= size; n++) {
    parts.push('`'.repeat(n), ' a ');
    length += n + 3;
  }
  return parts.join('') + 'a'.repeat(size - length);
}
