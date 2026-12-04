import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { useModels, MODELS_ERROR, MODEL_LOAD_TIMEOUT_MS } from '../web/src/lib/models.js';
import { useStore } from '../web/src/store.js';
const account = (id: string | null) => useStore.setState({ user: id ? { id } as any : null, sseConnected: false });
const catalog = { provider: 'codex-cli', billing: 'plan', models: [{ id: 'codex/default', short: 'Codex CLI default' }], favourites: [], defaultModel: 'codex/default', usage: { available: false, checkedAt: 1, windows: [] } };
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
afterEach(() => account(null));

test('model loading waits for account restoration and recovers from an initial auth race', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account(null); let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? Response.json({ error: 'Session restoring' }, { status: 401 }) : Response.json(catalog));
  await useModels.getState().load(); assert.equal(calls, 0);
  account('restored'); await useModels.getState().load();
  assert.equal(useModels.getState().status, 'loading'); assert.equal(useModels.getState().error, null);
  t.mock.timers.tick(1000); await settle();
  assert.equal(useModels.getState().status, 'ready'); assert.equal(useModels.getState().defaultModel, 'codex/default');
});

test('aborted model reads retry automatically and retain previously loaded metadata', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('abort'); let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { if (++calls === 2) throw new DOMException('aborted', 'AbortError'); return Response.json(catalog); });
  await useModels.getState().load(); await useModels.getState().load(true);
  assert.equal(useModels.getState().status, 'loading'); assert.equal(useModels.getState().defaultModel, 'codex/default');
  t.mock.timers.tick(1000); await settle();
  assert.equal(useModels.getState().status, 'ready'); assert.equal(calls, 3);
});

test('cold stale catalogs retry with backoff until metadata is ready without a picker', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('cold'); let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json(++calls < 6 ? { ...catalog, models: [], stale: true } : catalog));
  await useModels.getState().load();
  let elapsed = 0;
  for (const delay of [1000, 2000, 4000, 8000, 8000]) {
    // MP (t178u): loading is bounded. After MODEL_LOAD_TIMEOUT_MS the picker shows the error and Retry,
    // while background retries continue and still recover.
    if (elapsed < MODEL_LOAD_TIMEOUT_MS) { assert.equal(useModels.getState().status, 'loading'); assert.equal(useModels.getState().error, null); }
    else { assert.equal(useModels.getState().status, 'error'); assert.equal(useModels.getState().error, MODELS_ERROR); }
    t.mock.timers.tick(delay - 1); await settle(); const before = calls;
    t.mock.timers.tick(1); await settle(); assert.equal(calls, before + 1);
    elapsed += delay;
  }
  assert.equal(useModels.getState().status, 'ready'); assert.equal(calls, 6);
});

test('account switches discard late catalogs and reconnect retries immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('old'); let release!: (value: Response) => void;
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => { release = resolve; }));
  const old = useModels.getState().load(); account('new');
  release(Response.json(catalog)); await old;
  assert.equal(useModels.getState().provider, null);
  t.mock.method(globalThis, 'fetch', async () => Response.json(catalog));
  useStore.setState({ sseConnected: true }); await settle();
  assert.equal(useModels.getState().status, 'ready');
});


test('transport failures back off to thirty seconds after the initial retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('offline'); let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('Fixture offline'); });
  await useModels.getState().load();
  let elapsed = 0;
  for (const delay of [1000, 2000, 4000, 8000, 30_000]) {
    const before = calls;
    t.mock.timers.tick(delay - 1); await settle(); assert.equal(calls, before);
    t.mock.timers.tick(1); await settle(); assert.equal(calls, before + 1);
    elapsed += delay;
    // MP (t178u): never "Loading models" forever.
    if (elapsed < MODEL_LOAD_TIMEOUT_MS) { assert.equal(useModels.getState().status, 'loading'); assert.equal(useModels.getState().error, null); }
    else { assert.equal(useModels.getState().status, 'error'); assert.equal(useModels.getState().error, MODELS_ERROR); }
  }
});

test('MP: a model list that never arrives ends in a clear error after the bounded wait, and Retry loads it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('hang'); let calls = 0; let healthy = false;
  // The request never answers: only the client deadline ends it.
  t.mock.method(globalThis, 'fetch', (_url: unknown, init?: RequestInit) => { calls++; return healthy ? Promise.resolve(Response.json(catalog)) : new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))); });
  void useModels.getState().load(); await settle();
  assert.equal(useModels.getState().status, 'loading');
  for (let ms = 0; ms < MODEL_LOAD_TIMEOUT_MS - 1000; ms += 1000) { t.mock.timers.tick(1000); await settle(); }
  t.mock.timers.tick(999); await settle();
  assert.equal(useModels.getState().status, 'loading');
  t.mock.timers.tick(1); await settle();
  assert.equal(useModels.getState().status, 'error'); assert.equal(useModels.getState().error, MODELS_ERROR);
  assert.ok(calls >= 2, 'background retries ran during the wait');
  healthy = true;
  const retry = useModels.getState().retry();
  assert.equal(useModels.getState().status, 'loading', 'Retry shows loading again');
  await retry; await settle();
  assert.equal(useModels.getState().status, 'ready'); assert.equal(useModels.getState().error, null);
});

test('MP: a provider error is shown at once instead of loading, with its reason', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('provider-error');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ provider: 'codex-cli', billing: 'plan', models: [], favourites: [], plans: [], error: 'Sign in to Codex with your ChatGPT plan, then refresh the connection.' }));
  await useModels.getState().load(); await settle();
  assert.equal(useModels.getState().status, 'error'); assert.equal(useModels.getState().error, MODELS_ERROR);
  assert.match(useModels.getState().errorDetail ?? '', /Sign in to Codex/);
});
