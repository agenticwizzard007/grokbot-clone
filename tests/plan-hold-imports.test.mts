import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const repo = fileURLToPath(new URL('../', import.meta.url));

for (const entry of ['providers/plan-holds', 'proactive', 'cli/catalog', 'routine-recovery', 'agent/binding', 'agent/loop', 'index']) {
  test(`${entry} initializes first in a fresh process`, { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'swarm-hold-import-'));
    try {
      const script = `
        import assert from 'node:assert/strict';
        const listening = new Promise(resolve => {
          const log = console.log;
          console.log = (...args) => {
            log(...args);
            const url = String(args[0]).match(/^\\[swarm\\] server on (http:\\/\\/localhost:\\d+)/)?.[1];
            if (url) resolve(url);
          };
        });
        await import(process.argv[1]);
        const { db } = await import('./server/src/db.ts');
        assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plan_limit_holds'").get());
        if (process.argv[2] === 'index') {
          const response = await fetch(new URL('/api/health', await listening));
          assert.equal(response.status, 200);
        }
        console.log('import-and-schema-ok');
        process.exit(0);
      `;
      const result = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script,
        `./server/src/${entry}.ts`, entry], {
        cwd: repo, timeout: 25_000,
        env: {
          PATH: process.env.PATH, NODE_ENV: 'test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
          DB_PATH: join(root, 'app.db'), FILES_DIR: join(root, 'files'), SESSION_SECRET: 'hold-import-fixture',
          COMPUTER_PROVIDER: 'local', PORT: '0', SWARM_CLI_CODEX_PATH: '/bin/false',
        },
      });
      assert.match(result.stdout, /import-and-schema-ok/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
