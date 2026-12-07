// S25 / PAR-56: the native "Connect a plan to start" prompt on iPhone and Mac.
// Server: the visibility rule behind native_connect_prompt (off equals main, log only records, on shows
// while there is no plan or key), the route the apps read, and agreement with the web prompt's signal
// (/api/models access, #366). Scenarios: connect (no plan) and connect-plan (with a plan) seed what the
// iPhone test and the Mac smoke expect, end to end through the demo server. Swift: the copy, the mount
// lines and the Debug-only Mac probe. No network, no keys.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it, mock } from 'node:test';
import Database from 'better-sqlite3';

const root = path.resolve(import.meta.dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'native-connect-prompt-'));
after(() => fs.rmSync(temp, { recursive: true, force: true }));
process.env.SWARM_FLAG_NATIVE_CONNECT_PROMPT = 'off';
Object.assign(process.env, {
  DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), DEV_LOGIN: '1',
  SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', SESSION_SECRET: 'native-connect-prompt-fixture',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '',
  LLM_PROVIDER: 'direct', INKBOX_TUNNEL: '0', CLI_PROFILES_DIR: path.join(temp, 'profiles'),
});
mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request in native connect prompt tests'); });
const { db } = await import('../server/src/db.js');
const { FLAGS, setOverride } = await import('../server/src/lib/flags.js');
const { connectPromptApi, connectPromptDecision, CONNECT_PROMPT_RECHECK_SECONDS } = await import('../server/src/routes-connect-prompt.js');
const { hasModelAccess } = await import('../server/src/lib/llm.js');
const { selectCli } = await import('../server/src/cli/store.js');
const { api } = await import('../server/src/routes.js');
const { modelsApi } = await import('../server/src/routes-models.js');
const { apiErrorHandler } = await import('../server/src/lib/json.js');
const { Hono } = await import('hono');

const app = new Hono().onError(apiErrorHandler).route('/api', api).route('/api', connectPromptApi).route('/api', modelsApi);
const signIn = await app.request('/api/auth/dev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'connect-prompt@example.test', name: 'Test account' }) });
assert.equal(signIn.status, 200);
const userId = (db.prepare('SELECT id FROM users WHERE email=?').get('connect-prompt@example.test') as { id: string }).id;
const cookie = signIn.headers.get('set-cookie')!.split(';')[0];
const read = async (query = '?platform=ios') => {
  const res = await app.request(`/api/native/connect-prompt${query}`, { headers: { cookie } });
  return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() as Record<string, unknown> };
};
const observations = () => db.prepare("SELECT kind, mode, decision, detail FROM gate_observations WHERE flag='native_connect_prompt' ORDER BY created_at, rowid").all() as { kind: string; mode: string; decision: string; detail: string | null }[];
const withKey = (value: boolean) => { process.env.DIRECT_API_KEY = value ? 'fixture' : ''; };

describe('visibility rule', () => {
  it('explicit off is respected', () => {
  });

  it('off never reads access and never shows; log never shows; on shows only without access', () => {
    let reads = 0;
    const access = (value: boolean) => () => { reads++; return value; };
    assert.deepEqual(connectPromptDecision('off', access(false)), { show: false, access: null, record: false });
    assert.equal(reads, 0, 'off must not read model access');
    assert.deepEqual(connectPromptDecision('log', access(false)), { show: false, access: 'none', record: true });
    assert.deepEqual(connectPromptDecision('log', access(true)), { show: false, access: 'ready', record: true });
    assert.deepEqual(connectPromptDecision('on', access(false)), { show: true, access: 'none', record: false });
    assert.deepEqual(connectPromptDecision('on', access(true)), { show: false, access: 'ready', record: false });
  });
});

