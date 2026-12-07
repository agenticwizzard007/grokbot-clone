import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test, type TestContext } from 'node:test';
import ts from 'typescript';
import { forwardedFlags } from '../server/src/lib/flag-env.js';
import { DockerTenants } from '../server/src/platform/docker-tenants.js';
import { FakeFly } from './fixtures/fly-tenants.mts';
import { fakeDocker, image } from './fixtures/docker-engine.mts';

const tenant = 'usr_flag_transport_test', region = 'iad';
import { ACTIVATION_FLAG_NAMES, flagEnvironmentName } from '../server/src/lib/flag-metadata.js';
const names = ACTIVATION_FLAG_NAMES.map(flagEnvironmentName);
const credentials = Object.fromEntries(['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'FLY_API_TOKEN',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'COMPOSIO_API_KEY', 'COMPOSIO_WEBHOOK_SECRET',
  'GOOGLE_CLIENT_SECRET', 'APPLE_PRIVATE_KEY', 'PLATFORM_PRIVATE_KEY', 'SESSION_SECRET']
  .map(name => [name, `fixture-private-${name}`]));
const invalid = { SWARM_FLAG_INVALID: 'fixture-secret', SWARM_FLAG_EMPTY: '', SWARM_FLAG_BOOL: 'true',
  SWARM_FLAG_UPPER: 'ON', SWARM_FLAG_SPACED: ' on ', SWARM_FLAG_INJECT: 'on\nDATABASE_URL=fixture-secret',
  SWARM_FLAG_: 'on', SWARM_FLAG_lower: 'on', 'SWARM_FLAG_BAD=KEY': 'on',
  'SWARM_FLAG_NEWLINE\n': 'on', 'SWARM_FLAG_CR\r': 'on', NOT_SWARM_FLAG_TEST: 'on' };

function environment(t: TestContext, flags: Record<string, string>) {
  const values = { ...credentials, ...invalid, PLATFORM_URL: 'https://platform.fixture.invalid',
    COMPOSIO_GATEWAY_URL: 'https://gateway.fixture.invalid', ...flags };
  const keys = new Set([...Object.keys(values), ...Object.keys(process.env).filter(k => k.startsWith('SWARM_FLAG_'))]);
  const previous = Object.fromEntries([...keys].map(k => [k, process.env[k]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, values);
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
}

function onlyFlags(env: Record<string, string>) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('SWARM_FLAG_')));
}

function noParentCredentials(env: Record<string, string>, host = false) {
  for (const key of Object.keys(credentials)) {
    if (host && key === 'SESSION_SECRET') assert.equal(env[key], 'fixture-tenant-session');
    else assert.equal(Object.hasOwn(env, key), false, `${key} must not cross the boundary`);
  }
  assert.equal(Object.values(env).some(value => value.includes('fixture-private-')), false);
}

async function createFly(driver: FakeFly) {
  const { app } = await driver.ensureApp(tenant), volume = await driver.ensureVolume(app, tenant, region);
  const machine = await driver.ensureMachine(app, tenant, volume.id, image, region, '1');
  return { app, volume, machine };
}

