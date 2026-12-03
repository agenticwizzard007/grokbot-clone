import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import Database from 'better-sqlite3';

test('every user-linked table in a fresh standalone server has an explicit merge policy', { timeout: 30_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-merge-schema-'));
  const dbPath = path.join(root, 'standalone.db');
  const env = {
    PATH: process.env.PATH, SWARM_ROLE: 'standalone', NODE_ENV: 'test', DB_PATH: dbPath,
    FILES_DIR: path.join(root, 'files'), SESSION_SECRET: 'merge-schema-fixture',
    COMPUTER_PROVIDER: 'local', INKBOX_TUNNEL: '0', LLM_PROVIDER: 'direct', PORT: '0',
  };
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(server, 'exit');
  let output = '';
  for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { output += String(chunk); });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await exited;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (let n = 0; n < 200 && !output.includes('[swarm] server on'); n++) {
    assert.equal(server.exitCode, null, output);
    await delay(50);
  }
  assert.match(output, /\[swarm\] server on/);

  // The inspector only reads the booted database. Give this test process its own
  // database for shared module initialization and never inherit service credentials.
  Object.assign(process.env, { ...env, DB_PATH: path.join(root, 'inspector.db') });
  const { db: inspector } = await import('../server/src/db.js');
  const { unclassifiedMergeOwnership } = await import('../server/src/messaging/account-merge-data.js');
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ui_widget_results'").get());
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='coordination_synopses'").get());
      assert.equal(db.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('vault_items','vault_audit','vault_keys','vault_session_grants')").pluck().get(), 4);
      assert.deepEqual(unclassifiedMergeOwnership(db), []);
    } finally { db.close(); }
  } finally { inspector.close(); }
});
