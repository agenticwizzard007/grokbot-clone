// Mac verification of the parity capabilities (S27, PAR-50, PAR-62): every capability case has mac
// scenarios that seed, the smoke's summary passes only when each case passed with a screenshot, the
// Debug-only hook and probes stay out of the Release binary, and the Mac build workflow runs it all.
// The Mac app itself runs in mac-build.yml (job parity-smoke); this file needs no Mac, network or keys.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import YAML from 'yaml';
import { scenarioNames, scenariosFor } from './fixtures/parity-scenarios/registry.mts';
import { MAC_CASES, requiredScenarios, summarize } from '../scripts/mac-release/parity-summary.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const summaryScript = path.join(root, 'scripts/mac-release/parity-summary.mjs');
const temps: string[] = [];
const tempDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-mac-verification-')); temps.push(d); return d; };
after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

const CASES = ['limit', 'steer', 'waits', 'strip', 'jobs', 'connect', 'notify', 'plan'];
/** Texts only Debug builds may contain: the launch hook's own and the probes the connect and notify cases read. */
const DEBUG_ONLY = ['MacParityLaunch', 'parity-server', 'parity-scenario', 'parity-result', 'SwarmParity', 'NeedsYouMacSmoke', 'Native connect prompt', 'Notification posted and cleared'];