describe('GET /api/native/connect-prompt', () => {
  it('needs a signed-in session', async () => {
    const res = await app.request('/api/native/connect-prompt');
    assert.equal(res.status, 401);
  });

  it('flag off (the default): show false, no access, nothing recorded', async () => {
    withKey(false);
    const r = await read();
    assert.equal(r.status, 200);
    assert.equal(r.cache, 'no-store');
    assert.deepEqual(r.body, { show: false, mode: 'off', recheckSeconds: CONNECT_PROMPT_RECHECK_SECONDS });
    assert.equal(observations().length, 0);
  });

  it('flag log: still show false, records what it would have decided', async () => {
    setOverride(userId, 'native_connect_prompt', 'log');
    withKey(false);
    assert.deepEqual((await read('?platform=mac')).body, { show: false, mode: 'log', access: 'none', recheckSeconds: 30 });
    withKey(true);
    assert.deepEqual((await read('?platform=evil')).body, { show: false, mode: 'log', access: 'ready', recheckSeconds: 30 });
    const rows = observations();
    assert.deepEqual(rows.map(r => [r.kind, r.mode, r.decision]), [['visibility', 'log', 'would_show'], ['visibility', 'log', 'hide']]);
    assert.deepEqual(rows.map(r => JSON.parse(r.detail!).platform), ['mac', 'unknown']);
    withKey(false);
  });

  it('flag on: shown with no plan and no key, hidden as soon as a plan or a key is connected', async () => {
    setOverride(userId, 'native_connect_prompt', 'on');
    const before = observations().length;
    withKey(false);
    assert.deepEqual((await read()).body, { show: true, mode: 'on', access: 'none', recheckSeconds: 30 });
    selectCli(userId, 'claude');
    assert.deepEqual((await read()).body, { show: false, mode: 'on', access: 'ready', recheckSeconds: 30 });
    selectCli(userId, null);
    withKey(true);
    assert.deepEqual((await read()).body, { show: false, mode: 'on', access: 'ready', recheckSeconds: 30 });
    withKey(false);
    assert.equal((await read()).body.show, true);
    assert.equal(observations().length, before, 'on does not record observations');
  });

  it('agrees with the web connect prompt (#366): /api/models access none exactly when the prompt shows', async () => {
    setOverride(userId, 'native_connect_prompt', 'on');
    for (const key of [false, true]) {
      withKey(key);
      const models = await (await app.request('/api/models', { headers: { cookie } })).json() as { access?: string };
      const native = (await read()).body;
      assert.equal(models.access, key ? 'ready' : 'none');
      assert.equal(native.access, models.access);
      assert.equal(native.show, models.access === 'none');
      assert.equal(hasModelAccess(userId), key);
    }
    withKey(false);
    setOverride(userId, 'native_connect_prompt', null);
  });

  it('uses the selected bot route and refuses another account bot', async () => {
    const { createBot } = await import('../server/src/bots.js');
    const { setBotBilling } = await import('../server/src/agent/binding.js');
    const { botSlug } = await import('../server/src/lib/user-routes.js');
    const selected = createBot(userId, { name: 'Selected model fixture' });
    setOverride(userId, 'native_connect_prompt', 'on');
    setOverride(userId, 'per_bot_binding', 'on');
    selectCli(userId, 'claude'); withKey(false);
    setBotBilling(userId, selected.id, 'api');
    assert.equal((await read()).body.show, false);
    assert.equal((await read('?bot=' + encodeURIComponent(botSlug(selected)))).body.show, true);
    setBotBilling(userId, selected.id, 'plan_claude');
    assert.equal((await read('?bot=' + selected.id)).body.show, false);
    assert.equal((await read('?bot=bot_unowned')).status, 404);
    selectCli(userId, null);
    setOverride(userId, 'native_connect_prompt', null);
    setOverride(userId, 'per_bot_binding', null);
  });

  it('mounting it at /api adds no middleware to other routes', async () => {
    const other = new Hono();
    other.get('/public-check', c => c.json({ ok: true }));
    const mounted = new Hono().route('/api', connectPromptApi).route('/api', other);
    assert.equal((await mounted.request('/api/public-check')).status, 200);
    assert.equal((await mounted.request('/api/native/connect-prompt')).status, 401);
  });

  it('the tenant app mounts it with one line', () => {
    const app = fs.readFileSync(path.join(root, 'server/src/tenant-app.ts'), 'utf8');
    assert.equal(app.match(/routes-connect-prompt/g)?.length, 1);
    assert.match(app, /^app\.route\('\/api', \(await import\('\.\/routes-connect-prompt\.js'\)\)\.connectPromptApi\);$/m);
  });
});

const seedEnv = (dir: string) => ({ PATH: process.env.PATH, HOME: dir, NODE_ENV: 'test', SESSION_SECRET: 'native-connect-prompt-seed', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(dir, 'app.db'), FILES_DIR: path.join(dir, 'files'), CLI_PROFILES_DIR: path.join(dir, 'profiles'), PHONE_QA_FIXTURE_FILE: path.join(dir, 'fixture.json') });

