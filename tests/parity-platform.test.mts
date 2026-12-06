// Parity platform harness (PAR-60): scenario registry, scenario seeding, the demo server's
// --scenario mode (and its unchanged default), the web check failing on a missing text, and the
// shell pieces a later slice relies on. No network, no keys.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import { checkResult, HARNESS_FILES, loadScenario, loadScenarios, scenarioDir, scenarioNames, scenariosFor } from './fixtures/parity-scenarios/registry.mts';

const root = path.resolve(import.meta.dirname, '..');
const temps: string[] = [];
const tempDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-parity-platform-')); temps.push(d); return d; };
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });
async function freePort() { const s = net.createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', () => r())); const p = (s.address() as net.AddressInfo).port; await new Promise(r => s.close(r)); return p; }
const seedEnv = (dir: string) => ({ PATH: process.env.PATH, HOME: dir, NODE_ENV: 'test', SESSION_SECRET: 'parity-platform-test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
  DB_PATH: path.join(dir, 'app.db'), FILES_DIR: path.join(dir, 'files'), CLI_PROFILES_DIR: path.join(dir, 'profiles'), PHONE_QA_FIXTURE_FILE: path.join(dir, 'fixture.json') });

/** Runs the demo server until its info file appears, returns the info, then stops it. */
async function serverInfo(extra: string[]) {
  const dir = tempDir(), info = path.join(dir, 'info.json'), logs: string[] = [];
  const child = spawn(process.execPath, ['scripts/apple-screenshot-server.mjs', '--port', String(await freePort()), '--info', info, ...extra], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [child.stdout!, child.stderr!]) s.on('data', d => logs.push(String(d)));
  for (let i = 0; i < 1200 && !fs.existsSync(info) && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 100));
  const exists = fs.existsSync(info);
  const value = exists ? JSON.parse(fs.readFileSync(info, 'utf8')) : null;
  if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); }
  return { value, code: child.exitCode, logs: logs.join('') };
}

describe('scenario registry', () => {
  it('finds scenario files by name, without a central list', async () => {
    assert.ok(scenarioNames().includes('smoke'));
    for (const file of HARNESS_FILES) assert.ok(!scenarioNames().includes(file.replace(/\.mts$/, '')));
    const all = await loadScenarios();
    assert.deepEqual(all.map(s => s.name), scenarioNames());
    for (const platform of ['web', 'mac'] as const) assert.ok((await scenariosFor(platform)).includes('smoke'), platform);
    // A scenario without platforms runs on all three; slices may add scenarios limited to some.
    for (const platform of ['web', 'ios', 'mac'] as const) {
      const listed = await scenariosFor(platform);
      for (const s of all) assert.equal(listed.includes(s.name), (s.platforms ?? ['web', 'ios', 'mac']).includes(platform), `${s.name} on ${platform}`);
    }
    assert.ok((await scenariosFor('ios')).includes('smoke'));
  });

  it('a new file in the directory registers itself, and bad files are rejected with a reason', async () => {
    const dir = tempDir();
    // The harness and the smoke scenario only: slices add their own scenario files beside them.
    for (const f of fs.readdirSync(scenarioDir).filter(f => HARNESS_FILES.has(f) || f === 'smoke.mts' || !f.endsWith('.mts'))) fs.copyFileSync(path.join(scenarioDir, f), path.join(dir, f));
    fs.writeFileSync(path.join(dir, 'web-only.mts'), "export default { name: 'web-only', platforms: ['web'], async seed() { return { expect: ['x'] }; } };\n");
    fs.writeFileSync(path.join(dir, 'misnamed.mts'), "export default { name: 'other', async seed() { return { expect: ['x'] }; } };\n");
    fs.writeFileSync(path.join(dir, '_draft.mts'), 'throw new Error("not loaded");\n');
    assert.deepEqual(scenarioNames(dir), ['misnamed', 'smoke', 'web-only']);
    assert.equal((await loadScenario('web-only', dir)).name, 'web-only');
    await assert.rejects(loadScenario('misnamed', dir), /name must be "misnamed"/);
    await assert.rejects(loadScenario('missing', dir), /Unknown parity scenario "missing"/);
    await assert.rejects(loadScenario('../smoke', dir), /Unknown parity scenario/);
    fs.rmSync(path.join(dir, 'misnamed.mts'));
    assert.deepEqual(await scenariosFor('mac', dir), ['smoke']);
    assert.deepEqual(await scenariosFor('web', dir), ['smoke', 'web-only']);
  });

  it('validates seed results', () => {
    assert.deepEqual(checkResult('x', { fragment: '#bot/a~1', expect: [' Hi '] }), { fragment: 'bot/a~1', expect: ['Hi'] });
    assert.deepEqual(checkResult('x', { expect: ['Hi'] }), { fragment: '', expect: ['Hi'] });
    assert.throws(() => checkResult('x', { expect: [] }), /non-empty list/);
    assert.throws(() => checkResult('x', { expect: [''] }), /non-empty list/);
    assert.throws(() => checkResult('x', { fragment: 'a b', expect: ['Hi'] }), /must not contain spaces/);
  });

  it('validates web-specific expectations instead of silently ignoring malformed checks', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'web-invalid.mts');
    fs.writeFileSync(file, "export default { name: 'web-invalid', web: { expect: ['Ready'], absent: [''] }, async seed() { return { expect: ['Native'] }; } };\n");
    await assert.rejects(loadScenario('web-invalid', dir), /web.absent must list non-empty texts/);
  });
});

