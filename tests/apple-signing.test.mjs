import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { X509Certificate, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { AppleAPI, certificateInfo, ensureCertificate, ensureProfile, findBundle, profileCheck, targetGraph, configureTargets, Native, verifyArchive, manualExportOptions, signingEntitlements, command } from '../scripts/apple-signing-bootstrap.mjs';
import { BuildNumberError, safeBuildNumberDiagnostic } from '../scripts/apple-ios-build-number.mjs';

const team = 'SYNTHETIC1', future = '2099-01-01T00:00:00Z';
const dir = mkdtempSync(path.join(tmpdir(), 'ci-signing-tests-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
function fixture(name, type = 'DISTRIBUTION') {
  const keyPath = path.join(dir, name + '.key'), certPath = path.join(dir, name + '.pem');
  const result = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', `/OU=${team}/CN=${type === 'DISTRIBUTION' ? 'Apple Distribution' : '3rd Party Mac Developer Installer'}: Synthetic`, '-keyout', keyPath, '-out', certPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, 'Synthetic certificate generation failed');
  const cert = new X509Certificate(readFileSync(certPath));
  return { id: name, attributes: { certificateType: type, certificateContent: cert.raw.toString('base64'), expirationDate: future }, keyPath, key: readFileSync(keyPath), csr: 'synthetic CSR' };
}
const record = fixture('distribution'), installer = fixture('installer', 'MAC_INSTALLER_DISTRIBUTION'), other = fixture('other');
const info = certificateInfo(record, team);
function nativeFixture({ valid = [], all = valid, pending = record } = {}) {
  const calls = [];
  return { calls, identities: () => new Set(all), verifyIdentity: c => valid.includes(c.fingerprint), remember: c => calls.push(['remember', c.id]), clearPending: t => calls.push(['clear', t]),
    pending: () => (calls.push(['pending']), pending), importIdentity: c => (calls.push(['import', c.id]), valid.push(c.fingerprint), all.push(c.fingerprint)) };
}

test('API permits only reads and distribution/profile creation, refuses cross-origin pages, and emits allowlisted diagnostics', async () => {
  const requests = [];
  const api = new AppleAPI(() => 'synthetic-token', async (url, options) => { requests.push({ url, options }); return Response.json({ errors: [{ status: '409', code: 'LIMIT', title: 'Certificate limit', detail: 'No certificate was revoked.', source: 'omit this', headers: 'omit this too' }] }, { status: 409 }); });
  for (const [url, method] of [['/v1/certificates/id', 'DELETE'], ['/v1/bundleIds', 'POST'], ['/v1/profiles/id', 'PATCH'], ['https://example.invalid/v1/apps', 'GET']]) await assert.rejects(api.call(url, method));
  assert.equal(requests.length, 0);
  await assert.rejects(api.call('/v1/certificates', 'POST', { type: 'certificates' }), error => {
    const text = safeBuildNumberDiagnostic(error, 'allocation', ['synthetic-token']);
    assert.match(text, /409.*LIMIT/); assert.doesNotMatch(text, /Authorization|synthetic-token|omit this/); return true;
  });
  assert.equal(requests.length, 1);
});

test('valid cached distribution and legacy-named Mac installer identities are reused without POST or generating a key', async () => {
  for (const cert of [record, installer]) {
    const fingerprint = certificateInfo(cert, team).fingerprint;
    const native = nativeFixture({ valid: [fingerprint] });
    const chosen = await ensureCertificate({ call: () => assert.fail('No API creation') }, native, cert.attributes.certificateType, team, [cert]);
    assert.equal(chosen.id, cert.id); assert.deepEqual(native.calls, [['remember', cert.id], ['clear', cert.attributes.certificateType]]);
  }
});

test('untrusted local identity fails without issuing another certificate', async () => {
  const native = nativeFixture({ all: [info.fingerprint] });
  await assert.rejects(ensureCertificate({}, native, 'DISTRIBUTION', team, [record]), /not trusted/);
  assert.equal(native.calls.length, 0);
});

test('missing private identity creates only distribution cert, imports it and removes pending key only after verification', async () => {
  const native = nativeFixture(), calls = [];
  const api = { call: async (...args) => { calls.push(args); return { data: record }; } };
  await ensureCertificate(api, native, 'DISTRIBUTION', team, [other]);
  assert.equal(calls.length, 1); assert.equal(calls[0][1], 'POST');
  assert.equal(calls[0][2].attributes.certificateType, 'DISTRIBUTION');
  assert.deepEqual(native.calls.map(c => c[0]), ['pending', 'import', 'remember', 'clear']);
});

test('uncertain creation is recovered from matching pending private key without a second POST', async () => {
  const native = nativeFixture();
  await ensureCertificate({ call: () => assert.fail('No new certificate') }, native, 'DISTRIBUTION', team, [record]);
  assert.deepEqual(native.calls.map(c => c[0]), ['pending', 'import', 'remember', 'clear']);
});

test('certificate limit lists safe inventory and retains pending key; no revocation is attempted', async () => {
  const api = new AppleAPI(() => 'token', async () => Response.json({ errors: [{ code: 'ENTITY_ERROR.ATTRIBUTE.INVALID', title: 'Certificate limit' }] }, { status: 409 }));
  const native = nativeFixture();
  await assert.rejects(ensureCertificate(api, native, 'DISTRIBUTION', team, [other]), error => {
    const text = safeBuildNumberDiagnostic(error, 'allocation');
    assert.match(text, /existingCertificates.*other.*DISTRIBUTION/);
    assert.doesNotMatch(text, /PRIVATE KEY|synthetic CSR|certificateContent/); return true;
  });
  assert.deepEqual(native.calls, [['pending']]);
});

test('bundle lookup requires one exact identifier and required capabilities, never creates App IDs', async () => {
  const target = { bundle: 'so.swarms.app', entitlements: { 'com.apple.developer.applesignin': ['Default'] } };
  const bundles = [{ id: 'mac', attributes: { identifier: 'so.swarms.app.macos' } }, { id: 'ios', attributes: { identifier: target.bundle } }];
  const paths = [], api = { all: async url => { paths.push(url); return url.includes('Capabilities') ? [{ attributes: { capabilityType: 'APPLE_ID_AUTH' } }] : bundles; } };
  assert.equal((await findBundle(api, target)).id, 'ios'); assert.match(paths[0], /limit=200/);
  assert.equal(paths[1], '/v1/bundleIds/ios/bundleIdCapabilities');
  await assert.rejects(findBundle({ all: async () => [] }, target), /so.swarms.app.*0 exact matches/);
  await assert.rejects(findBundle({ all: async url => url.includes('Capabilities') ? [] : bundles }, target), /APPLE_ID_AUTH/);
  await assert.rejects(findBundle(api, { ...target, bundle: 'so.swarms.app.widget' }), /so.swarms.app.widget.*0 exact matches/);
});

const target = { bundle: 'so.swarms.app', entitlements: { 'com.apple.developer.applesignin': ['Default'] } };
const owned = { id: 'p', attributes: { name: 'swarm-ci IOS_APP_STORE so.swarms.app', profileState: 'ACTIVE', expirationDate: future, profileContent: 'synthetic' } };
function profileAPI(profiles, certID = record.id) {
  const calls = [], lists = [];
  return { calls, lists, all: async url => { lists.push(url); return url.includes('/certificates') ? [{ id: certID }] : profiles; },
    call: async (url, method, data) => { calls.push([url, method, data]); return { data: method === 'POST' ? { id: 'new', attributes: { ...data.attributes, profileContent: 'synthetic' } } : { id: 'bundle' } }; } };
}
test('own active matching profile is reused, other profiles are not adopted', async () => {
  const api = profileAPI([owned]);
  assert.equal((await ensureProfile(api, target, { id: 'bundle' }, info, 'ios')).id, 'p');
  assert.ok(api.calls.every(c => c[1] !== 'POST'));
  assert.deepEqual(api.lists, ['/v1/profiles?filter[profileType]=IOS_APP_STORE&limit=200', '/v1/profiles/p/certificates']);
  assert.equal(api.calls[0][0], '/v1/profiles/p/bundleId');
  const foreign = profileAPI([{ ...owned, attributes: { ...owned.attributes, name: 'Owner profile' } }]);
  assert.equal((await ensureProfile(foreign, target, { id: 'bundle' }, info, 'ios')).id, 'new');
});
test('invalid, expired and different-cert profiles are retained and replacements get unique names', async () => {
  for (const [attrs, cert] of [[{ profileState: 'INVALID' }, record.id], [{ expirationDate: '2000-01-01' }, record.id], [{}, 'other']]) {
    const api = profileAPI([{ ...owned, attributes: { ...owned.attributes, ...attrs } }], cert);
    const result = await ensureProfile(api, target, { id: 'bundle' }, info, 'ios');
    assert.ok(result.attributes.name.startsWith(owned.attributes.name + ' '));
    assert.equal(api.calls.filter(c => c[1] === 'POST').length, 1);
    assert.ok(api.calls.every(c => !['DELETE', 'PATCH'].includes(c[1])));
  }
});

test('profiles must grant exact team, app ID, distribution certificate and capabilities', () => {
  const grants = { 'application-identifier': `${team}.${target.bundle}`, 'com.apple.developer.team-identifier': team, ...target.entitlements };
  const profile = { TeamIdentifier: [team], ApplicationIdentifierPrefix: [team], ExpirationDate: future, DeveloperCertificates: [record.attributes.certificateContent], Entitlements: grants };
  assert.equal(profileCheck(profile, target, info, team), `${team}.${target.bundle}`);
  for (const change of [{ ProvisionedDevices: ['device'] }, { ProvisionsAllDevices: true }, { ExpirationDate: '2000-01-01' }, { DeveloperCertificates: [other.attributes.certificateContent] }, { Entitlements: { ...grants, 'get-task-allow': true } }, { Entitlements: { ...grants, 'com.apple.developer.applesignin': [] } }]) assert.throws(() => profileCheck({ ...profile, ...change }, target, info, team));
});

test('embedded extension graph gets distinct manual profiles and matching export mappings', () => {
  const project = { rootObject: 'project', objects: { project: { attributes: { TargetAttributes: { app: { ProvisioningStyle: 'Automatic' }, extension: { ProvisioningStyle: 'Automatic' } } } },
    app: { isa: 'PBXNativeTarget', name: 'Swarm-iOS', productType: 'com.apple.product-type.application', buildConfigurationList: 'appConfigs', dependencies: ['dep'] },
    extension: { isa: 'PBXNativeTarget', name: 'Widget', productType: 'com.apple.product-type.app-extension', buildConfigurationList: 'extensionConfigs' },
    dep: { target: 'extension' }, appConfigs: { buildConfigurations: ['c1'] }, extensionConfigs: { buildConfigurations: ['c2'] }, c1: { buildSettings: {} }, c2: {} } };
  const targets = targetGraph(project, 'Swarm-iOS').map(t => ({ ...t, bundle: t.id === 'app' ? 'so.swarms.app' : 'so.swarms.app.widget', ...(t.id === 'app' ? { entitlementsFile: '/private/job/target-0.entitlements' } : {}) }));
  const profiles = Object.fromEntries(targets.map(t => [t.bundle, { name: 'profile ' + t.bundle }]));
  configureTargets(project, targets, profiles, info.fingerprint, team, '/private path/ci.keychain-db');
  assert.equal(targets.length, 2);
  assert.equal(project.objects.c1.buildSettings.CODE_SIGN_ENTITLEMENTS, '/private/job/target-0.entitlements');
  assert.equal(project.objects.c2.buildSettings.CODE_SIGN_ENTITLEMENTS, undefined);
  const options = manualExportOptions(info, certificateInfo(installer, team), profiles, team);
  assert.equal(options.destination, 'export'); assert.equal(options.signingStyle, 'manual');
  assert.equal(options.manageAppVersionAndBuildNumber, false);
  assert.equal(options.signingCertificate, info.fingerprint);
  assert.equal(options.installerSigningCertificate, certificateInfo(installer, team).fingerprint);
  assert.deepEqual(options.provisioningProfiles, { 'so.swarms.app': 'profile so.swarms.app', 'so.swarms.app.widget': 'profile so.swarms.app.widget' });
  for (const [config, bundle] of [['c1', 'so.swarms.app'], ['c2', 'so.swarms.app.widget']]) {
    assert.equal(project.objects[config].buildSettings.CODE_SIGN_STYLE, 'Manual');
    assert.equal(project.objects[config].buildSettings.PROVISIONING_PROFILE_SPECIFIER, 'profile ' + bundle);
    assert.equal(project.objects[config].buildSettings.OTHER_CODE_SIGN_FLAGS, '--keychain "/private path/ci.keychain-db"');
  }
  delete project.objects.dep.target;
  assert.throws(() => targetGraph(project, 'Swarm-iOS'), /Unresolved/);
});

test('PKCS12 imports grant only signing tools; temporary key files are removed on failure', () => {
  writeFileSync(path.join(dir, 'keychain-password.txt'), 'synthetic-password', { mode: 0o600 });
  const calls = [];
  const run = (exe, args, options) => {
    calls.push([exe, args]);
    if (exe === 'openssl') {
      assert.equal(args[args.indexOf('-passout') + 1], 'env:SWARM_CI_P12_PASSWORD');
      assert.ok(options.env.SWARM_CI_P12_PASSWORD); writeFileSync(args[args.indexOf('-out') + 1], 'synthetic', { mode: 0o600 });
    }
    if (exe === 'security' && args[0] === 'import') {
      assert.equal(statSync(args[1]).mode & 0o777, 0o600);
      assert.deepEqual(args.slice(args.indexOf('-T')), ['-T', '/usr/bin/codesign', '-T', '/usr/bin/productbuild', '-T', '/usr/bin/security', '-T', '/usr/bin/xcodebuild']);
      throw new Error('mock import failure');
    }
    return '';
  };
  const native = new Native(dir, '/ci.keychain-db', dir, team, run);
  assert.throws(() => native.importIdentity(info, record), /mock import failure/);
  const temporary = calls.find(c => c[0] === 'security')[1][1];
  assert.throws(() => statSync(temporary), /ENOENT/);
});

test('both workflows use manual bootstrap/export and always restore cached keychain without automatic provisioning', () => {
  for (const platform of ['ios', 'mac']) {
    const workflow = YAML.parse(readFileSync(`.github/workflows/${platform}-testflight.yml`, 'utf8'));
    const steps = workflow.jobs.archive.steps, step = name => steps.find(s => s.name === name);
    assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'workflow_dispatch']);
    assert.match(step('Prepare manual distribution signing').if, /DRY_RUN == 'false'/);
    assert.equal(step('Restore signing state').if, 'always()');
    assert.match(step('Restore signing state').run, /apple-signing-keychain.py restore$/);
    assert.ok(steps.indexOf(step('Restore stale CI signing state')) < steps.indexOf(step('Prepare manual distribution signing')));
    assert.match(step('Archive and sign').run, /CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY="\$APPLE_DISTRIBUTION_IDENTITY"/);
    assert.doesNotMatch(step('Archive and sign').run + step('Export and upload to TestFlight').run, /allowProvisioning|authenticationKey|CODE_SIGN_STYLE=Automatic/);
    assert.match(step('Export and upload to TestFlight').run, /apple-testflight-upload.py/);
    assert.match(step('Archive (unsigned dry run)').run, /CODE_SIGNING_ALLOWED=NO/);
    for (const s of steps.filter(s => s.run)) assert.equal(spawnSync('bash', ['-n'], { input: s.run }).status, 0, s.name);
  }
});

test('native trust checks use explicit leaf verification rather than -v enumeration, for both certificate types', () => {
  writeFileSync(path.join(dir, 'keychain-password.txt'), 'synthetic-password', { mode: 0o600 });
  for (const cert of [record, installer]) {
    const candidate = certificateInfo(cert, team), calls = [];
    const native = new Native(dir, '/isolated/ci.keychain-db', dir, team, (exe, args) => {
      calls.push(args);
      if (args[0] === 'find-identity') return `1) ${candidate.fingerprint} "${candidate.name}"\n0 valid identities found`;
      assert.equal(args[0], 'verify-cert');
      assert.equal(new X509Certificate(readFileSync(args[args.indexOf('-c') + 1])).fingerprint, candidate.cert.fingerprint);
      assert.equal(args[args.indexOf('-p') + 1], cert === record ? 'codeSign' : 'basic');
      assert.equal(args[args.indexOf('-k') + 1], '/isolated/ci.keychain-db');
      return '';
    });
    assert.ok(native.identities().has(candidate.fingerprint)); assert.equal(native.verifyIdentity(candidate), true);
    assert.ok(calls.every(c => !c.includes('-v')));
    assert.equal(existsSync(path.join(dir, `verify-${candidate.type}.cer`)), false);
  }
});

test('pinned intermediate import is idempotent and a checksum mismatch never reaches security import', async () => {
  const cert = info.cert, file = 'SyntheticIntermediate.cer', bytes = cert.raw;
  let pem = '', imports = 0;
  const native = new Native(dir, '/isolated/ci.keychain-db', dir, team, (_exe, args) => {
    if (args[0] === 'find-certificate') return pem;
    if (args[0] === 'find-identity') return '0 identities found';
    if (args[0] === 'set-key-partition-list') assert.fail('Public-only import must not partition an empty keychain');
    assert.equal(args[0], 'import'); imports++; pem = cert.toString(); return '';
  });
  const hashes = { [file]: createHash('sha256').update(bytes).digest('hex') };
  await native.intermediates(async () => new Response(bytes), hashes);
  await native.intermediates(() => assert.fail('Must use cached public certificate'), hashes);
  assert.equal(imports, 1);
  writeFileSync(path.join(dir, file), 'wrong certificate');
  await assert.rejects(native.intermediates(() => assert.fail('No download for cached file'), hashes), /checksum/);
  assert.equal(imports, 1);
});

test('partition setup skips empty caches and counts a cached installer private identity', () => {
  const calls = [], candidate = certificateInfo(installer, team);
  let identities = '0 identities found';
  const native = new Native(dir, '/ci.keychain-db', dir, team, (exe, args, options) => {
    calls.push(args);
    assert.equal(exe, 'security'); assert.equal(args.at(-1), '/ci.keychain-db');
    if (args[0] === 'find-identity') { assert.deepEqual(args, ['find-identity', '-p', 'basic', '/ci.keychain-db']); return identities; }
    assert.equal(args[0], 'set-key-partition-list'); assert.equal(options?.allowedStatuses, undefined);
    return '';
  });
  assert.equal(native.partition(true), false);
  assert.throws(() => native.partition(), /No private-key identity was found after import/);
  assert.equal(calls.filter(c => c[0] === 'set-key-partition-list').length, 0);
  identities = `1) ${candidate.fingerprint} "${candidate.name}"\n0 valid identities found`;
  assert.equal(native.partition(true), true);
  assert.equal(calls.filter(c => c[0] === 'set-key-partition-list').length, 1);
});

test('only the exact missing-item error with a confirmed empty cache may be ignored before import', () => {
  for (const status of [1, 44]) for (const empty of [true, false]) for (const allowEmpty of [true, false]) {
    let failed = false;
    const error = new BuildNumberError('native tool', `security failed (exit ${status}).`, {
      command: ['security', 'set-key-partition-list'], stderrTail: 'security: SecItemCopyMatching: The specified item could not be found in the keychain.',
    });
    const native = new Native(dir, '/ci.keychain-db', dir, team, (_exe, args) => {
      if (args[0] === 'find-identity') return failed && empty ? '0 identities found' : `1) ${info.fingerprint} "${info.name}"`;
      assert.equal(args[0], 'set-key-partition-list'); failed = true; throw error;
    });
    if (allowEmpty && empty) assert.equal(native.partition(allowEmpty), false);
    else assert.throws(() => native.partition(allowEmpty), actual => actual === error);
  }
  for (const stderrTail of ['User interaction is not allowed', 'errSecInternalComponent', 'security: an unexpected error']) {
    const error = new BuildNumberError('native tool', 'security failed (exit 1).', { command: ['security', 'set-key-partition-list'], stderrTail });
    const native = new Native(dir, '/ci.keychain-db', dir, team, (_exe, args) => {
      if (args[0] === 'find-identity') return `1) ${info.fingerprint} "${info.name}"`;
      throw error;
    });
    assert.throws(() => native.partition(true), actual => actual === error);
  }
});

test('fresh distribution and installer certificates are imported before mandatory partition setup', async () => {
  for (const record of [fixture('fresh-distribution'), fixture('fresh-installer', 'MAC_INSTALLER_DISTRIBUTION')]) {
    const folder = mkdtempSync(path.join(dir, 'fresh-cache-'));
    writeFileSync(path.join(folder, 'keychain-password.txt'), 'synthetic-password', { mode: 0o600 });
    const candidate = certificateInfo(record, team), events = [];
    let imported = false;
    const native = new Native(folder, '/ci.keychain-db', folder, team, (exe, args) => {
      if (exe === 'openssl') { events.push('pkcs12'); writeFileSync(args[args.indexOf('-out') + 1], 'synthetic', { mode: 0o600 }); return ''; }
      assert.equal(exe, 'security');
      if (args[0] === 'find-identity') return imported ? `1) ${candidate.fingerprint} "${candidate.name}"` : '0 identities found';
      if (args[0] === 'import') { events.push('import'); imported = true; return ''; }
      if (args[0] === 'set-key-partition-list') { assert.ok(imported); events.push('partition'); return ''; }
      if (args[0] === 'verify-cert') { events.push('verify'); return ''; }
      assert.fail('Unexpected signing operation');
    });
    native.pending = () => { events.push('key-and-csr'); return record; };
    assert.equal(native.partition(true), false);
    const api = { call: async (url, method, request) => {
      assert.equal(url, '/v1/certificates'); assert.equal(method, 'POST');
      assert.equal(request.attributes.certificateType, record.attributes.certificateType);
      assert.equal(request.attributes.csrContent, record.csr); events.push('create-certificate'); return { data: record };
    } };
    await ensureCertificate(api, native, record.attributes.certificateType, team, []);
    assert.deepEqual(events, ['key-and-csr', 'create-certificate', 'pkcs12', 'import', 'partition', 'verify']);
    assert.equal(readdirSync(folder).some(name => name.startsWith('pkcs12-')), false);
  }
});

function archiveFixture(mac = false, extension = false, nativeAppleSignIn = true) {
  const folder = mkdtempSync(path.join(dir, 'archive-')), app = path.join(folder, 'Products/Applications/Swarm.app');
  const bundleId = mac ? 'so.swarms.app.macos' : target.bundle;
  const plist = object => spawnSync('python3', ['-c', 'import sys,json,plistlib; sys.stdout.buffer.write(plistlib.dumps(json.load(sys.stdin)))'], { input: JSON.stringify(object) }).stdout;
  const requested = { ...(nativeAppleSignIn ? { 'com.apple.developer.applesignin': ['Default'] } : {}), ...(mac ? { 'com.apple.security.app-sandbox': true, 'com.apple.security.network.client': true } : {}) };
  const plan = { team, fingerprint: info.fingerprint, profiles: {} }, profiles = new Map();
  function add(bundle, id) {
    const infoPath = path.join(bundle, mac ? 'Contents/Info.plist' : 'Info.plist');
    mkdirSync(path.dirname(infoPath), { recursive: true });
    writeFileSync(infoPath, plist({ CFBundleIdentifier: id, CFBundleExecutable: 'Swarm' }));
    const appId = `${team}.${id}`;
    plan.profiles[id] = { appId, uuid: id + '-uuid', entitlements: requested };
    profiles.set(bundle, { UUID: id + '-uuid', TeamIdentifier: [team], ApplicationIdentifierPrefix: [team], ExpirationDate: future,
      DeveloperCertificates: [record.attributes.certificateContent], Entitlements: { ...(nativeAppleSignIn ? { 'com.apple.developer.applesignin': ['Default'] } : {}),
        'com.apple.developer.team-identifier': team, [mac ? 'com.apple.application-identifier' : 'application-identifier']: appId } });
  }
  add(app, bundleId);
  if (extension) add(path.join(app, 'PlugIns/Widget.appex'), bundleId + '.widget');
  writeFileSync(path.join(folder, 'manual-signing-plan.json'), JSON.stringify(plan));
  const calls = [], state = { signing: info, signedTeam: team, debugging: false, badProfile: false, badNested: false, mutate: () => {} };
  const run = (exe, args, options = {}) => {
    calls.push({ exe, args, options });
    const arch = args[args.indexOf('--architecture') + 1];
    if (exe === 'lipo') {
      assert.ok(args[1].endsWith(mac ? '/Contents/MacOS/Swarm' : '/Swarm'));
      return mac ? 'arm64 x86_64' : 'arm64';
    }
    if (exe === 'security') {
      const bundle = args.at(-1).replace(mac ? '/Contents/embedded.provisionprofile' : '/embedded.mobileprovision', '');
      return plist({ ...profiles.get(bundle), ...(state.badProfile ? { UUID: 'another-profile' } : {}) });
    }
    if (args.includes('--verify')) {
      for (const flag of ['--deep', '--strict', '--all-architectures']) assert.ok(args.includes(flag));
      if (state.badNested) throw new Error('Nested framework signature is invalid');
      return '';
    }
    assert.ok(['arm64', 'x86_64'].includes(arch), 'Every display operation selects an architecture');
    assert.equal(args.includes('--extract-certificates'), false, 'Optional extraction prefix must be bound with =');
    const extract = args.find(arg => arg.startsWith('--extract-certificates='));
    if (extract) { if (!state.skipExtraction) writeFileSync(extract.slice('--extract-certificates='.length) + '0', state.signing.cert.raw); return ''; }
    if (args.includes('--entitlements')) {
      assert.equal(args[args.indexOf('--entitlements') + 1], ':-'); assert.notEqual(options.stderr, true);
      const profile = profiles.get(args.at(-1));
      const entitlements = { ...requested, ...profile.Entitlements, 'get-task-allow': state.debugging };
      state.mutate(entitlements, arch); return plist(entitlements);
    }
    if (args.includes('--display')) {
      assert.equal(options.stderr, true);
      return `Authority=Apple Distribution: Synthetic\nTeamIdentifier=${state.signedTeam}\n`;
    }
    assert.fail('Unexpected native command');
  };
  return { folder, app, state, calls, verify: () => verifyArchive(folder, folder, run) };
}

test('archive verifier uses joined certificate prefixes, correct output streams and every Mac architecture', () => {
  const f = archiveFixture(true);
  f.verify();
  assert.deepEqual(f.calls.filter(c => c.args.includes('--entitlements')).map(c => c.args[c.args.indexOf('--architecture') + 1]), ['arm64', 'x86_64']);
  assert.deepEqual(readdirSync(f.folder).filter(n => n.startsWith('archive-certificate-')), []);
  for (const mutate of [e => delete e['com.apple.security.app-sandbox'], e => e['com.apple.security.network.client'] = false,
    e => e['com.apple.security.cs.allow-jit'] = true, e => e['com.apple.developer.applesignin'] = [], e => e['get-task-allow'] = true]) {
    f.state.mutate = (e, arch) => { if (arch === 'x86_64') mutate(e); };
    assert.throws(f.verify, /sandbox|entitlement|debugging/);
  }
});

test('archive verifier still rejects wrong certificate/team/profile and deep nested signature failures', () => {
  const f = archiveFixture(); f.verify();
  f.state.skipExtraction = true; assert.throws(f.verify, /did not extract/);
  assert.deepEqual(readdirSync(f.folder).filter(n => n.startsWith('archive-certificate-')), []);
  f.state.skipExtraction = false;
  f.state.signing = certificateInfo(other, team); assert.throws(f.verify, /differs from the selected/);
  assert.deepEqual(readdirSync(f.folder).filter(n => n.startsWith('archive-certificate-')), []);
  f.state.signing = info; f.state.signedTeam = 'OTHERTEAM1'; assert.throws(f.verify, /identity\/team/);
  f.state.signedTeam = team; f.state.debugging = true; assert.throws(f.verify, /permits debugging/);
  f.state.debugging = false; f.state.badProfile = true; assert.throws(f.verify, /different provisioning profile/);
  f.state.badProfile = false; f.state.badNested = true; assert.throws(f.verify, /Nested framework signature/);
});

test('Mac archive without the unauthorized native Apple sign-in entitlement still verifies', () => {
  const f = archiveFixture(true, false, false); f.verify();
  f.state.mutate = e => { e['com.apple.developer.applesignin'] = ['Default']; };
  assert.throws(f.verify, /Unexpected signed entitlement/);
});

test('embedded app extensions receive their own profile and per-architecture checks', () => {
  const f = archiveFixture(false, true); f.verify();
  const bundles = f.calls.filter(c => c.exe === 'codesign' && c.args.includes('--entitlements')).map(c => c.args.at(-1));
  assert.deepEqual(bundles, [f.app, path.join(f.app, 'PlugIns/Widget.appex')]);
});

test('Mac profile can disable only Apple sign-in; iOS still requires its grant', () => {
  const key = 'com.apple.developer.applesignin';
  const mac = { ...target, bundle: 'so.swarms.app.macos', entitlements: { ...target.entitlements, 'com.apple.security.app-sandbox': true } };
  const original = structuredClone(mac.entitlements), warnings = [];
  const grants = { 'com.apple.application-identifier': `${team}.${mac.bundle}`, 'com.apple.developer.team-identifier': team };
  const profile = { TeamIdentifier: [team], ApplicationIdentifierPrefix: [team], ExpirationDate: future, DeveloperCertificates: [record.attributes.certificateContent], Entitlements: grants };
  const effective = signingEntitlements('mac', mac.entitlements, grants, message => warnings.push(message));
  assert.deepEqual(mac.entitlements, original);
  assert.deepEqual(effective, { 'com.apple.security.app-sandbox': true });
  assert.match(warnings[0], /::warning::Native Sign in with Apple is disabled/);
  assert.equal(profileCheck(profile, { ...mac, entitlements: effective }, info, team), `${team}.${mac.bundle}`);
  assert.deepEqual(signingEntitlements('mac', original, { [key]: ['Default'] }, () => assert.fail('No warning for authorized grant')), original);
  assert.deepEqual(signingEntitlements('ios', target.entitlements, {}, () => assert.fail('iOS never strips the entitlement')), target.entitlements);
  const iosProfile = { ...profile, Entitlements: { ...grants, 'com.apple.application-identifier': `${team}.${target.bundle}` } };
  assert.throws(() => profileCheck(iosProfile, target, info, team), /does not authorize com.apple.developer.applesignin/);
});

test('Mac missing Apple capability may proceed to profile selection but all other capabilities and iOS stay required', async () => {
  const mac = { bundle: 'so.swarms.app.macos', entitlements: { 'com.apple.developer.applesignin': ['Default'] } };
  const api = { all: async url => url.includes('Capabilities') ? [] : [{ id: 'mac', attributes: { identifier: mac.bundle } }] };
  assert.equal((await findBundle(api, mac, 'mac')).id, 'mac');
  await assert.rejects(findBundle(api, mac, 'ios'), /APPLE_ID_AUTH/);
  await assert.rejects(findBundle(api, { ...mac, entitlements: { ...mac.entitlements, 'aps-environment': 'production' } }, 'mac'), /PUSH_NOTIFICATIONS/);
});


test('every keychain tool is preceded by the shared unlock helper and security cannot read a terminal or hang', () => {
  for (const tool of ['security', 'codesign', 'productbuild', 'xcodebuild', 'altool']) {
    const calls = [], env = { APPLE_SIGNING_KEYCHAIN: '/synthetic/ci.keychain-db' };
    const execute = (exe, args, options) => { calls.push({ exe, args, options }); return { status: 0, stdout: '', stderr: '' }; };
    command(tool, tool === 'security' ? ['find-identity'] : ['--test'], { env }, execute);
    assert.equal(calls[0].exe, 'python3'); assert.equal(calls[0].args.at(-1), 'unlock');
    assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(calls[0].options.timeout, 120000);
    assert.equal(calls[1].exe, tool); assert.deepEqual(calls[1].options.stdio, ['ignore', 'pipe', 'pipe']);
    if (['security', 'codesign', 'productbuild'].includes(tool)) assert.equal(calls[1].options.timeout, 120000);
  }
  let calls = 0;
  assert.throws(() => command('codesign', ['--sign'], { env: { APPLE_SIGNING_KEYCHAIN: '/synthetic/ci.keychain-db' } }, () => {
    calls++; return { status: 1, stderr: '::error::CI keychain recovered. Rerun bootstrap.' };
  }), /Rerun bootstrap/);
  assert.equal(calls, 1, 'The native tool must not start after unlock fails');
});

test('native keychain interaction failures name remediation without emitting secret tool output', () => {
  for (const text of ['User interaction is not allowed', 'errSecInteractionNotAllowed', 'errSecInternalComponent']) {
    assert.throws(() => command('security', ['import', 'secret-file', '-P', 'synthetic-password'], {}, () => ({ status: 1, stderr: text + ' synthetic-password' })), error => {
      assert.match(error.message, /refused noninteractive signing/); assert.doesNotMatch(error.message, /synthetic-password/); return true;
    });
  }
});

test('native failures report exact flags and bounded stderr while redacting home paths and credentials', () => {
  const env = { HOME: '/Users/owner', SYNTHETIC_TOKEN: 'opaque-sensitive-value' };
  const stderr = 'old line\n'.repeat(30) + '/Users/owner/work/Swarm.app: errSecInternalComponent\npassword=synthetic-password\nopaque-sensitive-value\n';
  assert.throws(() => command('codesign', ['--display', '--architecture', 'x86_64', '/Users/owner/work/Swarm.app'], { env }, () => ({ status: 1, stderr })), error => {
    assert.deepEqual(error.diagnostic.command, ['codesign', '--display', '--architecture', 'x86_64', '[HOME]/work/Swarm.app']);
    assert.match(error.diagnostic.stderrTail, /errSecInternalComponent/);
    assert.doesNotMatch(JSON.stringify(error.diagnostic), /Users\/owner|synthetic-password|opaque-sensitive-value/);
    assert.ok(error.diagnostic.stderrTail.split('\n').length <= 20); return true;
  });
  for (const [args, secret] of [[['import', 'identity.p12', '-P', 'opaque-import-pass'], 'opaque-import-pass'],
    [['set-key-partition-list', '-k', 'opaque-cache-pass', '/Users/owner/ci.keychain-db'], 'opaque-cache-pass']]) {
    assert.throws(() => command('security', args, { env }, () => ({ status: 1, stderr: `security failed: ${secret}` })), error => {
      assert.doesNotMatch(JSON.stringify(error.diagnostic), new RegExp(secret));
      assert.equal(error.diagnostic.command[0], 'security'); assert.equal(error.diagnostic.command[1], args[0]); return true;
    });
  }
});
