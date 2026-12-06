// S26 (PAR-50, PAR-61): the iOS verification suite's wiring, checked on any machine (the XCUITests themselves run on
// the iPhone 16 simulator in .github/workflows/ios-ci.yml, job "parity").
//   1. Every section 16.2 row has its XCUITest, named as in 16.5, in a ParityUITestCase subclass whose scenario the
//      iOS loop runs (platforms include 'ios').
//   2. The steer-touch scenario gives that test a running turn: a stand-in computer bridge with the scenario's demo
//      token holds the generation, and Steer and Queue reach the running turn. Needs a web build for the demo server.
//   npm run test:ios-verification
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { loadScenario, scenariosFor } from './fixtures/parity-scenarios/registry.mts';
import { BRIDGE_TOKEN } from './fixtures/parity-scenarios/steer-touch.mts';

const root = path.resolve(import.meta.dirname, '..');
const uiTests = path.join(root, 'apple/SwarmUITests');

/** Section 16.2 rows, by their 16.5 iOS test name, and the scenario each runs against. */
const ROWS: [test: string, scenario: string][] = [
  ['testLimitNoticeShowsResetAndContinue', 'limit'],
  ['testSteerAndQueueOnTouch', 'steer-touch'],
  ['testFollowUpsListAndCancel', 'waits'],
  ['testRunStripAndRunView', 'strip'],
  ['testJobNoteAppears', 'jobs'],
  ['testConnectPromptWithoutPlan', 'connect'],
  ['testNeedsYouNotificationOpensCard', 'notify'],
  ['testPerBotPlanChoice', 'plan'],
];

/** Each ParityUITestCase subclass in apple/SwarmUITests: its scenario and its test methods. */
function subclasses() {
  const found: { file: string; name: string; scenario: string; tests: string[] }[] = [];
  for (const file of fs.readdirSync(uiTests).filter(f => f.endsWith('.swift'))) {
    const source = fs.readFileSync(path.join(uiTests, file), 'utf8');
    const parts = source.split(/(?=^(?:final )?class \w+: ParityUITestCase)/m).slice(1);
    for (const part of parts) {
      const name = /class (\w+):/.exec(part)![1];
      const scenario = /override var scenario: String \{ "([a-z0-9-]+)" \}/.exec(part)?.[1] ?? '';
      const tests = [...part.matchAll(/func (test\w+)\(\)/g)].map(m => m[1]);
      found.push({ file, name, scenario, tests });
    }
  }
  return found;
}

describe('iOS verification suite (16.2 rows)', () => {
  it('has one XCUITest per row, named as in 16.5, on a scenario the iOS loop runs', async () => {
    const classes = subclasses();
    const ios = await scenariosFor('ios');
    for (const [test, scenario] of ROWS) {
      const owners = classes.filter(c => c.tests.includes(test));
      assert.equal(owners.length, 1, `${test}: exactly one ParityUITestCase subclass defines it (found ${owners.map(o => o.name).join(', ') || 'none'})`);
      assert.equal(owners[0].scenario, scenario, `${test} runs against ${scenario}`);
      assert.ok(ios.includes(scenario), `scenario ${scenario} lists ios in its platforms`);
    }
  });

  it('every iOS scenario has a ParityUITestCase subclass (the CI loop fails a scenario with no passing test)', async () => {
    const covered = new Set(subclasses().map(c => c.scenario));
    for (const scenario of await scenariosFor('ios')) assert.ok(covered.has(scenario), `no iOS test for scenario ${scenario}`);
  });

  it('steer-touch is the steer chat plus a bridge pairing, iOS only', async () => {
    const scenario = await loadScenario('steer-touch');
    assert.deepEqual(scenario.platforms, ['ios']);
    const swift = fs.readFileSync(path.join(uiTests, 'SteerTouchParityUITests.swift'), 'utf8');
    assert.ok(swift.includes(`"${BRIDGE_TOKEN}"`), 'the iOS test uses the scenario\'s demo bridge token');
  });
});

