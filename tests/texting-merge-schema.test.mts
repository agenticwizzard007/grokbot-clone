import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import Database from 'better-sqlite3';

test('a fresh standalone schema supports account merges and the legacy database fence', { timeout: 30_000 }, async t => {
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
  server.kill();
  await exited;

  // Isolate the database opened as a side effect of importing the schema inspector.
  Object.assign(process.env, { ...env, DB_PATH: path.join(root, 'inspector.db') });
  const { db: inspector } = await import('../server/src/db.js');
  const { unclassifiedMergeOwnership } = await import('../server/src/messaging/account-merge-data.js');
  const { holdLegacyDatabase } = await import('../server/src/platform/legacy-database-fence.js');
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ui_widget_results'").get());
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='coordination_synopses'").get());
      assert.equal(db.prepare("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('vault_items','vault_audit','vault_keys','vault_session_grants')").pluck().get(), 4);
      assert.deepEqual(unclassifiedMergeOwnership(db), []);

      await t.test('texting fence protects both merge parties, signed actions, and linked OAuth attempts', () => {
        // Exercise the actual texting DDL and its dependencies. Tenant runtime
        // event tables also boot on main and are outside this migration fixture.
        const fenced = new Database(':memory:');
        try {
          const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").pluck();
          for (const table of ['users', 'auth_sessions', 'bots', 'messaging_account_merges', 'messaging_actions', 'messaging_text_hints',
            'google_oidc_attempts', 'google_merge_intents', 'google_phone_choices', 'phone_logins']) {
            const sql = schema.get(table);
            assert.equal(typeof sql, 'string', table);
            fenced.exec(sql as string);
          }
          const held = 'usr_held_texting_fixture';
          const other = 'usr_other_texting_fixture';
          const user = fenced.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,0)');
          user.run(held, 'held@example.test', 'Held');
          user.run(other, 'other@example.test', 'Other');
          const merge = fenced.prepare("INSERT INTO messaging_account_merges(source_id,target_id,proof,reconnect,created_at) VALUES(?,?,'phone','[]',0)");
          merge.run(held, other);
          merge.run('usr_deleted_texting_fixture', held);
          fenced.prepare("INSERT INTO messaging_actions(id,user_id,kind,ref,channel,expires_at) VALUES('action',?,'connect','fixture','sms',0)").run(held);
          fenced.prepare("INSERT INTO messaging_text_hints VALUES('hint',?,0)").run(held);
          fenced.prepare("INSERT INTO google_oidc_attempts(id,nonce,verifier,link_user_id,expires_at) VALUES('attempt','nonce','fixture',?,0)").run(held);
          fenced.exec("INSERT INTO google_merge_intents VALUES ('attempt')");
          fenced.exec("INSERT INTO google_phone_choices VALUES ('choice','sealed-fixture',0)");
          fenced.prepare("INSERT INTO phone_logins(id,phone,code_hash,created_at,expires_at,merged_user_id) VALUES('phone','15550100001','fixture',0,0,?)").run(held);

          holdLegacyDatabase(fenced, held, 'migration:texting-fixture', '1');
          for (const [table, column, id] of [
            ['messaging_account_merges', 'source_id', held],
            ['messaging_account_merges', 'target_id', held],
            ['messaging_actions', 'id', 'action'],
            ['messaging_text_hints', 'token_hash', 'hint'],
            ['google_merge_intents', 'attempt_id', 'attempt'],
            ['phone_logins', 'id', 'phone'],
          ]) {
            assert.throws(() => fenced.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(id), /legacy_account_migration_hold/, table);
          }
          assert.equal(fenced.prepare("DELETE FROM google_phone_choices WHERE id='choice'").run().changes, 1);
          assert.equal(merge.run('usr_other_deleted_fixture', other).changes, 1);
        } finally { fenced.close(); }
      });
    } finally { db.close(); }
  } finally { inspector.close(); }
});
