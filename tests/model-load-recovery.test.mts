import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { useModels, MODELS_ERROR, MODEL_LOAD_TIMEOUT_MS, ANSWERED_RETRY_MAX_MS, RECONNECT_GRACE_MS } from '../web/src/lib/models.js';
import { useStore } from '../web/src/store.js';
// The connection flag goes first, while signed out, so it does not start a reconnect load itself.
const account = (id: string | null, sseConnected = false) => { useStore.setState({ user: null, sseConnected }); useStore.setState({ user: id ? { id } as any : null }); };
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
  // CB-C2 F3: a failed refresh keeps the loaded list and selection on screen.
  assert.equal(useModels.getState().status, 'ready'); assert.equal(useModels.getState().defaultModel, 'codex/default');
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


test('an answering server that fails the list backs off to ten seconds and ends in the bounded error', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('broken', true); let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json({ error: 'Fixture failure' }, { status: 500 }); });
  await useModels.getState().load();
  let elapsed = 0;
  for (const delay of [1000, 2000, 4000, 8000, 10_000]) {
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
  account('hang', true); let calls = 0; let healthy = false;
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

test('catalog completeness follows empty, loaded, reconnect and error responses without hiding their state', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('completeness', true);
  let response: Record<string, unknown> = { ...catalog, models: [], stale: true, catalogComplete: false };
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  await useModels.getState().load();
  assert.equal(useModels.getState().status, 'loading');
  assert.equal(useModels.getState().catalogComplete, false);

  for (const complete of [true, false, true]) {
    response = { ...catalog, stale: !complete, catalogComplete: complete };
    await useModels.getState().load(true);
    assert.equal(useModels.getState().status, 'ready');
    assert.equal(useModels.getState().catalogComplete, complete);
  }
  const loaded = useModels.getState().models;
  const reason = 'Sign in to Codex with your ChatGPT plan, then refresh the connection.';
  response = { ...catalog, models: [], error: reason, catalogComplete: false };
  useStore.setState({ sseConnected: false }); useStore.setState({ sseConnected: true }); await settle();
  assert.equal(useModels.getState().status, 'ready', 'the reconnect grace retains the loaded list');
  assert.equal(useModels.getState().models, loaded);
  assert.equal(useModels.getState().catalogComplete, false, 'a retained list still carries the new completeness');

  t.mock.timers.tick(RECONNECT_GRACE_MS + 1); await settle();
  await useModels.getState().load(true);
  assert.equal(useModels.getState().status, 'error', 'incompleteness must not hide an answered error');
  assert.equal(useModels.getState().errorDetail, reason);
  assert.equal(useModels.getState().catalogComplete, false);

  response = catalog;
  await useModels.getState().retry();
  assert.equal(useModels.getState().status, 'ready');
  assert.equal(useModels.getState().error, null);
  assert.equal(useModels.getState().catalogComplete, true, 'an omitted field retains compatibility with complete catalogs');
});