const built = fs.existsSync(path.join(root, 'web/dist/index.html'));
describe('steer-touch demo server: a held turn takes Steer and Queue', { skip: !built && 'build the web app first (npm run build -w web)' }, () => {
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-ios-verification-'));
  let child: ReturnType<typeof spawn> | undefined;
  after(async () => {
    if (child && child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child!.once('exit', r)); }
    fs.rmSync(temp, { recursive: true, force: true });
  });

  it('holds the generation, keeps the turn running and records the steer and the queued message', { timeout: 180_000 }, async () => {
    const port = await new Promise<number>(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); }); });
    const infoFile = path.join(temp, 'info.json');
    const logs: string[] = [];
    child = spawn(process.execPath, ['scripts/apple-screenshot-server.mjs', '--port', String(port), '--info', infoFile, '--scenario', 'steer-touch'],
      { cwd: root, env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [child.stdout!, child.stderr!]) s.on('data', d => logs.push(String(d)));
    for (let i = 0; i < 1200 && !fs.existsSync(infoFile) && child.exitCode === null; i++) await sleep(100);
    assert.ok(fs.existsSync(infoFile), logs.join('').slice(-3000));
    const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    const headers = { cookie: `swarm_session=${info.session}`, origin: info.base, 'content-type': 'application/json' };
    const bots = async () => (await fetch(`${info.base}/api/bots`, { headers })).json() as Promise<{ bots: { id: string }[]; live: any[]; composer?: Record<string, string> }>;

    // The bridge the iOS test plays (DemoComputerBridge in SteerTouchParityUITests.swift).
    const ws = new WebSocket(`${info.base.replace(/^http/, 'ws')}/api/cli-bridge`);
    const seen: string[] = [];
    let statusAnswered = false;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', version: 1, token: BRIDGE_TOKEN, device: 'Parity iPhone test', nativeMcp: true, noGenerationDeadline: true, claudeLivePreview: true }));
    ws.onmessage = event => {
      const m = JSON.parse(String(event.data));
      if (!m.method) return;
      seen.push(m.method);
      const reply = (result: unknown) => ws.send(JSON.stringify({ id: m.id, type: 'result', result }));
      const off = { installed: false, authenticated: false, subscription: false };
      if (m.method === 'status') { reply({ codex: off, claude: { installed: true, authenticated: true, subscription: true } }); statusAnswered = true; }
      else if (m.method === 'catalog') reply({ models: [{ id: 'claude/default', name: 'Claude Code default', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', vision: true }], defaultModel: 'claude/default', plan: null, usage: { available: false, checkedAt: Date.now(), windows: [] } });
      else if (m.method !== 'generate' && m.method !== 'cancel') ws.send(JSON.stringify({ id: m.id, type: 'error', error: 'Not available in this test.' }));
    };
    try {
      for (let i = 0; i < 100 && !statusAnswered; i++) await sleep(100);
      assert.ok(statusAnswered, 'the bridge connected with the demo token');
      const first = await bots();
      assert.deepEqual(first.composer, { turnSteer: 'on', enterSteers: 'on' });
      const bot = first.bots[0].id;
      const post = (text: string, mode?: string) => fetch(`${info.base}/api/bots/${bot}/messages`, { method: 'POST', headers,
        body: JSON.stringify({ text, submissionId: `sub_${Math.random().toString(36).slice(2)}`, ...(mode ? { mode } : {}) }) }).then(r => r.json() as Promise<any>);

      await post('Find more pricing pages.');
      for (let i = 0; i < 100 && !seen.includes('generate'); i++) await sleep(100);
      assert.ok(seen.includes('generate'), `the turn reached the bridge (saw ${seen.join(', ')})`);
      await sleep(1500);
      assert.equal((await bots()).live[0].isRunning, true, 'the held turn keeps running');

      const steered = await post('Also check the docs.', 'steer');
      assert.equal(steered.status, 'pending');
      const queued = await post('Then the changelog.', 'queue');
      assert.equal(queued.jobIds.length, 1, 'a queued message is its own job after the turn');
      const live = (await bots()).live[0];
      assert.equal(live.isRunning, true);
      assert.deepEqual(live.steers.filter((s: any) => !s.id.startsWith('stz_parity_')).map((s: any) => s.status), ['pending']);
      assert.equal(seen.filter(m => m === 'generate').length, 1, 'Steer and Queue start no second generation while the turn runs');
    } finally { ws.close(); }
  });
});