// Execute the host's actual app-env write and Docker launch block with local I/O doubles.
// This catches a missing forwarding call in host.ts, not just a correct selector in isolation.
async function nestedAppEnvironment() {
  const source = fs.readFileSync(new URL('../server/src/runtime/host.ts', import.meta.url), 'utf8');
  const start = source.indexOf('const appEnv='), end = source.indexOf("await exec('docker',[...basic,'--name=swarm-desktop'", start);
  assert.ok(start >= 0 && end > start, 'host app launch block must be exercised');
  const code = ts.transpileModule(`(async()=>{${source.slice(start, end)}})()`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const files = new Map<string, string>(), launches: string[][] = [];
  await vm.runInNewContext(code, { process, forwardedFlags, tenant, volume: 'fixture-volume', generation: '1',
    collectMeter: false, basic: [], environmentRoot: '/data', release: { appImage: image },
    fs: {
      readFile: async (file: string) => { assert.equal(file, '/run/swarm/session-secret'); return 'fixture-tenant-session'; },
      writeFile: async (file: string, content: string, options: { mode: number }) => {
        assert.equal(options.mode, 0o600); files.set(file, content);
      },
    },
    exec: async (command: string, args: string[]) => { assert.equal(command, 'docker'); launches.push(args); },
  });
  assert.equal(launches.length, 1);
  assert.ok(launches[0].includes('--name=swarm-app'));
  const envFile = launches[0].find(arg => arg.startsWith('--env-file='))!.slice('--env-file='.length);
  assert.ok(files.has(envFile), 'Docker must consume the environment file written by the host');
  return Object.fromEntries(files.get(envFile)!.split('\n').map(line => {
    const n = line.indexOf('='); return [line.slice(0, n), line.slice(n + 1)];
  }));
}

test('flag transport accepts only explicit modes and excludes credentials and malformed entries', () => {
  assert.ok(names.length >= 28, 'cover all feature flags plus BOOT');
  const valid = { SWARM_FLAG_TURN_RETRY: 'off', SWARM_FLAG_BOT_WAITS: 'log',
    SWARM_FLAG_STOP_GATES_UNVERIFIED_CLAIM: 'on' };
  assert.deepEqual(forwardedFlags({ ...credentials, ...invalid, ...valid }), valid);
  assert.deepEqual(forwardedFlags({}), {});
  assert.deepEqual(forwardedFlags({ FLY_API_TOKEN: 'on', DATABASE_URL: 'off', COMPOSIO_API_KEY: 'log' }), {});
});

for (const mode of [undefined, 'off', 'log', 'on'] as const) {
  test(`Fly preserves every ${mode ?? 'unset'} flag without parent credentials`, async t => {
    const flags = mode === undefined ? {} : Object.fromEntries(names.map(name => [name, mode]));
    environment(t, flags);
    const { machine } = await createFly(new FakeFly());
    assert.deepEqual(onlyFlags(machine.config.env), flags);
    noParentCredentials(machine.config.env);
  });
  test(`nested app preserves every ${mode ?? 'unset'} flag without parent credentials`, async t => {
    const flags = mode === undefined ? {} : Object.fromEntries(names.map(name => [name, mode]));
    environment(t, flags);
    const appEnv = await nestedAppEnvironment();
    assert.deepEqual(onlyFlags(appEnv), flags);
    assert.equal(appEnv.SWARM_APP_IMAGE, image, 'nested operator must see its pinned application image');
    noParentCredentials(appEnv, true);
  });
}

test('existing Fly machines keep their environment until an explicit replacement', async t => {
  environment(t, { SWARM_FLAG_TURN_RETRY: 'off' });
  const driver = new FakeFly(), { app, volume, machine } = await createFly(driver);
  const before = structuredClone(machine.config), writes = driver.calls.filter(c => c.method !== 'GET').length;
  process.env.SWARM_FLAG_TURN_RETRY = 'on';
  const current = await driver.ensureMachine(app, tenant, volume.id, image, region, '1');
  assert.deepEqual(current.config, before);
  assert.equal(driver.calls.filter(c => c.method !== 'GET').length, writes);
});

test('Docker forwards all flag modes and rejects malformed or credential entries on inspection', async t => {
  const modes = ['off', 'log', 'on'];
  const flags = Object.fromEntries(names.map((name, i) => [name, modes[i % modes.length]]));
  environment(t, flags);
  const engine = await fakeDocker(); t.after(() => engine.close());
  const driver = new DockerTenants(engine.host), { app } = await driver.ensureApp(tenant);
  const volume = await driver.ensureVolume(app, tenant, region);
  const machine = await driver.ensureMachine(app, tenant, volume.id, image, region, '1');
  assert.deepEqual(onlyFlags(machine.config.env), flags); noParentCredentials(machine.config.env);
  const raw = engine.containers.get(machine.id), original = [...raw.Config.Env];
  for (const entry of ['SWARM_FLAG_NEW=on', 'SWARM_FLAG_STOP_GATES_UNVERIFIED_CLAIM=log']) {
    raw.Config.Env = [...original, entry];
    await driver.machine(app, tenant, machine.id);
  }
  for (const entry of ['SWARM_FLAG_NEW=secret', 'SWARM_FLAG_NEW=on\nDATABASE_URL=secret',
    'SWARM_FLAG_NEW=', 'SWARM_FLAG_=on', 'SWARM_FLAG_lower=on', 'SWARM_FLAG_NEWLINE\n=on', 'DATABASE_URL=on',
    `SWARM_FLAG_TURN_RETRY=${flags.SWARM_FLAG_TURN_RETRY}`]) {
    raw.Config.Env = [...original, entry];
    await assert.rejects(driver.machine(app, tenant, machine.id), /Unsafe Docker tenant environment/);
  }
});

for (const mode of ['on', 'off'] as const) {
  test(`narrow product gates survive Fly, Docker and nested app transport (${mode})`, async t => {
    const gates = { UI_CUSTOMIZATION: mode, UI_ADAPT: mode, UI_AGENT_WIDGETS: mode, HANDOFFS_DISABLED: mode === 'on' ? '0' : '1' };
    environment(t, { ...gates, SWARM_NO_SCHEDULER: '1', APNS_KEY_P8: 'fixture-not-forwarded' });
    const fly = (await createFly(new FakeFly())).machine.config.env;
    const nested = await nestedAppEnvironment();
    const engine = await fakeDocker(); t.after(() => engine.close());
    const driver = new DockerTenants(engine.host), { app } = await driver.ensureApp(tenant);
    const volume = await driver.ensureVolume(app, tenant, region);
    const docker = (await driver.ensureMachine(app, tenant, volume.id, image, region, '1')).config.env;
    for (const env of [fly, nested, docker]) {
      for (const [key, value] of Object.entries(gates)) assert.equal(env[key], value);
      for (const key of ['SWARM_NO_SCHEDULER', 'APNS_KEY_P8']) assert.equal(Object.hasOwn(env, key), false);
    }
  });
}
test('product forwarding rejects unrecognized modes and similarly named credentials', () => {
  assert.deepEqual(forwardedFlags({ UI_CUSTOMIZATION: 'secret', UI_ADAPT: 'staff', UI_AGENT_WIDGETS: 'true', HANDOFFS_DISABLED: 'on', UI_ADAPT_STAFF_IDS: 'private', UI_CUSTOMIZATION_SECRET: 'on' }), {});
});
