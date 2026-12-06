import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultPropertyDiffs } from './client-defaults-report.mjs';

test('reports every changed property across nodes and tokens without changing snapshots', () => {
  const before = { tokens: { color: 'white' }, nodes: [
    { class: 'shell-header', rect: [0, 0, 390, 59] },
    { class: 'layout-page', padding: '16px' },
  ] };
  const after = { tokens: { color: 'black' }, nodes: [
    { class: 'shell-header', rect: [0, 0, 390, 56] },
    { class: 'layout-page', padding: '24px' },
  ] };
  const original = structuredClone({ before, after });
  assert.deepEqual(defaultPropertyDiffs(before, after), [
    { property: '$.tokens.color', before: 'white', after: 'black' },
    { property: '$.nodes[0].rect[3]', before: 59, after: 56 },
    { property: '$.nodes[1].padding', before: '16px', after: '24px' },
  ]);
  assert.deepEqual({ before, after }, original);
});

test('added and removed properties survive JSON serialization, including null values', () => {
  const diffs = defaultPropertyDiffs({ tokens: { old: null }, nodes: [] },
    { tokens: { added: 'blue' }, nodes: [{ class: 'layout-page' }] });
  assert.deepEqual(JSON.parse(JSON.stringify(diffs)), [
    { property: '$.tokens.old', before: null, after: { missing: true } },
    { property: '$.tokens.added', before: { missing: true }, after: 'blue' },
    { property: '$.nodes[0]', before: { missing: true }, after: { class: 'layout-page' } },
  ]);
});

test('matching snapshots and errors without assertion operands have no property diffs', () => {
  assert.deepEqual(defaultPropertyDiffs({ nodes: [] }, { nodes: [] }), []);
  assert.deepEqual(defaultPropertyDiffs(undefined, undefined), []);
  assert.deepEqual(defaultPropertyDiffs([1], null), [{ property: '$', before: [1], after: null }]);
});