describe('scenario seeding', () => {
  it('smoke seeds one signed-in user with one bot and one chat, and names what to expect', () => {
    const dir = tempDir();
    execFileSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/parity-scenarios/seed.mts', 'smoke'], { cwd: root, env: seedEnv(dir), stdio: 'pipe' });
    const fixture = JSON.parse(fs.readFileSync(path.join(dir, 'fixture.json'), 'utf8'));
    assert.equal(fixture.scenario, 'smoke');
    assert.match(fixture.session, /^[A-Za-z0-9_-]{1,128}$/);
    assert.match(fixture.fragment, /^bot\/smoke-bot/);
    assert.deepEqual(fixture.expect, ['Smoke Bot', 'The parity harness is working on this screen.']);
    const db: any = new Database(path.join(dir, 'app.db'), { readonly: true });
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM users').get().n, 1);
      assert.deepEqual(db.prepare('SELECT name FROM bots WHERE user_id=?').all(fixture.userId).map((r: any) => r.name), ['Smoke Bot']);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM auth_sessions WHERE user_id=?').get(fixture.userId).n, 1);
    } finally { db.close(); }
  });

  it('refuses an unknown scenario and seeding without a throwaway database', () => {
    const dir = tempDir();
    const unknown = spawnSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/parity-scenarios/seed.mts', 'no-such-scenario'], { cwd: root, env: seedEnv(dir), encoding: 'utf8' });
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /Unknown parity scenario "no-such-scenario"/);
    const { DB_PATH, ...noDb } = seedEnv(dir);
    void DB_PATH;
    const refused = spawnSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/parity-scenarios/seed.mts', 'smoke'], { cwd: root, env: noDb, encoding: 'utf8' });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /set DB_PATH/);
  });

  it('lists the scenarios each platform check runs', () => {
    const out = execFileSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/parity-scenarios/seed.mts', '--list', 'ios'], { cwd: root, encoding: 'utf8' });
    assert.ok(out.split('\n').includes('smoke'));
  });
});