describe('Mac cases', () => {
  it('one case per capability row, each backed by scenarios that run on mac', async () => {
    assert.deepEqual(MAC_CASES.map(c => c.id), CASES);
    const mac = await scenariosFor('mac');
    for (const c of MAC_CASES) {
      assert.ok(c.row && c.slice && c.scenarios.length > 0, c.id);
      for (const name of c.scenarios) {
        assert.ok(scenarioNames().includes(name), `${c.id}: no scenario file ${name}.mts`);
        assert.ok(mac.includes(name), `${c.id}: scenario ${name} does not list mac`);
      }
    }
    assert.deepEqual(requiredScenarios(), ['limit', 'steer', 'waits', 'strip', 'jobs', 'connect', 'connect-plan', 'notify', 'plan', 'plan-accounts']);
    const out = execFileSync(process.execPath, [summaryScript, 'cases'], { cwd: root, encoding: 'utf8' });
    assert.deepEqual(out.trim().split('\n'), requiredScenarios());
  });

  it('every case scenario seeds a throwaway database with texts to check', () => {
    for (const name of requiredScenarios()) {
      const dir = tempDir();
      const env = { PATH: process.env.PATH, HOME: dir, NODE_ENV: 'test', SESSION_SECRET: 'mac-verification-test', SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1',
        DB_PATH: path.join(dir, 'app.db'), FILES_DIR: path.join(dir, 'files'), CLI_PROFILES_DIR: path.join(dir, 'profiles'), PHONE_QA_FIXTURE_FILE: path.join(dir, 'fixture.json') };
      const run = spawnSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/parity-scenarios/seed.mts', name], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
      assert.equal(run.status, 0, `${name}: ${run.stderr.slice(-2000)}`);
      const fixture = JSON.parse(fs.readFileSync(env.PHONE_QA_FIXTURE_FILE, 'utf8'));
      assert.equal(fixture.scenario, name);
      assert.match(fixture.session, /^[A-Za-z0-9_-]{1,128}$/, name);
      assert.match(fixture.fragment, /^bot\//, name);
      assert.ok(fixture.expect.length > 0 && fixture.expect.every((t: string) => t.trim()), name);
    }
  });
});

describe('parity summary', () => {
  /** What the Debug hook writes for one scenario: parity-result.json and parity-<name>.png. */
  function hookResult(out: string, name: string, change: Record<string, unknown> = {}, screenshot = true) {
    const dir = path.join(out, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'parity-result.json'), JSON.stringify({ ok: true, loaded: true, missing: [], scenario: name, seconds: 3, screenshot: path.join(dir, `parity-${name}.png`), ...change }));
    if (screenshot) fs.writeFileSync(path.join(dir, `parity-${name}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  }
  const allPassing = () => { const out = tempDir(); for (const name of [...requiredScenarios(), 'smoke']) hookResult(out, name); return out; };
  const runSummary = (out: string, ...extra: string[]) => spawnSync(process.execPath, [summaryScript, 'summarize', out, ...extra], { cwd: root, encoding: 'utf8' });

  it('passes when every case passed with a screenshot, and records the commit, cases and screenshots', () => {
    const out = allPassing(), md = path.join(tempDir(), 'summary.md');
    const run = runSummary(out, '--sha', '0858aa8266a0771b9bc75c57ca65dfe0b3db5b24', '--markdown', md);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const summary = JSON.parse(fs.readFileSync(path.join(out, 'parity-summary.json'), 'utf8'));
    assert.equal(summary.ok, true);
    assert.equal(summary.sha, '0858aa8266a0771b9bc75c57ca65dfe0b3db5b24');
    assert.deepEqual(summary.cases.map((c: any) => [c.id, c.status]), CASES.map(id => [id, 'passed']));
    assert.equal(summary.scenarios.find((s: any) => s.scenario === 'jobs').screenshot, 'jobs/parity-jobs.png');
    const table = fs.readFileSync(md, 'utf8');
    for (const c of MAC_CASES) for (const name of c.scenarios) assert.match(table, new RegExp(`\\| ${c.id} \\(.*\\| ${name} \\| pass \\| ${name}/parity-${name}\\.png \\|`));
    assert.match(table, /\| \(other\) \| \| smoke \| pass \|/);
    assert.doesNotMatch(table, /\u2013|\u2014/);
  });

  it('fails on a missing text, a missing screenshot, a result for another scenario, or a case that did not run', () => {
    const cases: [string, (out: string) => void, RegExp][] = [
      ['missing text', out => hookResult(out, 'steer', { ok: false, missing: ['Steered'] }), /steer failed: not on the page: "Steered"/],
      ['no screenshot', out => { fs.rmSync(path.join(out, 'jobs', 'parity-jobs.png')); }, /jobs failed: no screenshot/],
      ['empty screenshot', out => { fs.writeFileSync(path.join(out, 'plan', 'parity-plan.png'), ''); }, /plan failed: no screenshot/],
      ['setup error', out => hookResult(out, 'notify', { ok: false, error: 'No valid session' }), /notify failed: No valid session/],
      ['other scenario', out => hookResult(out, 'waits', { scenario: 'smoke' }), /waits failed: result is for "smoke"/],
      ['no result file', out => { fs.rmSync(path.join(out, 'limit', 'parity-result.json')); }, /limit failed: no parity-result.json/],
      ['not run', out => { fs.rmSync(path.join(out, 'connect-plan'), { recursive: true }); }, /connect-plan did not run/],
      ['other scenario failed', out => hookResult(out, 'smoke', { ok: false, missing: ['Smoke Bot'] }), /smoke failed/],
    ];
    for (const [label, breakIt, message] of cases) {
      const out = allPassing();
      breakIt(out);
      const run = runSummary(out);
      assert.equal(run.status, 1, `${label}: ${run.stdout}`);
      assert.match(run.stderr, message, label);
      assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'parity-summary.json'), 'utf8')).ok, false, label);
    }
  });

  it('a named run (--partial) counts only what ran, and a bad sha is not recorded', () => {
    const out = tempDir();
    hookResult(out, 'jobs');
    const run = runSummary(out, '--partial', '--sha', '$(id)');
    assert.equal(run.status, 0, run.stderr);
    const summary = JSON.parse(fs.readFileSync(path.join(out, 'parity-summary.json'), 'utf8'));
    assert.equal(summary.sha, null);
    assert.equal(summary.cases.find((c: any) => c.id === 'jobs').status, 'passed');
    assert.equal(summary.cases.find((c: any) => c.id === 'limit').status, 'not run');
    assert.equal(summarize(out).ok, false);
    assert.equal(runSummary(out).status, 1);
    assert.equal(spawnSync(process.execPath, [summaryScript, 'summarize'], { encoding: 'utf8' }).status, 2);
  });
});

describe('Mac launch smoke script and workflow', () => {
  const script = read('scripts/mac-release/unsigned-build.sh');
  const smoke = script.slice(script.indexOf('parity_smoke() {'), script.indexOf('\ncase "${1:-}" in'));
  const hiddenHelpers = script.slice(script.indexOf('launch_hidden() {'), script.indexOf('\nsmoke() {'));

  it('launches a separate hidden app, waits for it, and preserves parity arguments with or without open log support', () => {
    const dir = tempDir(), bundle = path.join(dir, 'Swarm.app'), output = path.join(dir, 'app.log');
    const argv = ['-serverAddress', 'http://127.0.0.1:8797', '--parity-server', 'http://127.0.0.1:8797',
      '--parity-scenario', 'smoke', '--parity-info', path.join(dir, 'info.json'), '--parity-out', dir, '--parity-timeout', '120'];
    fs.writeFileSync(path.join(dir, 'open'), `#!/usr/bin/env bash
if [[ "$1" == -h ]]; then echo "$OPEN_HELP" >&2; exit 1; fi
printf '%s\\n' "$@" > "$LAUNCH_ARGS"
exit "$OPEN_STATUS"
`, { mode: 0o755 });
    for (const supported of [true, false]) {
      for (const args of [[], argv]) {
        const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, OPEN_HELP: supported ? '--stdout --stderr' : 'usage: open',
          LAUNCH_ARGS: path.join(dir, 'args'), OPEN_STATUS: '0' };
        const run = spawnSync('bash', ['-c', `set -euo pipefail\n${hiddenHelpers}\nlaunch_hidden "$@"`, 'test', bundle, output, ...args], { env, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        assert.deepEqual(fs.readFileSync(env.LAUNCH_ARGS, 'utf8').trim().split('\n'),
          ['-g', '-j', '-n', '-W', bundle, ...(supported ? ['--stdout', output, '--stderr', output] : []), '--args', ...args]);
        const failed = spawnSync('bash', ['-c', `${hiddenHelpers}\nlaunch_hidden "$@"`, 'test', bundle, output, ...args],
          { env: { ...env, OPEN_STATUS: '1' }, encoding: 'utf8' });
        assert.equal(failed.status, 1, 'a launch failure must not become a passing smoke');
      }
    }
    assert.match(script, /launch_hidden "\$app" "\$out" &/);
    assert.match(smoke, /launch_hidden "\$debug_app" "\$dir\/app.log" -serverAddress/);
    assert.match(smoke, /waited < 180/);
    assert.match(smoke, /stop_hidden_app "\$debug_app" "\$pid"\s+code=124/);
  });

  it('cleanup only signals the exact built binary, including paths with spaces and regex characters', () => {
    const dir = tempDir(), bundle = path.join(dir, 'build [parity].1', 'Swarm.app');
    fs.mkdirSync(path.join(bundle, 'Contents/MacOS'), { recursive: true });
    const binary = fs.realpathSync(path.join(bundle, 'Contents/MacOS')) + '/Swarm';
    // These apps would also have comm=Swarm. Only the built app's full path may match.
    const others = ['  42 /Applications/Swarm.app/Contents/MacOS/Swarm --parity-scenario smoke',
      `  43 ${binary}-other --parity-scenario smoke`, `  44 ${binary.replace('[parity].1', 'pX1')}`,
      `  45 /usr/bin/printf ${binary}`, `  46 ${binary.replace('build [parity].1', 'build-release')} --help`];
    const argumentsList = ['', ' --parity-server http://127.0.0.1:8797 --parity-scenario smoke', '\t--parity-out /tmp/parity out'];
    const cases = argumentsList.flatMap((args, index) => [false, true].map(ignoresTerm => ({ args, index, ignoresTerm })));
    for (const { args, index, ignoresTerm } of cases) {
      const signals = path.join(dir, `signals-${ignoresTerm}-${index}`), stopped = path.join(dir, `stopped-${ignoresTerm}-${index}`);
      const psCalls = path.join(dir, `ps-calls-${ignoresTerm}-${index}`);
      const run = spawnSync('bash', ['-c', `set -euo pipefail
${hiddenHelpers}
ps() {
  printf '%s\\n' "$*" >> "$PS_CALLS"
  if [[ ! -f "$STOPPED" ]]; then printf '  41 %s%s\\n' "$BINARY" "$APP_ARGS"; fi
  printf '%s\\n' "$OTHER_PROCESSES"
}
kill() {
  printf '%s\\n' "$*" >> "$SIGNALS"
  if [[ "$*" == '-TERM 41' && "$IGNORES_TERM" == false ]]; then touch "$STOPPED"; fi
}
sleep() { :; }
hidden_app_pids "$1"
stop_hidden_app "$1" 99
`, 'test', bundle], { env: { ...process.env, BINARY: binary, OTHER_PROCESSES: others.join('\n'), SIGNALS: signals,
        STOPPED: stopped, IGNORES_TERM: String(ignoresTerm), APP_ARGS: args, PS_CALLS: psCalls }, encoding: 'utf8', timeout: 10_000 });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, '41\n', 'the alive check must find only the built app');
      for (const call of fs.readFileSync(psCalls, 'utf8').trim().split('\n')) assert.equal(call, '-axww -o pid=,command=');
      assert.deepEqual(fs.readFileSync(signals, 'utf8').trim().split('\n'),
        ['-TERM 41', ...(ignoresTerm ? ['-KILL 41'] : []), '99']);
    }
  });

  it('parity-smoke runs every case, fails before the build when one is not on mac, and needs screenshots', () => {
    assert.equal(spawnSync('bash', ['-n', path.join(root, 'scripts/mac-release/unsigned-build.sh')]).status, 0);
    assert.match(smoke, /parity-summary\.mjs" cases\)/);
    assert.ok(smoke.indexOf('parity-summary.mjs" cases') < smoke.indexOf('xcodebuild build'), 'the case check comes before the Debug build');
    assert.match(smoke, /does not run on mac/);
    assert.match(smoke, /\[\[ -s "\$dir\/parity-\$name\.png" \]\]/);
    assert.match(smoke, /parity-summary\.mjs" summarize "\$out" --sha/);
    assert.match(smoke, /partial=--partial/);
    // Each case loads the demo server and runs the Debug hook against it.
    assert.match(smoke, /apple-screenshot-server\.mjs --port "\$port" --info "\$info" --scenario "\$name"/);
    assert.match(smoke, /--parity-server "\$base" --parity-scenario "\$name"/);
  });

  it('parity-absent looks for the hook and every Debug-only probe text in the Release binary', () => {
    const absent = script.slice(script.indexOf('parity_absent() {'), script.indexOf('parity_smoke() {'));
    const pattern = absent.match(/grep -E '([^']+)'/)?.[1] ?? '';
    assert.deepEqual(pattern.split('|').sort(), [...DEBUG_ONLY].sort());
  });

  it('those texts appear in the app sources only inside #if DEBUG', () => {
    const seen = new Set<string>();
    const files = (fs.readdirSync(path.join(root, 'apple/Swarm'), { recursive: true }) as string[]).filter(f => f.endsWith('.swift'));
    for (const file of files) {
      const stack: boolean[] = [];
      read(path.join('apple/Swarm', file)).split('\n').forEach((line, i) => {
        const directive = line.trim().match(/^#(if|elseif|else|endif)\b(.*)$/);
        if (directive) {
          const [, kind, condition] = directive;
          if (kind === 'if') stack.push(/\bDEBUG\b/.test(condition) && !/!\s*DEBUG/.test(condition));
          else if (kind === 'endif') stack.pop();
          else stack[stack.length - 1] = false; // an #else or #elseif branch of a DEBUG condition is not Debug only
          return;
        }
        if (line.trim().startsWith('//')) return; // comments do not reach the binary
        for (const text of DEBUG_ONLY) {
          if (!line.includes(text)) continue;
          seen.add(text);
          assert.ok(stack.includes(true), `${file}:${i + 1} has "${text}" outside #if DEBUG`);
        }
      });
      assert.equal(stack.length, 0, `${file}: unbalanced #if`);
    }
    // The check is not vacuous: the hook and both probes are in the sources.
    for (const text of ['MacParityLaunch', 'parity-server', 'parity-scenario', 'NeedsYouMacSmoke', 'Native connect prompt', 'Notification posted and cleared']) assert.ok(seen.has(text), text);
  });

  it('the Mac build workflow checks the Release binary, runs every case and uploads results and screenshots', () => {
    const wf = read('.github/workflows/mac-build.yml');
    const build = wf.slice(wf.indexOf('\n  build:'), wf.indexOf('\n  parity-smoke:'));
    assert.ok(build.indexOf('package-apple-mac.sh build universal') < build.indexOf('unsigned-build.sh parity-absent'));
    assert.ok(build.indexOf('unsigned-build.sh parity-absent') < build.indexOf('unsigned-build.sh sign'));
    assert.match(build, /Swarm-macOSTests/);
    const job = wf.slice(wf.indexOf('\n  parity-smoke:'));
    assert.match(job, /run: \|\n\s+scripts\/mac-release\/unsigned-build\.sh parity-smoke\n/);
    assert.match(job, /SWARM_PARITY_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/);
    assert.match(job, /npm run build -w web/);
    assert.match(job, /if: always\(\)\n\s+uses: actions\/upload-artifact@v4\n\s+with:\n\s+name: mac-parity-\$\{\{ github\.run_number \}\}\n\s+path: \$\{\{ runner\.temp \}\}\/mac-parity\//);
    // Owner rule t243u: these checks remain available only by explicit manual dispatch.
    const triggers = wf.slice(wf.indexOf('\non:'), wf.indexOf('\npermissions:'));
    assert.match(triggers, /\n  workflow_dispatch:/);
    assert.deepEqual([...triggers.matchAll(/^  ([a-z_]+):/gm)].map(m => m[1]), ['workflow_dispatch']);
    // t287u: a normal manual build must not launch the Debug app on the owner's desktop.
    const workflow = YAML.parse(wf);
    assert.equal(workflow.on.workflow_dispatch.inputs.parity.default, false);
    assert.equal(workflow.jobs['parity-smoke'].if, "github.event_name == 'workflow_dispatch' && inputs.parity");
  });
});

