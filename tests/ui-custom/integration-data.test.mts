import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Hono } from 'hono';
import { formatIntegrationCell } from '../../web/src/dashboards/integration/client.ts';
import { dashboardUsers, seedDashboard } from '../fixtures/dashboard.seed.mts';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-integrations-'));
Object.assign(process.env, {
  NODE_ENV: 'test', DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'),
  CLI_PROFILES_DIR: path.join(temp, 'profiles'), SESSION_SECRET: 'integration-test', COMPUTER_PROVIDER: 'local',
  SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', COMPOSIO_API_KEY: '', INKBOX_TUNNEL: '0',
});
await seedDashboard();
const { db } = await import('../../server/src/db.js');
const { IntegrationData } = await import('../../server/src/ui/integration-data.js');
const { createIntegrationApi } = await import('../../server/src/ui/integration-routes.js');
const { SqliteUiConfigService } = await import('../../server/src/ui/service.js');
const { currentRun } = await import('../../server/src/agent/run-scope.js');
const { DEFAULT_CONFIG } = await import('../../server/src/ui-config/schema.js');
const { DEFAULT_INTEGRATION_WIDGET_OPTIONS, integrationWidgetOptionsSchema } = await import('../../server/src/ui-config/integration-widget.js');
after(() => { db.close(); fs.rmSync(temp, { recursive: true, force: true }); });

const [a, b] = dashboardUsers;
const id = 'account-alpha', foreignId = 'account-bravo';
const slug = 'FIXTURE_LIST_RECORDS';
const parameters = {
  type: 'object', properties: { page: { type: 'integer' }, filters: { type: 'object', properties: { stage: { enum: ['open', 'closed'] } } } },
  required: ['page'], additionalProperties: false,
};
const verified = { slug, description: 'List matching records.', readOnly: true, parameters };
const output = {
  response_data: {
    records: Array.from({ length: 105 }, (_, i) => ({
      name: `Record ${i}`, amount: i === 0 ? '4.5' : i === 1 ? 5.5 : i === 104 ? 100 : null,
      oauth_access_token: 'FIXTURE_SECRET', notes: 'Bearer FixtureSecret999',
    })),
    totalCount: 812, nextCursor: 'opaque-next-page',
    privateKey: 'FIXTURE_SECRET', secretUrl: 'https://example.test/raw',
  },
};
const options = {
  ...DEFAULT_INTEGRATION_WIDGET_OPTIONS, connectionId: id, connectionRevision: 12, toolSlug: slug,
  arguments: { page: 1, filters: { stage: 'open' } }, rowsPath: ['response_data', 'records'],
};

function mockProvider() {
  let revision = 12, clock = 1_000_000, active = true;
  let executeResult: () => Promise<unknown> = async () => ({ successful: true, data: output });
  let toolResult: unknown[] = [
    verified, { ...verified, slug: 'FIXTURE_DELETE_RECORDS' }, { ...verified, slug: 'FIXTURE_QUERY_SQL' },
    { ...verified, slug: 'FIXTURE_GET_OTHER', readOnly: false }, { ...verified, slug: 'COMPOSIO_MULTI_EXECUTE_TOOL' },
  ];
  const calls: Array<{ userId: string; name: string; args: Record<string, unknown> }> = [];
  const data = new IntegrationData({
    clock: () => clock,
    connections: async (userId, request) => {
      assert.ok(request?.signal);
      return userId === a.id ? [{
        id, toolkit: 'fixture', status: active ? 'ACTIVE' : 'REVOKED', revision, accountLabel: 'Alpha', connectedAt: null,
        privateValue: 'not public',
      }] : userId === b.id ? [{ id: foreignId, toolkit: 'fixture', status: 'ACTIVE', revision: 1 }] : [];
    },
    execute: async (userId, name, args, execution) => {
      assert.equal(execution?.readOnly, true);
      assert.ok(currentRun()?.signal);
      calls.push({ userId, name, args });
      if (name === 'SWARM_APPS_SEARCH') {
        return { data: { connectionId: args.connectionId, revision: userId === a.id ? revision : 1, tools: toolResult } };
      }
      assert.equal(name, 'SWARM_APPS_EXECUTE');
      assert.equal(args.tool_slug, slug);
      return await executeResult() as Awaited<ReturnType<typeof import('../../server/src/composio.js').executeComposio>>;
    },
  });
  return {
    data, calls, advance: (ms: number) => { clock += ms; }, rotate: () => { revision++; }, revoke: () => { active = false; },
    result: (value: unknown) => { executeResult = async () => value; },
    hold: (fn: () => Promise<unknown>) => { executeResult = fn; },
    tools: (value: unknown[]) => { toolResult = value; },
  };
}