// CB-C2 F3: a server restart is transient. "Models unavailable" needs an answer from the server.
for (const failure of ['network', '503', 'reconnecting'] as const) test(`a ${failure} failure never ends in Models unavailable and retries with the reconnect backoff`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account(`restart-${failure}`, failure !== 'reconnecting'); let calls = 0, up = false;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    calls++;
    if (up) return Response.json(catalog);
    if (failure === 'network') throw new TypeError('Failed to fetch');
    if (failure === '503') return Response.json({ error: 'Your private environment is starting.' }, { status: 503 });
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  });
  void useModels.getState().load(); await settle();
  for (let ms = 0; ms < 60_000; ms += 1000) { t.mock.timers.tick(1000); await settle(); }
  assert.equal(useModels.getState().status, 'loading', 'still waiting for the server, never the error');
  assert.equal(useModels.getState().error, null);
  const before = calls;
  for (let ms = 0; ms < 10_000; ms += 1000) { t.mock.timers.tick(1000); await settle(); }
  assert.ok(calls > before, 'retries continue at the reconnect ceiling');
  up = true; useStore.setState({ sseConnected: false }); useStore.setState({ sseConnected: true }); await settle();
  assert.equal(useModels.getState().status, 'ready', 'the reconnect loads it at once');
});
test('a loaded list and selection survive a restart, a 5xx and a provider error right after the reconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('kept', true); let mode: 'ok' | 'down' | '500' | 'provider' = 'ok';
  t.mock.method(globalThis, 'fetch', async () => {
    if (mode === 'down') throw new TypeError('Failed to fetch');
    if (mode === '500') return Response.json({ error: 'Fixture failure' }, { status: 500 });
    if (mode === 'provider') return Response.json({ provider: 'codex-cli', billing: 'plan', models: [], favourites: [], plans: [], error: 'Codex is reconnecting.' });
    return Response.json(catalog);
  });
  await useModels.getState().load(); await settle();
  assert.equal(useModels.getState().status, 'ready');
  const kept = (label: string) => {
    const state = useModels.getState();
    assert.equal(state.status, 'ready', `${label}: still ready`); assert.equal(state.error, null);
    assert.equal(state.defaultModel, 'codex/default'); assert.deepEqual(state.models.map(m => m.id), ['codex/default']);
  };
  for (const next of ['down', '500'] as const) {
    mode = next;
    await useModels.getState().load(true); await settle();
    for (let ms = 0; ms < 30_000; ms += 1000) { t.mock.timers.tick(1000); await settle(); }
    kept(next);
  }
  // The live stream reconnects while the provider is still starting: its error keeps the list.
  mode = 'provider'; useStore.setState({ sseConnected: false }); useStore.setState({ sseConnected: true }); await settle();
  kept('provider during the reconnect grace');
  for (let ms = 0; ms < 20_000; ms += 1000) { t.mock.timers.tick(1000); await settle(); }
  kept('provider 20 s after the reconnect');
  mode = 'ok'; t.mock.timers.tick(10_000); await settle();
  assert.equal(useModels.getState().stale, false, 'a later answer refreshes it');
});

test('once loaded, a provider error or a 4xx outside the reconnect grace is shown, and its retries back off to a cap', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  account('answered', true); let mode: 'ok' | 'provider' | '403' = 'ok'; let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (mode === '403') return Response.json({ error: 'This plan is not available on this account.' }, { status: 403 });
    if (mode === 'provider') return Response.json({ provider: 'codex-cli', billing: 'plan', models: [], favourites: [], plans: [], error: 'Sign in to Codex with your ChatGPT plan, then refresh the connection.' });
    return Response.json(catalog);
  });
  for (const [next, detail] of [['provider', /Sign in to Codex/], ['403', /not available/]] as const) {
    mode = 'ok'; await useModels.getState().retry(); await settle();
    assert.equal(useModels.getState().status, 'ready');
    mode = next;
    await useModels.getState().load(true); await settle();
    const state = useModels.getState();
    assert.equal(state.status, 'error', `${next}: the answered error is shown at once`); assert.equal(state.error, MODELS_ERROR);
    assert.match(state.errorDetail ?? '', detail);
    // Retries double instead of polling every ten seconds forever, and stop growing at the cap.
    let delay = 1000;
    for (let n = 0; n < 12; n++) {
      const before = calls;
      t.mock.timers.tick(delay - 1); await settle(); assert.equal(calls, before, `${next}: no retry before ${delay} ms`);
      t.mock.timers.tick(1); await settle(); assert.equal(calls, before + 1, `${next}: retry after ${delay} ms`);
      assert.equal(useModels.getState().status, 'error');
      delay = Math.min(delay * 2, ANSWERED_RETRY_MAX_MS);
    }
    assert.equal(delay, ANSWERED_RETRY_MAX_MS);
  }
  // The provider recovers: the next retry loads it and clears the error.
  mode = 'ok'; t.mock.timers.tick(ANSWERED_RETRY_MAX_MS); await settle();
  assert.equal(useModels.getState().status, 'ready'); assert.equal(useModels.getState().error, null);
});