describe('demo server', { skip: !fs.existsSync(path.join(root, 'web/dist/index.html')) && 'build the web app first (npm run build -w web)' }, () => {
  it('--scenario writes base, session, scenario, fragment and expect', async () => {
    const { value, logs } = await serverInfo(['--scenario', 'smoke']);
    assert.ok(value, logs.slice(-3000));
    assert.deepEqual(Object.keys(value).sort(), ['base', 'expect', 'fragment', 'scenario', 'session']);
    assert.match(value.base, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(value.scenario, 'smoke');
    assert.deepEqual(value.expect, ['Smoke Bot', 'The parity harness is working on this screen.']);
  });

  it('without --scenario it writes the screenshot info exactly as before', async () => {
    const { value, logs } = await serverInfo([]);
    assert.ok(value, logs.slice(-3000));
    assert.deepEqual(Object.keys(value), ['base', 'session', 'chat', 'toolChat']);
    assert.equal(value.session, 'ios-demo-session');
    assert.match(value.chat, /^bot\/coordinator/);
    assert.match(value.toolChat, /^bot\/research/);
  });

  it('rejects a scenario name that is not a file in the scenarios directory', async () => {
    for (const name of ['nope', '../ios-screenshots.seed']) {
      const { value, code, logs } = await serverInfo(['--scenario', name]);
      assert.equal(value, null);
      assert.notEqual(code, 0);
      assert.match(logs, /No parity scenario|takes a scenario name/);
    }
  });

  it('the web check fails, naming the text, when an expected text is not on the page', { skip: !fs.existsSync(process.env.CHROME_PATH || '/usr/bin/google-chrome') && 'no Chrome' }, () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tests/parity-platform-web.mjs', '--scenario', 'smoke', '--view', '390-light', '--also-expect', 'Text that is not on this page'],
      { cwd: root, encoding: 'utf8', timeout: 300_000 });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /smoke-390-light: not visible: "Text that is not on this page"/);
    assert.doesNotMatch(run.stderr, /"Smoke Bot"/);
  });

  it('the web check fails when a forbidden text is visible', { skip: !fs.existsSync(process.env.CHROME_PATH || '/usr/bin/google-chrome') && 'no Chrome' }, () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'tests/parity-platform-web.mjs', '--scenario', 'connect', '--view', '390-light', '--also-absent', 'Connect a plan to start chatting'],
      { cwd: root, encoding: 'utf8', timeout: 300_000 });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /connect-390-light: unexpectedly visible: "Connect a plan to start chatting"/);
    assert.doesNotMatch(run.stderr, /not visible:/, 'web expectations replace the native probe texts');
  });
});

describe('platform hooks stay Debug only', () => {
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  it('the Mac hook compiles only in Debug macOS builds and is called only there', () => {
    const hook = read('apple/Swarm/MacParityLaunch.swift');
    assert.match(hook, /^#if DEBUG && os\(macOS\)\n/);
    assert.match(hook, /\n#endif\n$/);
    const app = read('apple/Swarm/SwarmApp.swift');
    assert.match(app, /#if DEBUG && os\(macOS\)\n[^#]*MacParityLaunch\.run\(model: model\) \}\n\s*#endif/);
    assert.equal(app.match(/MacParityLaunch/g)?.length, 1);
  });

  it('the iPhone launch option stays inside the Debug-only UI test file', () => {
    const launch = read('apple/Swarm/iOS/UITestLaunch.swift');
    assert.match(launch, /^#if DEBUG && os\(iOS\)\n/);
    assert.match(launch, /SwarmParityScenario/);
    for (const file of fs.readdirSync(path.join(root, 'apple/Swarm'), { recursive: true }) as string[]) {
      if (!file.endsWith('.swift') || file.endsWith('UITestLaunch.swift')) continue;
      assert.doesNotMatch(read(path.join('apple/Swarm', file)), /SwarmParityScenario/, file);
    }
  });

  it('the workflows check the Release binaries for the hooks', () => {
    assert.match(read('.github/workflows/ios-ci.yml'), /grep -qE 'SwarmUITest\|SwarmParity'/);
    assert.match(read('.github/workflows/mac-build.yml'), /unsigned-build\.sh parity-absent/);
    assert.match(read('scripts/mac-release/unsigned-build.sh'), /parity-smoke\)/);
  });
});