test('discovery exposes owned connections and only attested supported read schemas', async () => {
  const { data, calls } = mockProvider();
  assert.ok(integrationWidgetOptionsSchema.safeParse(DEFAULT_INTEGRATION_WIDGET_OPTIONS).success);
  assert.deepEqual(await data.listConnections(a.id), [{ id, toolkit: 'fixture', revision: 12, label: 'Alpha' }]);
  assert.deepEqual((await data.listConnections(b.id)).map(item => item.id), [foreignId]);
  const found = await data.discover(a.id, { connectionId: id, query: 'list records' });
  assert.equal(found.connection.revision, 12);
  assert.deepEqual(found.tools.map(tool => tool.slug), [slug]);
  assert.deepEqual(found.tools[0].parameters.required, ['page']);
  assert.deepEqual(found.tools[0].parameters.properties?.filters.properties?.stage.enum, ['open', 'closed']);
  await assert.rejects(data.discover(b.id, { connectionId: id }), { status: 404 });
  await assert.rejects(data.preview(a.id, { ...options, connectionId: foreignId }), { status: 404 });
  await assert.rejects(data.preview(a.id, { ...options, connectionRevision: 11 }), { status: 409 });
  assert.equal(calls.length, 1);
});

test('counts report returned rows and projected aggregates stay distinct from a provider total', async () => {
  const { data, calls } = mockProvider();
  const count = await data.preview(a.id, options);
  assert.equal(count.value, 105);
  assert.equal(count.valueBasis, 'returned_count');
  assert.equal(count.partial, true);
  assert.equal(count.pagination, 'detected');
  assert.equal(count.sampledRows, 100);
  assert.deepEqual(count.mapping?.collections[0].fields.map(field => field.path), [['name'], ['amount']]);
  assert.ok(count.mapping?.scalars.some(field => field.path.join('.') === 'response_data.totalCount'));
  assert.doesNotMatch(JSON.stringify(count), /FIXTURE_SECRET|FixtureSecret|opaque-next-page|example\.test/);

  const valuePath = ['amount'];
  for (const [aggregation, value] of [['sum', 10], ['average', 5]] as const) {
    const result = await data.preview(a.id, { ...options, aggregation, valuePath });
    assert.equal(result.valueBasis, 'sample_aggregate');
    assert.equal(result.numericRows, 2);
    assert.equal(result.value, value);
  }
  const total = await data.preview(a.id, { ...options, aggregation: 'value', valuePath: ['response_data', 'totalCount'] });
  assert.equal(total.value, 812);
  assert.equal(total.valueBasis, 'provider_scalar');

  const table = await data.read(a.id, { ...options, display: 'table', columns: [['name'], ['amount'], ['notes']] });
  assert.deepEqual(table.rows[0], ['Record 0', '4.5', null]);
  assert.equal(table.rows.length, 100);
  assert.equal(table.mapping, undefined);
  const chart = await data.read(a.id, { ...options, display: 'chart', labelPath: ['name'], valuePath });
  assert.deepEqual(chart.rows, [['Record 0', 4.5], ['Record 1', 5.5]]);
  assert.ok(calls.filter(call => call.name === 'SWARM_APPS_EXECUTE').every(call =>
    call.userId === a.id && call.args.connectionId === id && call.args.revision === 12 && JSON.stringify(call.args.arguments) === JSON.stringify(options.arguments)));
});

test('concealed field records never expose their payload in preview mappings or saved cells', async () => {
  const provider = mockProvider();
  provider.result({ data: {
    response_data: {
      records: [
        { label: 'Password', value: 'fixture-private-label' },
        { label: 'Extra field', type: 'CONCEALED', payload: { value: 'fixture-private-type' } },
        { label: 'Public value', value: 'visible', detail: { schema: { format: 'password' }, value: 'fixture-private-nested' } },
      ],
      profile: { linkedField: { fieldName: 'OAuth Access Token', value: 'fixture-private-scalar' }, count: 7 },
    },
  } });
  const config = { ...options, display: 'table' as const, columns: [['value'], ['payload', 'value'], ['detail', 'value']] };
  const preview = await provider.data.preview(a.id, config);
  const saved = await provider.data.read(a.id, config);
  for (const result of [preview, saved]) {
    assert.doesNotMatch(JSON.stringify(result), /fixture-private/);
    assert.equal(result.returnedRows, 3);
    assert.deepEqual(result.rows, [[null, null, null], [null, null, null], ['visible', null, null]]);
  }
  assert.deepEqual(preview.mapping?.collections[0].fields.map(field => field.path), [['label'], ['value']]);
  assert.deepEqual(preview.mapping?.scalars, [{ path: ['response_data', 'profile', 'count'], kind: 'number', example: 7 }]);

  const direct = await provider.data.preview(a.id, {
    ...options, aggregation: 'value', valuePath: ['response_data', 'profile', 'linkedField', 'value'],
  });
  assert.equal(direct.mappingRequired, true);
  assert.equal(direct.value, undefined);
});

