#!/usr/bin/env node
// Mac verification of the parity capabilities (S27, PAR-50, PAR-62). One Mac launch smoke case per
// capability row; each case is one or more parity scenarios (tests/fixtures/parity-scenarios) that
// `unsigned-build.sh parity-smoke` runs through the Debug-only hook in apple/Swarm/MacParityLaunch.swift.
//
//   parity-summary.mjs cases
//       prints the scenario names every case needs, one per line (parity-smoke fails before the
//       build when one of them does not run on mac)
//   parity-summary.mjs summarize <out-dir> [--sha <sha>] [--partial] [--markdown <file>]
//       reads <out-dir>/<scenario>/parity-result.json and parity-<scenario>.png, writes
//       <out-dir>/parity-summary.json, appends a table to --markdown (the CI step summary) and exits
//       1 when a case failed, has no screenshot, or did not run (--partial: only what ran counts)
//
// No network, no keys: it only reads the files the smoke wrote.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** The capability rows the Mac smoke must cover, with the scenarios that check each one. */
export const MAC_CASES = [
  { id: 'limit', slice: 'S4', row: 'Plan limit named with its reset, then continue', scenarios: ['limit'] },
  { id: 'steer', slice: 'S18', row: 'Steer or queue from the composer', scenarios: ['steer'] },
  { id: 'waits', slice: 'S12', row: 'Bot follow-ups that wait for a time or a change', scenarios: ['waits'] },
  { id: 'strip', slice: 'S7', row: 'Run outcome strip and truthful run rows', scenarios: ['strip'] },
  { id: 'jobs', slice: 'S15', row: 'Background job notes and wake on exit', scenarios: ['jobs'] },
  { id: 'connect', slice: 'S25', row: 'Native connect prompt when no plan is connected', scenarios: ['connect', 'connect-plan'] },
  { id: 'notify', slice: 'S24', row: 'Local notification when a run needs you', scenarios: ['notify'] },
  { id: 'plan', slice: 'S16, S22', row: 'Plan per Bot and more than one plan sign-in', scenarios: ['plan', 'plan-accounts'] },
];

export const requiredScenarios = () => [...new Set(MAC_CASES.flatMap(c => c.scenarios))];

const SCENARIO = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** One scenario's outcome from the files the hook wrote, or why it does not count as a pass. */
export function readScenario(out, name) {
  const dir = path.join(out, name);
  if (!fs.existsSync(dir)) return { scenario: name, ran: false, ok: false, reason: 'did not run' };
  let result;
  try { result = JSON.parse(fs.readFileSync(path.join(dir, 'parity-result.json'), 'utf8')); } catch {
    return { scenario: name, ran: true, ok: false, reason: 'no parity-result.json' };
  }
  const shot = path.join(dir, `parity-${name}.png`);
  const screenshot = fs.existsSync(shot) && fs.statSync(shot).size > 0 ? `${name}/parity-${name}.png` : null;
  const missing = Array.isArray(result.missing) ? result.missing : [];
  const base = { scenario: name, ran: true, loaded: result.loaded === true, missing, screenshot, seconds: result.seconds ?? null };
  if (result.scenario !== name) return { ...base, ok: false, reason: `result is for ${JSON.stringify(result.scenario)}` };
  if (result.ok !== true) return { ...base, ok: false, reason: result.error ? String(result.error) : missing.length ? `not on the page: ${missing.map(t => JSON.stringify(t)).join(', ')}` : 'page did not load' };
  if (!screenshot) return { ...base, ok: false, reason: 'no screenshot' };
  return { ...base, ok: true, reason: null };
}

/** The summary for an output folder: every case, and any other scenario that ran. */
export function summarize(out, { sha = null, partial = false } = {}) {
  const ran = fs.existsSync(out) ? fs.readdirSync(out).filter(n => SCENARIO.test(n) && fs.statSync(path.join(out, n)).isDirectory()).sort() : [];
  const scenarios = Object.fromEntries([...new Set([...requiredScenarios(), ...ran])].map(n => [n, readScenario(out, n)]));
  const cases = MAC_CASES.map(c => {
    const parts = c.scenarios.map(n => scenarios[n]);
    const counted = partial ? parts.filter(p => p.ran) : parts;
    const status = counted.length === 0 ? 'not run' : counted.every(p => p.ok) ? (counted.length === parts.length ? 'passed' : 'partly run') : 'failed';
    return { id: c.id, slice: c.slice, row: c.row, scenarios: c.scenarios, status };
  });
  const failed = Object.values(scenarios).filter(s => s.ran && !s.ok).map(s => s.scenario);
  const notRun = partial ? [] : requiredScenarios().filter(n => !scenarios[n].ran);
  return { sha, partial, ok: failed.length === 0 && notRun.length === 0, cases, scenarios: Object.values(scenarios), failed, notRun };
}

const cell = (text) => String(text ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function markdown(summary) {
  const lines = [`### Mac parity smoke${summary.sha ? ` at ${summary.sha}` : ''}: ${summary.ok ? 'passed' : 'failed'}`, '',
    '| Case | Capability | Scenario | Result | Screenshot |', '|---|---|---|---|---|'];
  const byName = Object.fromEntries(summary.scenarios.map(s => [s.scenario, s]));
  for (const c of summary.cases) {
    for (const name of c.scenarios) {
      const s = byName[name];
      lines.push(`| ${c.id} (${c.slice}) | ${cell(c.row)} | ${name} | ${s.ok ? 'pass' : cell(`fail: ${s.reason}`)} | ${s.screenshot ?? 'none'} |`);
    }
  }
  const covered = new Set(MAC_CASES.flatMap(c => c.scenarios));
  for (const s of summary.scenarios.filter(s => !covered.has(s.scenario))) {
    lines.push(`| (other) | | ${s.scenario} | ${s.ok ? 'pass' : cell(`fail: ${s.reason}`)} | ${s.screenshot ?? 'none'} |`);
  }
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'cases') { console.log(requiredScenarios().join('\n')); return 0; }
  if (command !== 'summarize' || !rest[0] || rest[0].startsWith('--')) {
    console.error('Usage: parity-summary.mjs cases | summarize <out-dir> [--sha <sha>] [--partial] [--markdown <file>]');
    return 2;
  }
  const out = path.resolve(rest[0]);
  const option = (name) => { const i = rest.indexOf(name); return i > 0 && i + 1 < rest.length ? rest[i + 1] : null; };
  const sha = option('--sha');
  const summary = summarize(out, { sha: sha && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null, partial: rest.includes('--partial') });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'parity-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const table = markdown(summary);
  process.stdout.write(table);
  const file = option('--markdown');
  if (file) fs.appendFileSync(file, `${table}\n`);
  for (const name of summary.notRun) console.error(`Mac case scenario ${name} did not run.`);
  for (const name of summary.failed) console.error(`Mac case scenario ${name} failed: ${summary.scenarios.find(s => s.scenario === name).reason}`);
  return summary.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
