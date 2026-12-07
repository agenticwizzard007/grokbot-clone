// Parity scenario registry (PAR-60). Every <name>.mts file in this directory that is not one of
// the harness files below is a scenario and registers itself by being there: the loader reads the
// directory, so a feature slice adds one file and edits nothing shared. See README.md.
//
// A scenario module has a default export { name, seed }:
//   name       the file name without .mts (lower case letters, digits and dashes)
//   platforms  optional, where the shared platform checks run it: any of 'web', 'ios', 'mac'
//              (default all three)
//   web        optional web-specific visible/absent texts and a readySelector to wait for
//              before checking them (the native checks still use the seed's expect list)
//   seed       async (helpers) => ({ fragment?, expect }) where helpers write a throwaway local
//              database (see helpers.mts), fragment is the hash route to open (for example
//              "bot/smoke-bot") and expect lists texts that must be visible once it renders.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SeedHelpers } from './helpers.mts';

export type ScenarioResult = { fragment?: string; expect: string[] };
export const PLATFORMS = ['web', 'ios', 'mac'] as const;
export type Platform = typeof PLATFORMS[number];
export type WebExpectations = {
  expect: string[]; absent?: string[]; readySelector?: string;
  /** Optional local fixture connection; returns cleanup, called before the demo server stops. */
  setup?: (base: string) => Promise<() => void>;
};
export type Scenario = { name: string; platforms?: Platform[]; web?: WebExpectations; setup?: (base: string) => Promise<() => void>; seed: (helpers: SeedHelpers) => Promise<ScenarioResult> };

export const scenarioDir = import.meta.dirname;
/** Harness files that live next to the scenarios but are not scenarios. */
export const HARNESS_FILES = new Set(['registry.mts', 'helpers.mts', 'seed.mts']);
export const SCENARIO_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Scenario names, from the file names alone (no module is imported). */
export function scenarioNames(dir = scenarioDir): string[] {
  return fs.readdirSync(dir).filter(f => f.endsWith('.mts') && !HARNESS_FILES.has(f) && !f.startsWith('_'))
    .map(f => f.slice(0, -'.mts'.length)).sort();
}

function check(value: unknown, file: string): Scenario {
  const scenario = value as Scenario;
  const expected = path.basename(file, '.mts');
  if (!scenario || typeof scenario !== 'object') throw new Error(`${file}: the default export must be { name, seed }`);
  if (scenario.name !== expected) throw new Error(`${file}: name must be "${expected}" (the file name), got ${JSON.stringify(scenario.name)}`);
  if (!SCENARIO_NAME.test(scenario.name)) throw new Error(`${file}: name must use lower case letters, digits and dashes`);
  if (typeof scenario.seed !== 'function') throw new Error(`${file}: seed must be a function`);
  if (scenario.platforms !== undefined && (!Array.isArray(scenario.platforms) || scenario.platforms.some(p => !PLATFORMS.includes(p)))) {
    throw new Error(`${file}: platforms must list some of ${PLATFORMS.join(', ')}`);
  }
  if (scenario.web !== undefined) {
    checkResult(`${expected} web`, scenario.web);
    if (scenario.web.absent !== undefined && (!Array.isArray(scenario.web.absent) || scenario.web.absent.some(t => typeof t !== 'string' || !t.trim()))) {
      throw new Error(`${file}: web.absent must list non-empty texts`);
    }
    if (scenario.web.readySelector !== undefined && (typeof scenario.web.readySelector !== 'string' || !scenario.web.readySelector.trim())) {
      throw new Error(`${file}: web.readySelector must be a non-empty selector`);
    }
    if (scenario.web.setup !== undefined && typeof scenario.web.setup !== 'function') throw new Error(`${file}: web.setup must be a function`);
  }
  return scenario;
}

export async function loadScenario(name: string, dir = scenarioDir): Promise<Scenario> {
  if (!SCENARIO_NAME.test(name) || !scenarioNames(dir).includes(name)) {
    throw new Error(`Unknown parity scenario "${name}". Known: ${scenarioNames(dir).join(', ') || '(none)'}`);
  }
  const file = path.join(dir, `${name}.mts`);
  return check((await import(pathToFileURL(file).href)).default, file);
}

export async function loadScenarios(dir = scenarioDir): Promise<Scenario[]> {
  return Promise.all(scenarioNames(dir).map(name => loadScenario(name, dir)));
}

/** Names of the scenarios the shared check for one platform runs. */
export async function scenariosFor(platform: Platform, dir = scenarioDir): Promise<string[]> {
  if (!PLATFORMS.includes(platform)) throw new Error(`Unknown platform ${platform}; use ${PLATFORMS.join(', ')}`);
  return (await loadScenarios(dir)).filter(s => (s.platforms ?? PLATFORMS).includes(platform)).map(s => s.name);
}

/** What the platform checks need from a seed result, validated. */
export function checkResult(name: string, result: ScenarioResult): Required<ScenarioResult> {
  if (!result || !Array.isArray(result.expect) || result.expect.length === 0 || result.expect.some(t => typeof t !== 'string' || !t.trim())) {
    throw new Error(`Scenario ${name}: seed must return expect, a non-empty list of visible texts`);
  }
  const fragment = (result.fragment ?? '').replace(/^#/, '');
  if (/[\s#]/.test(fragment)) throw new Error(`Scenario ${name}: fragment ${JSON.stringify(fragment)} must not contain spaces or #`);
  return { fragment, expect: result.expect.map(t => t.trim()) };
}
