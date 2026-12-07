import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { uploadedHighWater, reservationRun } from '../scripts/apple-ios-build-number.mjs';
const read = name => readFileSync(name, 'utf8');
const workflow = YAML.parse(read('.github/workflows/mac-testflight.yml'));
const steps = workflow.jobs.archive.steps;
const step = name => steps.find(s => s.name === name);

test('Mac build allocation uses only the Mac app record and reservations, including delayed uploads', async () => {
  let calls = 0;
  assert.equal(await uploadedHighWater('synthetic', async url => {
    if (!calls++) { assert.equal(new URL(url).searchParams.get('filter[bundleId]'), 'so.swarms.app.macos'); return Response.json({ data: [{ id: 'ios', attributes: { bundleId: 'so.swarms.app' } }, { id: '6843963703', attributes: { bundleId: 'so.swarms.app.macos' } }] }); }
    assert.equal(new URL(url).searchParams.get('filter[app]'), '6843963703');
    return Response.json({ data: [{ attributes: { version: '9000' } }] });
  }, 'so.swarms.app.macos'), '9000');
  const artifacts = [{ id: 99, name: 'ios-build-number-9-1', workflow_run: { id: 9 } }, { id: 12, name: 'mac-build-number-5-2', workflow_run: { id: 5 } }];
  assert.deepEqual(await reservationRun('synthetic', 'owner/repo', async () => Response.json({ artifacts }), 'mac-build-number'), { id: 12, run: 5 });
  artifacts[1].expired = true;
  await assert.rejects(reservationRun('synthetic', 'owner/repo', async () => Response.json({ artifacts }), 'mac-build-number'), /expired/);
});

test('Mac dry-run allocator preserves a previous reservation without any Apple credentials', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mac-build-number-'));
  try {
    mkdirSync(path.join(dir, 'mac-build-number'));
    writeFileSync(path.join(dir, 'mac-build-number/build-number.txt'), '9000\n');
    const env = { PATH: process.env.PATH, DRY_RUN: 'true', RUNNER_TEMP: dir, HAS_RESERVATION: 'true', GITHUB_ENV: path.join(dir, 'env'), GITHUB_RUN_NUMBER: '2', GITHUB_RUN_ATTEMPT: '3', BUILD_NUMBER_OFFSET: '0' };
    const result = spawnSync(process.execPath, ['scripts/apple-mac-build-number.mjs'], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read(path.join(dir, 'build-number.txt')), '9001\n');
    assert.equal(read(path.join(dir, 'env')), 'BUILD_NUMBER=9001\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('workflow serializes uploads, reserves first and gates real credentials and upload on non-dry runs', () => {
  assert.deepEqual(workflow.on.push.branches, ['main']);
  assert.ok(workflow.on.push.paths.includes('apple/**'));
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, true);
  assert.equal(workflow.jobs.archive['runs-on'], "${{ fromJSON(vars.APPLE_RUNNER || '\"macos-15\"') }}");
  assert.equal(workflow.jobs.archive['timeout-minutes'], 60);
  assert.deepEqual(workflow.concurrency, { group: 'mac-testflight-upload', 'cancel-in-progress': false });
  assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
  assert.ok(steps.indexOf(step('Save the build reservation before archiving')) < steps.indexOf(step('Archive and sign')));
  assert.equal(step('Save the build reservation before archiving').with.name, 'mac-build-number-${{ github.run_id }}-${{ github.run_attempt }}');
  for (const name of ['Write the App Store Connect API key', 'Archive and sign', 'Export and upload to TestFlight']) assert.match(step(name).if, /DRY_RUN == 'false'/);
  assert.match(step('Archive (unsigned dry run)').run, /CODE_SIGNING_ALLOWED=NO/);
  assert.match(step('Upload the unsigned archive').if, /DRY_RUN == 'true'/);
  assert.match(step('Check signing secrets').run, /SKIP_RELEASE=true/);
  assert.equal(step('Remove the API key').if, 'always()');
  assert.match(step('Write the App Store Connect API key').run, /umask 077/);
  assert.match(step('Write the App Store Connect API key').run, /::add-mask::\$line/);
  assert.doesNotMatch(read('.github/workflows/mac-testflight.yml'), /APPLE_DEVELOPER_ID|SPARKLE_ED_PRIVATE_KEY|notarytool|mac-latest/);
});

