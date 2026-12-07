// Run the existing npm suite in a clean flag environment; no imports that initialize the product/database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const [mode, output] = process.argv.slice(2);
assert.ok(['all-flags', 'defaults', 'all-off', 'log'].includes(mode), 'Usage: node tests/parity/run-with-flags.mjs <defaults|all-flags|all-off|log> [results.json]');
const inventory = JSON.parse(fs.readFileSync(new URL('../../server/src/lib/flag-metadata.json', import.meta.url), 'utf8'));
const flags = [...inventory.productFlags, ...inventory.stopGateKinds, inventory.boot].map(row => row.feature);
assert.equal(new Set(flags).size, flags.length, 'flag inventory must be unique');
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('SWARM_FLAG_')) delete env[key];
if (mode !== 'defaults') for (const flag of flags) env[`SWARM_FLAG_${flag.toUpperCase()}`] = mode === 'all-flags' ? 'on' : mode === 'all-off' ? 'off' : 'log';
if (output) env.PARITY_RESULTS = output;
console.log(JSON.stringify({ mode, flags: mode !== 'defaults' ? flags : 'coded defaults', output: env.PARITY_RESULTS ?? 'tests/parity/results/swarm.json' }));
const result = spawnSync('npm', ['run', 'test:parity'], { env, stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
