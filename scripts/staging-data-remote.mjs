// Runs INSIDE the staging machine (cwd /app). Driven by scripts/staging-data.mjs.
// Usage: node staging-data-remote.mjs <backup|list|verify|restore> [--name N] [--keep K] [--dry-run] [--data-dir D] [--no-kill]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const Database = require('better-sqlite3');

export const BACKUP_NAME = /^swarm-\d{8}T\d{6}Z\.db$/;

export function backupName(now = new Date()) {
  return `swarm-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.db`;
}

// Newest first; only files that match the backup naming scheme are ever considered.
export function planPrune(names, keep) {
  const sorted = names.filter(n => BACKUP_NAME.test(n)).sort().reverse();
  return { keep: sorted.slice(0, keep), remove: sorted.slice(keep) };
}

function parse(argv) {
  const [action, ...rest] = argv;
  const o = { action, keep: 7, dataDir: '/data', dryRun: false, kill: true, name: '' };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--name') o.name = rest[++i];
    else if (a === '--keep') o.keep = Number(rest[++i]);
    else if (a === '--data-dir') o.dataDir = rest[++i];
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--no-kill') o.kill = false;
    else throw new Error(`Unknown argument ${a}`);
  }
  if (!Number.isInteger(o.keep) || o.keep < 1) throw new Error('--keep must be a positive integer');
  return o;
}

function integrity(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const result = db.pragma('integrity_check', { simple: true });
    const tables = db.prepare("select count(*) n from sqlite_master where type='table'").get().n;
    return { ok: result === 'ok' && tables > 0, result, tables };
  } finally { db.close(); }
}

async function backup(dataDir, dbFile, backupDir, keep) {
  fs.mkdirSync(backupDir, { recursive: true });
  // Never overwrite an existing backup, even when two are taken within the same second.
  let stamp = new Date();
  while (fs.existsSync(path.join(backupDir, backupName(stamp)))) stamp = new Date(stamp.getTime() + 1000);
  const name = backupName(stamp);
  const target = path.join(backupDir, name);
  const tmp = `${target}.partial`;
  const src = new Database(dbFile, { readonly: true, fileMustExist: true });
  try { await src.backup(tmp); } finally { src.close(); }
  const check = integrity(tmp);
  if (!check.ok) { fs.rmSync(tmp, { force: true }); throw new Error(`Backup failed integrity check: ${check.result}`); }
  fs.renameSync(tmp, target);
  fs.rmSync(`${target}.partial`, { force: true });
  const plan = planPrune(fs.readdirSync(backupDir), keep);
  for (const n of plan.remove) fs.rmSync(path.join(backupDir, n));
  return { name, bytes: fs.statSync(target).size, tables: check.tables, kept: plan.keep.length, pruned: plan.remove.length };
}

function serverPids() {
  const pids = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replaceAll('\0', ' ');
      if (/server\/dist\/index\.js/.test(cmd) && !/staging-data-remote/.test(cmd)) pids.push(Number(entry));
    } catch { /* process exited */ }
  }
  return pids;
}

async function main() {
  const o = parse(process.argv.slice(2));
  const dbFile = path.join(o.dataDir, 'swarm.db');
  const backupDir = path.join(o.dataDir, 'backups');
  let out;
  if (o.action === 'backup') out = await backup(o.dataDir, dbFile, backupDir, o.keep);
  else if (o.action === 'list') {
    const names = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter(n => BACKUP_NAME.test(n)).sort().reverse() : [];
    out = names.map(n => ({ name: n, bytes: fs.statSync(path.join(backupDir, n)).size }));
  } else if (o.action === 'verify' || o.action === 'restore') {
    if (!BACKUP_NAME.test(o.name || '')) throw new Error('--name must be a backup file name such as swarm-20261203T040000Z.db');
    const file = path.join(backupDir, o.name);
    if (!fs.existsSync(file)) throw new Error(`No such backup ${o.name}`);
    const check = integrity(file);
    if (!check.ok) throw new Error(`Backup ${o.name} failed integrity check: ${check.result}`);
    out = { name: o.name, integrity: 'ok', tables: check.tables };
    if (o.action === 'restore' && !o.dryRun) {
      try { out.preRestoreBackup = (await backup(o.dataDir, dbFile, backupDir, Infinity)).name; }
      catch (error) { out.preRestoreBackup = `unavailable: ${error.message}`; }
      const staged = path.join(o.dataDir, 'swarm.db.restoring');
      fs.copyFileSync(file, staged);
      if (o.kill) {
        const pids = serverPids();
        for (const pid of pids) process.kill(pid, 'SIGKILL');
        out.stoppedPids = pids.length;
        await new Promise(r => setTimeout(r, 1000));
      }
      fs.rmSync(`${dbFile}-wal`, { force: true });
      fs.rmSync(`${dbFile}-shm`, { force: true });
      fs.renameSync(staged, dbFile);
      out.restored = true;
    } else if (o.action === 'restore') out.dryRun = true;
  } else throw new Error('Action must be backup, list, verify or restore');
  console.log(JSON.stringify(out));
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  main().catch(error => { console.error(error.message); process.exit(1); });
}
