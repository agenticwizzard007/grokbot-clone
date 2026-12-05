#!/usr/bin/env node
// Read-only summary of gate observations (server/src/lib/flags.ts observe()).
// Usage: node scripts/gate-report.mjs --db <path> [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--flag x]
// --since is inclusive from 00:00 UTC; --until is inclusive through 23:59:59.999 UTC.
import Database from 'better-sqlite3';
import fs from 'node:fs';

const USAGE = 'Usage: node scripts/gate-report.mjs --db <path> [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--flag x]';
const DAY = 24 * 3600_000;

function fail(message) {
  console.error(message);
  console.error(USAGE);
  process.exit(2);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { console.log(USAGE); process.exit(0); }
    const m = /^--(db|since|until|flag)(?:=(.*))?$/.exec(arg);
    if (!m) fail(`Unknown argument: ${arg}`);
    const value = m[2] ?? argv[++i];
    if (value === undefined || value === '') fail(`Missing value for --${m[1]}`);
    out[m[1]] = value;
  }
  return out;
}

function parseDay(value, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(`--${name} must be YYYY-MM-DD`);
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) fail(`--${name} is not a valid date`);
  return ms;
}

const args = parseArgs(process.argv.slice(2));
if (!args.db) fail('Missing --db');
if (!fs.existsSync(args.db)) fail(`Database not found: ${args.db}`);

const where = [];
const params = [];
if (args.since) { where.push('created_at >= ?'); params.push(parseDay(args.since, 'since')); }
if (args.until) { where.push('created_at < ?'); params.push(parseDay(args.until, 'until') + DAY); }
if (args.flag) { where.push('flag = ?'); params.push(args.flag); }

const db = new Database(args.db, { readonly: true, fileMustExist: true });
try {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gate_observations'").get();
  if (!table) { console.log('No gate_observations table in this database.'); process.exit(0); }
  const rows = db.prepare(`SELECT flag, kind, mode, decision, COUNT(*) AS count FROM gate_observations
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    GROUP BY flag, kind, mode, decision ORDER BY flag, kind, mode, decision`).all(...params);
  if (!rows.length) { console.log('No gate observations match.'); process.exit(0); }
  const headers = ['flag', 'kind', 'mode', 'decision', 'count'];
  const cells = rows.map(r => headers.map(h => String(r[h])));
  const widths = headers.map((h, i) => Math.max(h.length, ...cells.map(c => c[i].length)));
  const line = cols => cols.map((c, i) => (i === cols.length - 1 ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join('  ');
  console.log(line(headers));
  console.log(widths.map(w => '-'.repeat(w)).join('  '));
  for (const c of cells) console.log(line(c));
  const total = rows.reduce((n, r) => n + r.count, 0);
  console.log(`total ${total}`);
} finally {
  db.close();
}
