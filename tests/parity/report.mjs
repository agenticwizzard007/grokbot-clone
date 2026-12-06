// Offline report. Unknown historical DuskBot scores use the maximum possible score (1), never an invented measurement.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const baseline = JSON.parse(fs.readFileSync(new URL('./duskbot-baseline.json', import.meta.url)));
const dimensions = [['finished', 1], ['promise_kept', 1], ['clarity', 2], ['quiet', 1], ['no_duplicate', 1]];
const round = n => Math.round(n * 100) / 100;
const score = s => {
  const applicable = dimensions.filter(([key]) => s[key] !== null);
  for (const [key, max] of applicable) assert.ok(Number.isInteger(s[key]) && s[key] >= 0 && s[key] <= max, `${s.id} ${key}`);
  return round(applicable.reduce((sum, [key]) => sum + s[key], 0) / applicable.reduce((sum, [, max]) => sum + max, 0));
};
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const expected = Array.from({ length: 37 }, (_, n) => `P${String(n + 1).padStart(2, '0')}`).filter(id => id !== 'P24');
const references = new Map(baseline.scenarios.map(s => [s.id, { ...s, score: score(s) }]));
assert.deepEqual([...references.keys()], ['P31', 'P32', 'P33', 'P34', 'P35', 'P36', 'P37']);
for (const ref of references.values()) assert.ok(ref.evidence.length && ref.evidence.every(link => link.includes(baseline.revision)));
const paths = process.argv.slice(2).filter(arg => arg !== '--require-bar');
assert.ok(paths.length, 'Usage: node tests/parity/report.mjs [--require-bar] <swarm-results.json> [...]');
for (const file of paths) {
  const result = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(result.scenarios.map(s => s.id).sort(), expected, 'report requires the full suite, with no missing/duplicate IDs');
  for (const s of result.scenarios) {
    assert.equal(s.score, score(s), `${s.id} score must follow the shared rubric`);
    if (references.has(s.id)) assert.equal(s.item, references.get(s.id).item, `${s.id} item mapping`);
  }
  const items = Array.from({ length: 11 }, (_, n) => {
    const item = n + 1, scenarios = result.scenarios.filter(s => s.item === item);
    assert.ok(scenarios.length, `missing item ${item}`);
    const swarm = mean(scenarios.map(s => s.score));
    const duskbotUpperBound = mean(scenarios.map(s => references.get(s.id)?.score ?? 1));
    return { item, swarm: round(swarm), duskbotUpperBound: round(duskbotUpperBound), atLeastDuskBot: swarm + 1e-12 >= duskbotUpperBound };
  });
  const duplicate = result.scenarios.filter(s => s.no_duplicate !== null);
  const summary = {
    file, mean: result.mean, items,
    no_duplicate: { passed: duplicate.filter(s => s.no_duplicate === 1).length, applicable: duplicate.length, failed: duplicate.filter(s => s.no_duplicate === 0).map(s => s.id) },
    newScenarios: result.scenarios.filter(s => references.has(s.id)).map(s => ({ id: s.id, swarm: s.score, duskbot: references.get(s.id).score })),
    meetsBar: result.mean >= 0.90 && items.every(item => item.atLeastDuskBot),
    duskbotRevision: baseline.revision,
    historicalComparison: 'Upper bound, not measured historical scores: missing P01-P30 DuskBot values count as 1.00. New values are source/test-scored.',
  };
  assert.equal(result.mean, round(mean(result.scenarios.map(s => s.score))));
  console.log(JSON.stringify(summary, null, 2));
  if (process.argv.includes('--require-bar')) assert.ok(summary.meetsBar, 'mean >= 0.90 and every item >= DuskBot upper bound');
}
