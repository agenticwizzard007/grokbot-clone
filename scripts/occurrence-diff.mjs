#!/usr/bin/env node
// MPR-04.6: compares croner fires with the occurrences the proactive scan would have admitted while
// routine_occurrences is in log mode. An empty report means parity.
//
//   node scripts/occurrence-diff.mjs --db <path> --since <date> [--until <date>] [--user <id>] [--tolerance-sec 120] [--json]
//
// Croner fires come from routine_executions (kind 'schedule', fire_key schedule:<ms>, no occurrence_key)
// and from croner_fire gate observations, which also cover fires a guardrail skipped. Would-admit rows are
// routine_occurrences written in log mode (reason 'log', status admitted or pending).
// Catch-up admissions (found later than the tolerance) are listed separately: croner cannot make them.
// Exit code: 0 for parity, 1 for differences, 2 for bad arguments.
import Database from 'better-sqlite3';

function args(argv) {
  const out = { tolerance: 120, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === '--db') out.db = v();
    else if (a === '--since') out.since = v();
    else if (a === '--until') out.until = v();
    else if (a === '--user') out.user = v();
    else if (a === '--tolerance-sec') out.tolerance = Number(v());
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

const usage = 'Usage: node scripts/occurrence-diff.mjs --db <path> --since <date> [--until <date>] [--user <id>] [--tolerance-sec 120] [--json]';
let opts;
try { opts = args(process.argv.slice(2)); } catch (e) { console.error(e.message); console.error(usage); process.exit(2); }
if (opts.help) { console.log(usage); process.exit(0); }
const since = Date.parse(opts.since ?? '');
const tolerance = Number.isFinite(opts.tolerance) && opts.tolerance >= 0 ? opts.tolerance * 1000 : NaN;
if (!opts.db || !Number.isFinite(since) || !Number.isFinite(tolerance)) { console.error(usage); process.exit(2); }
const until = opts.until ? Date.parse(opts.until) : Date.now() - tolerance;
if (!Number.isFinite(until)) { console.error(usage); process.exit(2); }

const db = new Database(opts.db, { readonly: true, fileMustExist: true });
const has = (table) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
if (!has('routine_occurrences')) { console.log('No routine_occurrences table: the log mode scan has never run on this database.'); process.exit(0); }

const userOk = (u) => !opts.user || u === opts.user;
const routines = new Map(db.prepare('SELECT r.id,r.name,b.user_id FROM routines r JOIN bots b ON b.id=r.bot_id').all().map(r => [r.id, r]));

// Accounts that ran in log mode during the window.
const logUsers = new Set(db.prepare("SELECT DISTINCT user_id FROM routine_occurrences WHERE reason='log' AND created_at>=? AND created_at<=?").all(since, until).map(r => r.user_id));
if (has('gate_observations')) for (const r of db.prepare("SELECT DISTINCT user_id FROM gate_observations WHERE flag='routine_occurrences' AND kind='croner_fire' AND created_at>=? AND created_at<=?").all(since, until)) logUsers.add(r.user_id);

const fires = new Map(); // routine id -> fire times (ms)
const addFire = (routineId, userId, at) => {
  if (!logUsers.has(userId) || !userOk(userId) || at < since || at > until) return;
  const list = fires.get(routineId) ?? [];
  // An execution row and its observation describe the same fire.
  if (!list.some(t => Math.abs(t - at) <= 5000)) list.push(at);
  fires.set(routineId, list);
};
for (const r of db.prepare("SELECT routine_id,user_id,created_at FROM routine_executions WHERE kind='schedule' AND fire_key LIKE 'schedule:%' AND occurrence_key IS NULL AND created_at>=? AND created_at<=?").all(since, until)) addFire(r.routine_id, r.user_id, r.created_at);
if (has('gate_observations')) {
  for (const r of db.prepare("SELECT user_id,detail,created_at FROM gate_observations WHERE flag='routine_occurrences' AND kind='croner_fire' AND created_at>=? AND created_at<=?").all(since, until)) {
    let d; try { d = JSON.parse(r.detail ?? '{}'); } catch { continue; }
    if (typeof d.routineId === 'string') addFire(d.routineId, r.user_id, Number(d.firedAt) || r.created_at);
  }
}

const would = new Map(); // routine id -> scheduled instants
const catchUp = new Map();
for (const o of db.prepare("SELECT routine_id,user_id,scheduled_at,created_at FROM routine_occurrences WHERE reason='log' AND status IN ('admitted','pending') AND scheduled_at>=? AND scheduled_at<=?").all(since, until)) {
  if (!userOk(o.user_id)) continue;
  const target = o.created_at - o.scheduled_at > tolerance ? catchUp : would;
  target.set(o.routine_id, [...(target.get(o.routine_id) ?? []), o.scheduled_at]);
}

const report = [];
for (const id of new Set([...fires.keys(), ...would.keys()])) {
  const f = [...(fires.get(id) ?? [])].sort((a, b) => a - b), w = [...(would.get(id) ?? [])].sort((a, b) => a - b);
  const used = new Set(), missing = [];
  for (const at of w) {
    const i = f.findIndex((t, k) => !used.has(k) && t >= at - 5000 && t <= at + tolerance);
    if (i >= 0) used.add(i); else missing.push(at);
  }
  const extra = f.filter((_, k) => !used.has(k));
  if (extra.length || missing.length) report.push({ routineId: id, name: routines.get(id)?.name ?? null,
    extra: extra.map(t => new Date(t).toISOString()), missing: missing.map(t => new Date(t).toISOString()) });
}
const catchUps = [...catchUp].map(([routineId, list]) => ({ routineId, occurrences: list.map(t => new Date(t).toISOString()) }));

if (opts.json) console.log(JSON.stringify({ since: new Date(since).toISOString(), until: new Date(until).toISOString(), differences: report, catchUp: catchUps }, null, 2));
else {
  console.log(`Occurrence diff ${new Date(since).toISOString()} to ${new Date(until).toISOString()} (${logUsers.size} account${logUsers.size === 1 ? '' : 's'} in log mode)`);
  if (!report.length) console.log('No differences: every croner fire has a would-admit occurrence and every would-admit occurrence has a croner fire.');
  for (const r of report) {
    console.log(`routine ${r.routineId}${r.name ? ` (${r.name})` : ''}`);
    if (r.extra.length) console.log(`  extra (croner fired, scan would not admit): ${r.extra.join(', ')}`);
    if (r.missing.length) console.log(`  missing (scan would admit, croner did not fire): ${r.missing.join(', ')}`);
  }
  for (const c of catchUps) console.log(`catch-up only (expected, croner cannot): routine ${c.routineId}: ${c.occurrences.join(', ')}`);
}
process.exit(report.length ? 1 : 0);
