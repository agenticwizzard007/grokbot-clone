import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexModelList, setCodexModelReader } from '../server/src/cli/codex-models.js';
import { codexDefaultCatalog } from '../server/src/cli/codex-default.js';

const bundled = { models: [{ slug: 'gpt-6-astra', display_name: 'GPT-6-Astra' }] };
afterEach(() => { mock.restoreAll(); setCodexModelReader(null); });

test('bundled discovery retries twice with a 30 second cold budget and coalesces callers', async () => {
  const budgets: number[] = [];
  setCodexModelReader(async budget => {
    budgets.push(budget);
    if (budgets.length < 3) throw Object.assign(new Error('fixture'), { code: 'ETIMEDOUT' });
    return bundled;
  });
  const lists = await Promise.all(Array.from({ length: 20 }, () => codexModelList()));
  assert.deepEqual(budgets, [30_000, 5_000, 5_000]);
  assert.ok(lists.every(list => list === lists[0]));
  assert.equal(lists[0]?.models[0].id, 'codex/gpt-6-astra');
});

test('failed reads resolve safely, memoize for three seconds and log fixed codes once per outcome', async () => {
  let time = Date.now(), reads = 0;
  mock.method(Date, 'now', () => time);
  const warnings: unknown[][] = [];
  mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args));
  setCodexModelReader(() => { reads++; throw Object.assign(new Error('private fixture output'), { code: 'private-field' }); });
  assert.equal(await codexModelList(), null);
  assert.equal(reads, 3);
  time += 2_999;
  assert.equal(await codexModelList(), null);
  assert.equal(reads, 3);
  time++;
  assert.equal(await codexModelList(), null);
  assert.equal(reads, 6);
  assert.deepEqual(warnings, [['[model-catalog] codex bundled list unreadable: READ_FAILED']]);
});

test('a later failure retains the process last good list and recovery resets warning deduplication', async () => {
  let time = Date.now(), fail = false;
  mock.method(Date, 'now', () => time);
  const warn = mock.method(console, 'warn', () => {});
  setCodexModelReader(async () => { if (fail) throw Object.assign(new Error('fixture'), { code: 'ENOENT' }); return bundled; });
  const good = await codexModelList();
  fail = true; time += 300_000;
  assert.deepEqual(await codexModelList(true), { ...good, stale: true });
  assert.equal(warn.mock.callCount(), 1);
  fail = false; time += 3_000;
  assert.deepEqual(await codexModelList(), good);
  fail = true; time += 300_000;
  assert.deepEqual(await codexModelList(true), { ...good, stale: true });
  assert.equal(warn.mock.callCount(), 2);
});

test('invalid or empty bundled lists are incomplete aliases, never negative availability', async () => {
  const auth = { installed: true, authenticated: true, subscription: true };
  for (const raw of [{}, { models: [] }]) {
    let reads = 0;
    setCodexModelReader(async () => { reads++; return raw; });
    const catalog = codexDefaultCatalog(auth, await codexModelList());
    assert.equal(reads, 3);
    assert.equal(catalog.complete, false);
    assert.equal(catalog.models[0].id, 'codex/default');
  }
  setCodexModelReader(async () => bundled);
  assert.equal(codexDefaultCatalog(auth, await codexModelList()).complete, true);
});


test('bundled subprocess receives EOF on stdin and resolves without waiting for its timeout', { timeout: 5000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-bundled-eof-'));
  const previous = process.env.SWARM_CLI_CODEX_PATH;
  try {
    const file = join(root, 'codex');
    await writeFile(file, `#!${process.execPath}
for await (const chunk of process.stdin) {}
console.log(${JSON.stringify(JSON.stringify(bundled))});
`, { mode: 0o700 });
    process.env.SWARM_CLI_CODEX_PATH = file;
    setCodexModelReader(null);
    assert.equal((await codexModelList())?.models[0].id, 'codex/gpt-6-astra');
  } finally {
    if (previous === undefined) delete process.env.SWARM_CLI_CODEX_PATH;
    else process.env.SWARM_CLI_CODEX_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
});