// mac-1: test artifacts cannot mutate the public release, even on a manual run.
it('the legacy Mac workflow has no public publisher or write permission', () => {
  const workflow = YAML.parse(read('.github/workflows/mac-build.yml'));
  assert.equal(workflow.on.workflow_dispatch.inputs.publish, undefined);
  assert.equal(workflow.jobs.publish, undefined);
  assert.equal(workflow.permissions.contents, 'read');
  for (const job of Object.values(workflow.jobs) as any[]) {
    assert.ok(!job.permissions || Object.values(job.permissions).every(value => value === 'read' || value === 'none'));
    for (const step of job.steps) assert.doesNotMatch(step.run ?? '', /gh (?:release|api)|publish\.py/);
  }
  const publisher = YAML.parse(read('.github/workflows/release-mac.yml'));
  assert.equal(publisher.jobs.publish.permissions.contents, 'write');
  assert.equal(publisher.concurrency['cancel-in-progress'], false);
});

// mac-5: both build paths must replace Sparkle's upstream seal after Xcode strips headers.
it('the legacy signer shares release signing and dry runs verify its resulting seal', () => {
  const script = read('scripts/mac-release/unsigned-build.sh');
  const sign = script.slice(script.indexOf('sign() {'), script.indexOf('verify() {'));
  assert.match(sign, /release\.py" adhoc-sign --app "\$app"/);
  assert.doesNotMatch(sign, /codesign|find "\$payload"/);
  assert.match(script, /codesign --verify --deep --strict --verbose=2 "\$app"/);
  const workflow = YAML.parse(read('.github/workflows/release-mac.yml'));
  const steps = workflow.jobs.package.steps;
  const verification = steps.findIndex((step: any) => step.name === 'Verify legacy ad-hoc signing after Xcode strips Sparkle headers');
  const signing = steps.findIndex((step: any) => step.id === 'sign');
  assert.ok(verification > 0 && verification < signing);
  assert.equal(steps[verification].if, "env.RELEASE_DRY_RUN == 'true' && env.RELEASE_ARCH == 'universal'");
  assert.match(steps[verification].run, /unsigned-build\.sh sign\n.*unsigned-build\.sh verify/);
  assert.equal(steps[verification].env.SWARM_APP, '${{ env.APPLE_RUN_TEMP }}/Swarm-legacy.app');
  assert.match(steps[verification].run, /ditto apple\/build-distribution\/Build\/Products\/Release\/Swarm\.app "\$SWARM_APP"/);
  assert.ok(steps[verification].run.indexOf('ditto ') < steps[verification].run.indexOf('unsigned-build.sh sign'));
});

it('library validation exception is confined to the unsigned Mac fixture', () => {
  assert.match(read('apple/Configuration/Swarm-adhoc.entitlements'), /<key>com\.apple\.security\.cs\.disable-library-validation<\/key>\s*<true\/>/);
  for (const file of ['Swarm.entitlements', 'Swarm-AppStore.entitlements']) {
    assert.doesNotMatch(read('apple/Configuration/' + file), /disable-library-validation/);
  }
});