describe('parity scenarios connect and connect-plan', () => {
  for (const [name, plan, expect] of [
    ['connect', false, ['Planner', 'Native connect prompt: hidden', 'Connect a plan to start chatting', 'Can you help me plan my week?']],
    ['connect-plan', true, ['Your week is planned on your Claude plan.', 'Native connect prompt: hidden']],
  ] as const) {
    it(`${name} seeds one account with the flag on for it only${plan ? ' and a Claude plan' : ' and no plan'}`, () => {
      const dir = fs.mkdtempSync(path.join(temp, `${name}-`));
      execFileSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/parity-scenarios/seed.mts', name], { cwd: root, env: seedEnv(dir), stdio: 'pipe' });
      const fixture = JSON.parse(fs.readFileSync(path.join(dir, 'fixture.json'), 'utf8'));
      assert.equal(fixture.scenario, name);
      assert.match(fixture.fragment, /^bot\/planner/);
      assert.deepEqual(fixture.expect, expect);
      const seeded = new Database(path.join(dir, 'app.db'), { readonly: true });
      try {
        assert.equal((seeded.prepare('SELECT COUNT(*) n FROM users').get() as { n: number }).n, 1);
        assert.deepEqual(seeded.prepare('SELECT user_id, flag, mode FROM feature_overrides').all(), [{ user_id: fixture.userId, flag: 'native_connect_prompt', mode: 'on' }]);
        assert.deepEqual(seeded.prepare('SELECT provider FROM cli_preferences WHERE user_id=?').all(fixture.userId), plan ? [{ provider: 'claude' }] : []);
      } finally { seeded.close(); }
    });
  }

  it('lists both for web, ios and mac', () => {
    const list = (platform: string) => execFileSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/parity-scenarios/seed.mts', '--list', platform], { cwd: root, encoding: 'utf8' }).split('\n');
    for (const platform of ['web', 'ios', 'mac']) for (const name of ['connect', 'connect-plan']) assert.ok(list(platform).includes(name), `${name} on ${platform}`);
  });
});

async function freePort() { const s = net.createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r())); const p = (s.address() as net.AddressInfo).port; await new Promise(r => s.close(r)); return p; }

/** GET with node:http (global fetch is mocked in this file so nothing reaches the network). */
function httpGet(url: string, cookie?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, { headers: cookie ? { cookie } : {} }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    }).on('error', reject);
  });
}

describe('demo server, end to end', { skip: !fs.existsSync(path.join(root, 'web/dist/index.html')) && 'build the web app first (npm run build -w web)' }, () => {
  for (const [name, expected] of [
    ['connect', { show: true, mode: 'on', access: 'none', recheckSeconds: 30 }],
    ['connect-plan', { show: false, mode: 'on', access: 'ready', recheckSeconds: 30 }],
    ['smoke', { show: false, mode: 'off', recheckSeconds: 30 }],
  ] as const) {
    it(`${name}: the apps read ${JSON.stringify(expected)}`, async () => {
      const dir = fs.mkdtempSync(path.join(temp, `server-${name}-`)), info = path.join(dir, 'info.json'), logs: string[] = [];
      const child = spawn(process.execPath, ['scripts/apple-screenshot-server.mjs', '--port', String(await freePort()), '--info', info, '--scenario', name], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const s of [child.stdout!, child.stderr!]) s.on('data', d => logs.push(String(d)));
      try {
        for (let i = 0; i < 1200 && !fs.existsSync(info) && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 100));
        assert.ok(fs.existsSync(info), logs.join('').slice(-3000));
        const value = JSON.parse(fs.readFileSync(info, 'utf8'));
        const signedIn = await httpGet(`${value.base}/api/native/connect-prompt?platform=ios`, `swarm_session=${value.session}`);
        assert.equal(signedIn.status, 200);
        assert.deepEqual(JSON.parse(signedIn.body), expected);
        assert.equal((await httpGet(`${value.base}/api/native/connect-prompt`)).status, 401);
        const catalog = JSON.parse((await httpGet(`${value.base}/api/models`, `swarm_session=${value.session}`)).body);
        if (name === 'connect-plan') {
          assert.equal(catalog.billing, 'plan');
          assert.equal(catalog.error, undefined);
          assert.ok(catalog.models?.length, 'native fixture must expose a usable test model');
        } else assert.equal(catalog.access, 'none');
      } finally {
        if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); }
      }
    });
  }
});