test('concealed numerics cannot influence aggregates or charts, and false flags preserve data', async () => {
  const provider = mockProvider();
  provider.result({ data: {
    response_data: { records: [
      { name: 'Visible first', value: 10, concealed: false },
      { name: 'Flagged', value: 40000, isSensitive: true },
      { name: 'Write-only', value: 80000, metadata: { schema: { writeOnly: true } } },
      { name: 'Visible second', value: '20' },
    ] },
  } });
  const values = { ...options, valuePath: ['value'] };
  const sum = await provider.data.preview(a.id, { ...values, aggregation: 'sum' });
  assert.equal(sum.value, 30);
  assert.equal(sum.numericRows, 2);
  const chart = await provider.data.read(a.id, { ...values, display: 'chart', labelPath: ['name'] });
  assert.deepEqual(chart.rows, [['Visible first', 10], ['Visible second', 20]]);
  assert.equal(chart.returnedRows, 4);
});

test('large exact provider scalars retain all digits in the widget display', async () => {
  const provider = mockProvider();
  const exact = Number.MAX_SAFE_INTEGER;
  provider.result({ data: { total: exact } });
  const result = await provider.data.read(a.id, { ...options, aggregation: 'value', valuePath: ['total'] });
  assert.equal(result.value, exact);
  assert.equal(formatIntegrationCell(result.value), exact.toLocaleString());
  assert.equal(formatIntegrationCell('900719925474099312345'), '900719925474099312345');
});

test('refuses writes, unsupported metadata, invalid arguments, URLs, credentials, and malformed replies', async () => {
  const provider = mockProvider(), { data, calls } = provider;
  for (const requested of ['FIXTURE_DELETE_RECORDS', 'FIXTURE_QUERY_SQL', 'FIXTURE_GET_OTHER']) {
    await assert.rejects(data.preview(a.id, { ...options, toolSlug: requested }), { status: 422 });
  }
  for (const args of [
    { page: '1' }, { page: 1, filters: { stage: 'unknown' } }, { page: 1, filters: { stage: 'https://example.test' } },
    { page: 1, filters: { credential: 'opaque' } }, { page: 1, user_id: 'someone-else' }, { page: 1, url: 'opaque' },
    { page: 1, filters: { stage: 'x'.repeat(9000) } },
  ]) await assert.rejects(data.preview(a.id, { ...options, arguments: args }), { status: 422 });
  assert.ok(!calls.some(call => call.name === 'SWARM_APPS_EXECUTE'));

  const cycle: Record<string, unknown> = {}; cycle.loop = cycle;
  for (const invalid of [{ successful: false, error: 'secret-provider-error' }, {}, { data: cycle }, { data: 'x'.repeat(1024 * 1024 + 1) }]) {
    provider.result(invalid);
    await assert.rejects(data.preview(a.id, options), error =>
      error instanceof Error && 'status' in error && error.status === 502 && !error.message.includes('secret-provider-error'));
  }
  provider.tools([{ ...verified, parameters: { type: 'object', $ref: 'https://example.test/remote-schema.json' } }]);
  const previousCalls = calls.filter(call => call.name === 'SWARM_APPS_EXECUTE').length;
  await assert.rejects(data.preview(a.id, options), { status: 422 });
  assert.equal(calls.filter(call => call.name === 'SWARM_APPS_EXECUTE').length, previousCalls);
});

