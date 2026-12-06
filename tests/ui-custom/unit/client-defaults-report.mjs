import { isDeepStrictEqual } from 'node:util';

// Keep every changed property, including added/removed nodes and tokens. The
// assertion's operands are the effective expectation (including reviewed edits).
export function defaultPropertyDiffs(before, after, property = '$') {
  if (isDeepStrictEqual(before, after)) return [];
  if (before !== null && after !== null && typeof before === 'object' && typeof after === 'object'
    && Array.isArray(before) === Array.isArray(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(key =>
      defaultPropertyDiffs(before[key], after[key], Array.isArray(before) ? `${property}[${key}]` : `${property}.${key}`));
  }
  return [{ property, before: before === undefined ? { missing: true } : before,
    after: after === undefined ? { missing: true } : after }];
}