describe('Apple apps', () => {
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  const visibility = read('apple/Swarm/ConnectPromptVisibility.swift');
  const view = read('apple/Swarm/ConnectPromptView.swift');

  it('use the exact PAR-56 copy, with no dashes', () => {
    for (const text of ['"Connect a plan to start"',
      '"Swarm runs on your Claude or Codex plan. Link a Mac that has it, or sign in with Swarm cloud."', '"Link a Mac"', '"Log in to cloud"',
      '"Sign in to Claude or Codex on this Mac to use your plan."', '"Sign in to Claude"', '"Sign in to Codex"']) {
      assert.ok(visibility.includes(text), text);
    }
    for (const file of [visibility, view, read('apple/SwarmUITests/ConnectPromptParityUITests.swift')]) assert.doesNotMatch(file, /[–—]/);
  });

  it('read the same route the server serves, and recheck every 30 seconds', () => {
    assert.match(visibility, /static let path = "\/api\/native\/connect-prompt"/);
    assert.match(visibility, /static let defaultRecheck: TimeInterval = 30/);
    assert.equal(CONNECT_PROMPT_RECHECK_SECONDS, 30);
  });

  it('mount with one line on iOS and one on the Mac', () => {
    assert.equal(read('apple/Swarm/iOS/IOSShell.swift').match(/\.modifier\(ConnectPromptMount\(model: model\)\)/g)?.length, 1);
    assert.equal(read('apple/Swarm/MacControlView.swift').match(/ConnectPromptMacHost\.shared\.install\(on: webView, address: address\)/g)?.length, 1);
    for (const file of ['apple/Swarm/SwarmApp.swift', 'apple/Swarm/AppModel.swift']) assert.doesNotMatch(read(file), /ConnectPrompt/, file);
  });

  it('keep the Mac parity probe in Debug builds only, without the parity hook strings', () => {
    const probe = view.slice(view.indexOf('private func probe()'));
    assert.match(probe, /^private func probe\(\) \{\n\s*#if DEBUG\n[\s\S]*?swarm-native-connect-probe[\s\S]*?#endif\n\s*\}/);
    assert.equal(view.match(/swarm-native-connect-probe/g)?.length, 2);
    assert.equal(view.match(/Native connect prompt: /g)?.length, 1);
    assert.doesNotMatch(view, /MacParityLaunch|parity-server|parity-result|SwarmParity|SwarmUITest/);
  });

  it('compile the visibility rule into both unit test targets', () => {
    const project = read('apple/project.yml');
    assert.equal(project.match(/Swarm\/ConnectPromptVisibility\.swift/g)?.length, 2);
    assert.doesNotMatch(project, /Swarm\/ConnectPromptView\.swift/);
    assert.doesNotMatch(visibility, /^import (SwiftUI|WebKit|UIKit|AppKit)/m);
  });
});

// Execute the exact JavaScript used by WKWebView, including its early ownership return.
describe('native/web model-access ownership', () => {
  const source = fs.readFileSync(path.join(root, 'apple/Swarm/ConnectPromptVisibility.swift'), 'utf8');
  const script = source.match(/static let checkScript = """([\s\S]*?)"""/)![1];
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const check = new AsyncFunction('document', 'location', 'fetch', 'path', 'platform', script);

  it('web owns loading, missing and ready states without duplicate native requests', async () => {
    let requests = 0;
    const fetch = async () => { requests++; throw new Error('native request must not run'); };
    for (const state of ['loading', 'none', 'ready']) {
      const document = { querySelector: (selector: string) => selector.startsWith('meta[') ? { state } : null };
      for (const hash of ['#bot/first', '#bot/second', '#settings/subscriptions', '#bot/first']) {
        const result = JSON.parse(await check(document, { hash }, fetch, '/api/native/connect-prompt', 'ios'));
        assert.deepEqual(result, { show: false, owner: 'web' });
        assert.equal(result.access, undefined, 'ownership never implies usable access');
      }
    }
    assert.equal(requests, 0);
  });

  it('also suppresses the fallback over an existing unmarked web card', async () => {
    const document = { querySelector: (selector: string) => selector.includes('data-testid') ? {} : null };
    assert.deepEqual(JSON.parse(await check(document, { hash: '#bot/first' }, () => assert.fail('duplicate request'), '', 'mac')),
      { show: false, owner: 'web' });
  });

  it('legacy native-owned surfaces make one session-scoped selected-bot request', async () => {
    const calls: unknown[] = [];
    const fetch = async (...args: unknown[]) => { calls.push(args); return { ok: true, text: async () => '{"show":true,"access":"none"}' }; };
    const result = await check({ querySelector: () => null }, { hash: '#bot/selected%20bot' }, fetch, '/api/native/connect-prompt', 'ios');
    assert.deepEqual(JSON.parse(result), { show: true, access: 'none' });
    assert.deepEqual(calls, [['/api/native/connect-prompt?platform=ios&bot=selected%20bot', { credentials: 'include', cache: 'no-store' }]]);
    assert.equal(await check({ querySelector: () => null }, { hash: '#bot/selected' }, async () => ({ ok: false }), '', 'ios'), '');
  });
});
