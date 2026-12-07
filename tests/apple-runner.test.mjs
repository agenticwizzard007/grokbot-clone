import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import YAML from 'yaml';

const files = ['release-mac.yml', 'ios-testflight.yml', 'mac-testflight.yml'];
const read = file => readFileSync(`.github/workflows/${file}`, 'utf8');
const runner = '${{ fromJSON(vars.APPLE_RUNNER || \'"macos-15"\') }}';

test('only trusted release workflows can route to APPLE_RUNNER; hosted fallback and Ubuntu publisher remain', () => {
  const routed = readdirSync('.github/workflows').filter(file => read(file).includes('vars.APPLE_RUNNER'));
  assert.deepEqual(routed.sort(), [...files].sort());
  for (const file of routed) {
    const workflow = YAML.parse(read(file));
    assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'workflow_dispatch']);
    assert.deepEqual(workflow.on.push.branches, ['main']);
    const job = workflow.jobs.archive || workflow.jobs.package;
    assert.equal(job['runs-on'], runner);
    assert.equal(job.if, "github.event_name == 'push' || github.event_name == 'workflow_dispatch'");
    const checkout = job.steps.find(s => s.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with.clean, true);
    assert.equal(checkout.with['persist-credentials'], false);
    if (workflow.jobs.publish) assert.equal(workflow.jobs.publish['runs-on'], 'ubuntu-latest');
  }
  assert.equal(JSON.parse('' || '"macos-15"'), 'macos-15');
  assert.deepEqual(JSON.parse('["self-hosted","swarm-mac"]' || '"macos-15"'), ['self-hosted', 'swarm-mac']);
});

test('private artifacts and keys are scoped to the job with unconditional cleanup after uploads', () => {
  for (const file of files) {
    const workflow = YAML.parse(read(file));
    const steps = (workflow.jobs.archive || workflow.jobs.package).steps;
    const cleanup = steps.find(s => s.name === 'Remove private build files');
    assert.equal(cleanup.if, 'always()');
    assert.equal(steps.at(-1), cleanup);
    const prepare = steps.find(s => s.run === 'python3 scripts/apple-runner.py prepare');
    const recover = steps.find(s => s.run === 'python3 scripts/apple-runner.py restore-stale');
    assert.ok(recover && steps.indexOf(recover) < steps.indexOf(prepare));
    if (workflow.jobs.archive) {
      assert.equal(steps.find(s => s.name === 'Restore signing state').if, 'always()');
      assert.equal(steps.find(s => s.name === 'Remove the API key').if, 'always()');
      assert.match(steps.find(s => s.name === 'Export and upload to TestFlight').run, /\$API_PRIVATE_KEYS_DIR\/AuthKey_/);
      const archive = steps.find(s => s.name === 'Archive and sign');
      assert.match(archive.run, /test -f \"\$APPLE_SIGNING_KEYCHAIN\"/);
      assert.ok(archive.run.includes('OTHER_CODE_SIGN_FLAGS="--keychain \\"$APPLE_SIGNING_KEYCHAIN\\""'));
      const partition = steps.find(s => s.run === 'python3 scripts/apple-runner.py partition');
      assert.match(partition.if, /DRY_RUN == 'false'/);
      assert.ok(steps.indexOf(partition) > steps.indexOf(archive));
      assert.ok(steps.indexOf(partition) < steps.indexOf(steps.find(s => s.name === 'Export and upload to TestFlight')));
    }
    for (const step of steps.filter(s => s.run)) {
      assert.doesNotMatch(step.run, /(?:~|\$HOME)\//);
      assert.doesNotMatch(step.run, /sudo |brew install|xcode-select\s+(?:-s|--switch)|default-keychain/);
      const syntax = spawnSync('bash', ['-n'], { input: step.run, encoding: 'utf8' });
      assert.equal(syntax.status, 0, `${file}: ${step.name}: ${syntax.stderr}`);
    }
  }
});

test('both allocators use job-private reservations and leave stale runner files untouched', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'apple-runner-test-'));
  try {
    writeFileSync(path.join(temp, 'build-number.txt'), 'stale runner file');
    for (const platform of ['ios', 'mac']) {
      const directory = path.join(temp, platform);
      mkdirSync(path.join(directory, `${platform}-build-number`), { recursive: true });
      writeFileSync(path.join(directory, `${platform}-build-number/build-number.txt`), '300');
      const env = { PATH: process.env.PATH, RUNNER_TEMP: temp, APPLE_RUN_TEMP: directory, DRY_RUN: 'true',
        HAS_RESERVATION: 'true', GITHUB_RUN_NUMBER: '1', GITHUB_RUN_ATTEMPT: '1', BUILD_NUMBER_OFFSET: '0',
        GITHUB_ENV: path.join(directory, 'env') };
      const result = spawnSync(process.execPath, [`scripts/apple-${platform}-build-number.mjs`], { env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(path.join(directory, 'build-number.txt'), 'utf8'), '301\n');
    }
    assert.equal(readFileSync(path.join(temp, 'build-number.txt'), 'utf8'), 'stale runner file');
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
