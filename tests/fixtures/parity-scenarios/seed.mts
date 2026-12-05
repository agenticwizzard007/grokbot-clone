// Seeds one parity scenario into the throwaway database at DB_PATH and writes
// { userId, session, scenario, fragment, expect } to PHONE_QA_FIXTURE_FILE.
//   DB_PATH=... PHONE_QA_FIXTURE_FILE=... node --import tsx tests/fixtures/parity-scenarios/seed.mts <name>
// With --list <web|ios|mac> it prints the scenario names that platform's shared check runs, one per line.
import fs from 'node:fs';
import { checkResult, loadScenario, scenariosFor, type Platform } from './registry.mts';
import { seedHelpers } from './helpers.mts';

if (process.argv[2] === '--list') {
  console.log((await scenariosFor(process.argv[3] as Platform)).join('\n'));
  process.exit(0);
}
const name = process.argv[2] ?? '';
const out = process.env.PHONE_QA_FIXTURE_FILE;
if (!out) throw new Error('Set PHONE_QA_FIXTURE_FILE');
const scenario = await loadScenario(name);
const helpers = await seedHelpers();
const result = checkResult(name, await scenario.seed(helpers));
const signedIn = helpers.users();
if (signedIn.length !== 1) throw new Error(`Scenario ${name}: seed must sign in exactly one user with helpers.createUser (found ${signedIn.length})`);
fs.writeFileSync(out, JSON.stringify({ ...signedIn[0], scenario: name, ...result }));
helpers.db.close();