test('saved reads age out while revocation and revision are checked even for cached results', async () => {
  const provider = mockProvider(), { data, calls } = provider;
  const first = await data.read(a.id, options);
  provider.advance(14_999);
  assert.deepEqual(await data.read(a.id, options), first);
  assert.equal(calls.filter(call => call.name === 'SWARM_APPS_EXECUTE').length, 1);
  provider.advance(1);
  assert.notEqual((await data.read(a.id, options)).fetchedAt, first.fetchedAt);
  await data.read(a.id, options, { fresh: true });
  assert.equal(calls.filter(call => call.name === 'SWARM_APPS_EXECUTE').length, 3);
  provider.rotate();
  await assert.rejects(data.read(a.id, options), { status: 409 });
  provider.revoke();
  await assert.rejects(data.read(a.id, { ...options, connectionRevision: 13 }), { status: 404 });
  assert.equal(calls.filter(call => call.name === 'SWARM_APPS_EXECUTE').length, 3);
});

test('cancellation reaches the provider and prevents warming the read cache', async () => {
  const provider = mockProvider(), { data, calls } = provider;
  const request = new AbortController();
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let released!: (value: unknown) => void;
  const held = new Promise<unknown>(resolve => { released = resolve; });
  let providerSignal: AbortSignal | undefined;
  provider.hold(() => { providerSignal = currentRun()?.signal; enter(); return held; });
  const pending = data.read(a.id, options, { signal: request.signal });
  await entered;
  request.abort();
  await assert.rejects(pending, { status: 499 });
  assert.equal(providerSignal?.aborted, true);
  released({ data: output });
  provider.result({ data: output });
  await data.read(a.id, options);
  assert.equal(calls.filter(call => call.name === 'SWARM_APPS_EXECUTE').length, 2);
});

test('limits active work per account and rejects ownership changes during a read', async () => {
  const provider = mockProvider(), { data } = provider;
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let finish!: (value: unknown) => void;
  const held = new Promise<unknown>(resolve => { finish = resolve; });
  provider.hold(() => { enter(); return held; });
  const active = Array.from({ length: 6 }, () => data.preview(a.id, options));
  const settled = Promise.allSettled(active);
  await entered;
  await assert.rejects(data.listConnections(a.id), { status: 429 });
  assert.equal((await data.listConnections(b.id))[0].id, foreignId);
  provider.revoke();
  finish({ data: output });
  const replies = await settled;
  assert.ok(replies.every(reply => reply.status === 'rejected' && reply.reason.status === 404));
});

test('saved widget routes use authenticated ownership and compare revisions before and after an app read', async () => {
  const provider = mockProvider();
  const config = new SqliteUiConfigService(db, { flag: () => 'on', clock: () => 0, metrics: () => {} });
  const dashboardId = 'd_appdemo1', widgetId = 'w_appdemo1';
  const doc = structuredClone(DEFAULT_CONFIG);
  doc.dashboards.push({ id: dashboardId, icon: 'briefcase', name: 'App metrics', widgets: [
    { id: widgetId, type: 'integration', span: 4, rows: 2, options },
  ] });
  assert.ok(config.replace(a.id, doc, 0).ok);
  assert.ok(config.replace(b.id, DEFAULT_CONFIG, 0).ok);
  const app = new Hono().route('/api/ui/integrations', createIntegrationApi({ config, data: provider.data }));
  const request = (method: string, endpoint: string, token?: string, body?: unknown) =>
    app.request(`/api/ui/integrations/${endpoint}`, {
      method, headers: { ...(token ? { cookie: `swarm_session=${token}` } : {}), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const input = { dashboardId, widgetId, revision: 1 };
  assert.equal((await request('GET', 'connections')).status, 401);
  assert.equal((await request('GET', `tools?connectionId=${id}`, b.token)).status, 404);
  assert.equal((await request('POST', 'preview', b.token, options)).status, 404);
  assert.equal((await request('POST', 'read', b.token, input)).status, 404);
  assert.equal((await request('POST', 'read', a.token, { ...input, revision: 0 })).status, 409);
  assert.equal((await request('POST', 'read', a.token, { ...input, options })).status, 422);
  assert.equal(provider.calls.length, 0);
  const reply = await request('POST', 'read', a.token, input);
  assert.equal(reply.status, 200);
  assert.match(reply.headers.get('cache-control') ?? '', /\bno-store\b/);
  assert.equal((await reply.json()).value, 105);

  let enter!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  let finish!: (value: unknown) => void;
  const held = new Promise<unknown>(resolve => { finish = resolve; });
  provider.hold(() => { enter(); return held; });
  const pending = request('POST', 'read', a.token, { ...input, fresh: true });
  await started;
  assert.ok(config.patch(a.id, [{ op: 'replace', path: '/theme/mode', value: 'dark' }], 1, 'user').ok);
  finish({ data: output });
  assert.equal((await pending).status, 409);
});