test('Mac archives use automatic development signing and export selects distribution certificates', () => {
  const archive = step('Archive and sign').run, upload = step('Export and upload to TestFlight').run;
  for (const script of [archive, upload]) {
    for (const arg of ['-allowProvisioningUpdates', '-authenticationKeyPath "$ASC_KEY_PATH"', '-authenticationKeyID "$APP_STORE_CONNECT_KEY_ID"', '-authenticationKeyIssuerID "$APP_STORE_CONNECT_ISSUER_ID"']) assert.ok(script.includes(arg), arg);
    assert.doesNotMatch(script, /CODE_SIGN_IDENTITY|PROVISIONING_PROFILE(?:_SPECIFIER)?=/);
  }
  assert.match(archive, /DEVELOPMENT_TEAM="\$APPLE_TEAM_ID" CODE_SIGN_STYLE=Automatic/);
  assert.match(archive, /-scheme Swarm-macOS-AppStore/);
  assert.match(upload, /method string app-store-connect/);
  assert.match(upload, /signingStyle string automatic/);
  assert.doesNotMatch(upload, /Add :(?:signingCertificate|installerSigningCertificate|provisioningProfiles) /);
  assert.match(upload, /write_options upload/);
  assert.match(upload, /write_options export/);
  assert.match(upload, /export\/\*\.pkg/);
  assert.match(upload, /altool --upload-app --type macos/);
  assert.match(upload, /manageAppVersionAndBuildNumber bool false/);
  for (const script of [archive, upload]) assert.match(script, /apple-release-redact\.py/);
  for (const item of steps.filter(s => s.run)) {
    const check = spawnSync('bash', ['-n'], { input: item.run, encoding: 'utf8' });
    assert.equal(check.status, 0, `${item.name}: ${check.stderr}`);
  }
});

test('App Store target is separate, sandboxed, universal, and never depends on Sparkle', () => {
  const base = YAML.parse(read('apple/project.yml'));
  const store = YAML.parse(read('apple/project-app-store.yml'));
  const target = store.targets['Swarm-macOS-AppStore'];
  assert.equal(base.settings.base.CODE_SIGN_STYLE, 'Automatic');
  for (const spec of [base.settings, store.settings, target.settings]) {
    assert.doesNotMatch(JSON.stringify(spec) || '', /CODE_SIGN_IDENTITY|PROVISIONING_PROFILE/);
  }
  assert.equal(target.dependencies, undefined);
  assert.equal(target.settings.base.PRODUCT_BUNDLE_IDENTIFIER, 'so.swarms.app.macos');
  assert.equal(target.settings.base.ENABLE_APP_SANDBOX, 'YES');
  assert.equal(target.settings.base.ARCHS, 'arm64 x86_64');
  assert.match(target.settings.base.SWIFT_ACTIVE_COMPILATION_CONDITIONS, /SWARM_APP_STORE/);
  assert.equal(base.targets['Swarm-macOS'].settings.base.ENABLE_APP_SANDBOX, 'NO');
  assert.deepEqual(base.targets['Swarm-macOS'].dependencies, [{ package: 'Sparkle' }]);
  assert.match(read('apple/Swarm/MacUpdates.swift'), /^#if os\(macOS\) && !SWARM_APP_STORE/);
  assert.match(read('apple/Swarm/SwarmApp.swift'), /#if !SWARM_APP_STORE\s+CommandGroup\(after: \.appInfo\)/);
  assert.match(read('apple/Swarm/MacControlController.swift'), /#if SWARM_APP_STORE\s+var canStart: Bool \{ false \}/);
  assert.match(read('apple/Swarm/MacControlView.swift'), /#if SWARM_APP_STORE[\s\S]*Mac control is unavailable in this App Store build/);
});

test('shared redactor removes synthetic key material and signing identifiers before logging', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mac-redactor-'));
  try {
    const key = '-----BEGIN PRIVATE KEY-----\nsynthetic-key-material\n-----END PRIVATE KEY-----\n';
    const keyPath = path.join(dir, 'key.p8'); writeFileSync(keyPath, key);
    const env = { ...process.env, ASC_KEY_PATH: keyPath, APP_STORE_CONNECT_KEY_ID: 'synthetic-id', APP_STORE_CONNECT_ISSUER_ID: 'synthetic-issuer', APP_STORE_CONNECT_KEY_P8: Buffer.from(key).toString('base64'), APPLE_TEAM_ID: 'SYNTHETIC1' };
    const result = spawnSync('python3', ['scripts/apple-release-redact.py'], { env, input: key + Object.values(env).filter(v => v === 'synthetic-id' || v === 'synthetic-issuer' || v === 'SYNTHETIC1' || v === env.APP_STORE_CONNECT_KEY_P8).join('\n'), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /synthetic|SYNTHETIC1|PRIVATE KEY/);
    assert.ok(result.stdout.includes('[REDACTED]'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
