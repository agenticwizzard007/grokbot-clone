import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { parseArgs, remoteArgs } from '../scripts/staging-data.mjs';
import { BACKUP_NAME, backupName, planPrune } from '../scripts/staging-data-remote.mjs';

const remote = path.resolve('scripts/staging-data-remote.mjs');
const run = (dataDir, ...args) => JSON.parse(execFileSync('node', [remote, ...args, '--data-dir', dataDir], { encoding: 'utf8', cwd: path.resolve('.') }));

function dataDir(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'staging-data-'));
  const db = new Database(path.join(dir, 'swarm.db'));
  db.pragma('journal_mode = WAL');
  db.exec('create table t(v text)');
  for (const row of rows) db.prepare('insert into t values (?)').run(row);
  db.close();
  return dir;
}
const rowsOf = dir => { const db = new Database(path.join(dir, 'swarm.db'), { readonly: true }); try { return db.prepare('select v from t order by rowid').all().map(r => r.v); } finally { db.close(); } };

test('backup names sort by time and prune keeps only the newest matching files', () => {
  const name = backupName(new Date('2026-12-03T04:21:14.567Z'));
  assert.equal(name, 'swarm-20261203T042114Z.db');
  assert.match(name, BACKUP_NAME);
  const names = ['swarm-20261201T000000Z.db', 'swarm-20261203T000000Z.db', 'swarm-20261202T000000Z.db', 'notes.txt', 'swarm.db'];
  assert.deepEqual(planPrune(names, 2), { keep: ['swarm-20261203T000000Z.db', 'swarm-20261202T000000Z.db'], remove: ['swarm-20261201T000000Z.db'] });
});

test('argument checks refuse unsafe or incomplete commands', () => {
  assert.throws(() => parseArgs(['wipe']), /Action must be/);
  assert.throws(() => parseArgs(['restore', '--name', '../swarm.db', '--yes']), /--name must be/);
  assert.throws(() => parseArgs(['restore', '--name', 'swarm-20261203T042114Z.db']), /--yes/);
  assert.equal(parseArgs(['restore', '--name', 'swarm-20261203T042114Z.db', '--dry-run']).dryRun, true);
  assert.deepEqual(remoteArgs(parseArgs(['pull', '--name', 'swarm-20261203T042114Z.db'])), ['verify', '--name', 'swarm-20261203T042114Z.db']);
});

test('backup, prune, verify and restore round trip on a private copy', () => {
  const dir = dataDir(['a', 'b']);
  const first = run(dir, 'backup', '--keep', '1');
  assert.match(first.name, BACKUP_NAME);
  assert.equal(first.pruned, 0);
  const db = new Database(path.join(dir, 'swarm.db'));
  db.prepare('insert into t values (?)').run('c');
  db.close();
  assert.deepEqual(rowsOf(dir), ['a', 'b', 'c']);
  assert.equal(run(dir, 'verify', '--name', first.name).integrity, 'ok');
  assert.equal(run(dir, 'restore', '--name', first.name, '--dry-run').dryRun, true);
  assert.deepEqual(rowsOf(dir), ['a', 'b', 'c']);
  const restored = run(dir, 'restore', '--name', first.name, '--no-kill');
  assert.equal(restored.restored, true);
  assert.match(restored.preRestoreBackup, BACKUP_NAME);
  assert.deepEqual(rowsOf(dir), ['a', 'b']);
  const safety = new Database(path.join(dir, 'backups', restored.preRestoreBackup), { readonly: true });
  assert.deepEqual(safety.prepare('select v from t order by rowid').all().map(r => r.v), ['a', 'b', 'c']);
  safety.close();
  assert.ok(!fs.existsSync(path.join(dir, 'swarm.db.restoring')));
  fs.rmSync(dir, { recursive: true });
});

test('restore refuses a corrupt or unknown backup and leaves the live database alone', () => {
  const dir = dataDir(['a']);
  fs.mkdirSync(path.join(dir, 'backups'));
  fs.writeFileSync(path.join(dir, 'backups', 'swarm-20261203T000000Z.db'), 'not a database');
  assert.throws(() => run(dir, 'restore', '--name', 'swarm-20261203T000000Z.db', '--no-kill'));
  assert.throws(() => run(dir, 'restore', '--name', 'swarm-20261203T000001Z.db', '--no-kill'));
  assert.deepEqual(rowsOf(dir), ['a']);
  fs.rmSync(dir, { recursive: true });
});
