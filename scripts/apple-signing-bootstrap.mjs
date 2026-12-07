#!/usr/bin/env node
// Manual App Store signing only. This client deliberately has no DELETE/PATCH path.
import { X509Certificate, createHash, createPrivateKey, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { appleToken, BuildNumberError, safeBuildNumberDiagnostic } from './apple-ios-build-number.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://api.appstoreconnect.apple.com';
const issuedTokens = new Set();
export const TYPES = ['DISTRIBUTION', 'MAC_INSTALLER_DISTRIBUTION'];
const INTERMEDIATES = {
  'AppleWWDRCAG3.cer': 'dcf21878c77f4198e4b4614f03d696d89c66c66008d4244e1b99161aac91601f',
  'AppleWWDRCAG6.cer': 'bdd4ed6e74691f0c2bfd01be0296197af1379e0418e2d300efa9c3bef642ca30',
};
const fail = (stage, message, details = {}) => { throw new BuildNumberError(stage, message, details); };
const check = (condition, stage, message) => { if (!condition) fail(stage, message); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const future = value => Number.isFinite(Date.parse(value)) && Date.parse(value) > Date.now() + 3600_000;

export function nativeDiagnostic(executable, args, stderr, env = process.env) {
  const report = spawnSync('python3', [path.join(ROOT, 'scripts/apple_tool_diagnostics.py')], {
    encoding: 'utf8', input: JSON.stringify({ argv: [executable, ...args], stderr: String(stderr || ''), env,
      secrets: [...issuedTokens] }), maxBuffer: 1024 * 1024, timeout: 10_000,
  });
  try { if (report.status === 0) return JSON.parse(report.stdout); } catch { /* No raw fallback. */ }
  return { detail: 'Sanitized native-tool diagnostic unavailable.' };
}
export function command(executable, args = [], options = {}, execute = spawnSync) {
  const { allowedStatuses = [0], stderr: useStderr, ...spawnOptions } = options;
  const environment = spawnOptions.env || process.env;
  const signingTool = ['security', 'codesign', 'productbuild', 'xcodebuild', 'altool'].includes(path.basename(executable));
  if (environment.APPLE_SIGNING_KEYCHAIN && signingTool) {
    const unlocked = execute('python3', [path.join(ROOT, 'scripts/apple-signing-keychain.py'), 'unlock'], {
      encoding: 'utf8', env: environment, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000,
    });
    if (unlocked.status !== 0) {
      const detail = String(unlocked.stderr || '').split('\n').filter(line => line.startsWith('::error::')).join(' ').slice(0, 2000);
      fail('keychain unlock', detail || 'CI keychain unlock failed or timed out; rerun bootstrap. No native signing operation was started.');
    }
  }
  const bounded = ['security', 'codesign', 'productbuild'].includes(path.basename(executable));
  const result = execute(executable, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    ...(bounded ? { timeout: 120_000 } : {}), ...spawnOptions,
    ...(options.input === undefined ? { stdio: ['ignore', 'pipe', 'pipe'] } : {}),
  });
  if (!allowedStatuses.includes(result.status)) {
    const interaction = /User interaction is not allowed|errSecInteractionNotAllowed|errSecInternalComponent/i.test(String(result.stderr || ''));
    fail('native tool', interaction ? `${path.basename(executable)} refused noninteractive signing. Restore CI signing state and rerun bootstrap; never enter a login-keychain password.` :
      `${path.basename(executable)} failed (exit ${result.status ?? 'unavailable or timed out'}).`,
      nativeDiagnostic(executable, args, result.stderr, environment));
  }
  return useStderr ? result.stderr : result.stdout;
}

export function writeJSON(file, data) {
  const temporary = `${file}.${randomBytes(6).toString('hex')}`;
  fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}
export class AppleAPI {
  constructor(token, request = fetch) { this.token = token; this.request = request; }
  async call(url, method = 'GET', data) {
    const parsed = new URL(url, ORIGIN);
    check(parsed.origin === ORIGIN && parsed.pathname.startsWith('/v1/'), 'Apple API', 'Unexpected API origin/path.');
    check(method === 'GET' || (method === 'POST' && (['/v1/certificates', '/v1/profiles'].includes(parsed.pathname) || (parsed.pathname === '/v1/bundleIdCapabilities' && data?.type === 'bundleIdCapabilities' && data?.attributes?.capabilityType === 'PUSH_NOTIFICATIONS'))), 'Apple API', 'Only read, certificate/profile creation and push capability requests are permitted.');
    let response, body;
    const token = this.token(); issuedTokens.add(token);
    try { response = await this.request(parsed.href, { method, redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' }, ...(data ? { body: JSON.stringify({ data }) } : {}) }); }
    catch { fail('Apple API', 'Request failed before a response; no automatic creation retry.'); }
    try { body = await response.json(); } catch { /* Never emit a raw response. */ }
    if (!response.ok) fail('Apple API', `HTTP ${response.status} from ${parsed.pathname}.`, { httpStatus: response.status, appleErrors: (Array.isArray(body?.errors) ? body.errors : []).map(e => Object.fromEntries(['status', 'code', 'title', 'detail'].filter(k => ['string', 'number'].includes(typeof e?.[k])).map(k => [k, e[k]]))) });
    check(body && 'data' in body, 'Apple API', 'Invalid API response.');
    return body;
  }
  async all(url) {
    const items = [], seen = new Set();
    while (url) {
      check(!seen.has(url), 'Apple API', 'Repeated pagination URL.'); seen.add(url);
      const body = await this.call(url);
      check(Array.isArray(body.data), 'Apple API', 'Expected a collection.');
      items.push(...body.data); url = body.links?.next;
    }
    return items;
  }
}
export function certificateInfo(record, team) {
  const cert = new X509Certificate(Buffer.from(record.attributes.certificateContent, 'base64'));
  check(cert.subject.split('\n').includes(`OU=${team}`), 'certificate', 'Certificate team differs from APPLE_TEAM_ID.');
  const name = cert.subject.split('\n').find(line => line.startsWith('CN='))?.slice(3) || '';
  const type = record.attributes.certificateType;
  check(type === 'DISTRIBUTION' ? name.startsWith('Apple Distribution:') : /^(Mac Installer Distribution|3rd Party Mac Developer Installer):/.test(name), 'certificate', 'Unexpected distribution certificate common name.');
  check(future(cert.validTo), 'certificate', 'Distribution certificate is expired or expires within one hour.');
  return { id: record.id, type, name, fingerprint: cert.fingerprint.replaceAll(':', ''), cert, content: record.attributes.certificateContent };
}
export async function ensureCertificate(api, native, type, team, inventory) {
  check(TYPES.includes(type), 'certificate', 'Only distribution certificates may be created.');
  const candidates = [];
  for (let record of inventory.filter(c => c.attributes.certificateType === type && future(c.attributes.expirationDate))) {
    if (!record.attributes.certificateContent) record = (await api.call(`/v1/certificates/${encodeURIComponent(record.id)}`)).data;
    candidates.push(certificateInfo(record, team));
  }
  const all = native.identities();
  for (const candidate of candidates) {
    if (all.has(candidate.fingerprint)) {
      check(native.verifyIdentity(candidate), 'certificate', 'The cached identity exists but is not trusted. Check the Apple intermediate chain; no new certificate was created.');
      native.remember(candidate); native.clearPending(type); return candidate;
    }
  }
  // Persist the key/CSR before POST. A lost API response can be recovered by
  // matching the same public key on the next run, without issuing another cert.
  const pending = native.pending(type);
  let chosen = candidates.find(c => c.cert.checkPrivateKey(createPrivateKey(pending.key)));
  if (!chosen) {
    let record;
    try { record = (await api.call('/v1/certificates', 'POST', { type: 'certificates', attributes: { certificateType: type, csrContent: pending.csr } })).data; }
    catch (error) {
      if (error instanceof BuildNumberError) {
        error.diagnostic.message += ' Certificate creation failed; inspect the existing inventory. No certificate was revoked.';
        error.diagnostic.existingCertificates = inventory.map(c => ({ id: c.id, type: c.attributes.certificateType, name: c.attributes.name || c.attributes.displayName, expiry: c.attributes.expirationDate }));
      }
      throw error;
    }
    if (!record.attributes.certificateContent) record = (await api.call(`/v1/certificates/${encodeURIComponent(record.id)}`)).data;
    chosen = certificateInfo(record, team);
    check(chosen.cert.checkPrivateKey(createPrivateKey(pending.key)), 'certificate', 'Created certificate does not match the pending private key.');
  }
  native.importIdentity(chosen, pending);
  check(native.identities().has(chosen.fingerprint) && native.verifyIdentity(chosen), 'certificate', 'Imported distribution identity failed certificate verification in the CI keychain. No certificate was revoked.');
  native.remember(chosen); native.clearPending(type);
  return chosen;
}
export function requiredCapabilities(entitlements) {
  const result = [];
  if (entitlements['com.apple.developer.applesignin']) result.push('APPLE_ID_AUTH');
  if (entitlements['aps-environment'] || entitlements['com.apple.developer.aps-environment']) result.push('PUSH_NOTIFICATIONS');
  if (entitlements['com.apple.security.application-groups']) result.push('APP_GROUPS');
  if (entitlements['com.apple.developer.associated-domains']) result.push('ASSOCIATED_DOMAINS');
  return result;
}
export async function findBundle(api, target, platform = 'ios') {
  const items = await api.all(`/v1/bundleIds?filter[identifier]=${encodeURIComponent(target.bundle)}&limit=200`);
  const exact = items.filter(item => item.attributes.identifier === target.bundle);
  check(exact.length === 1, 'bundle ID', `Expected an existing App ID for ${target.bundle}; found ${exact.length} exact matches. Create/configure this App ID on the owner side.`);
  // Live ASC rejects limit on this relationship despite the published OpenAPI schema.
  const capabilities = await api.all(`/v1/bundleIds/${encodeURIComponent(exact[0].id)}/bundleIdCapabilities`);
  const enabled = new Set(capabilities.map(c => c.attributes.capabilityType));
  const missing = requiredCapabilities(target.entitlements).filter(capability =>
    !(platform === 'mac' && capability === 'APPLE_ID_AUTH') && !enabled.has(capability));
  check(!missing.length, 'capabilities', `${target.bundle} is missing capabilities: ${missing.join(', ')}. No App ID or capability was changed.`);
  return exact[0];
}
export async function ensureProfile(api, target, bundle, certificate, platform) {
  const type = platform === 'ios' ? 'IOS_APP_STORE' : 'MAC_APP_STORE';
  const base = `swarm-ci ${type} ${target.bundle}`;
  const profiles = await api.all(`/v1/profiles?filter[profileType]=${type}&limit=200`);
  const owned = profiles.filter(p => p.attributes.name === base || p.attributes.name.startsWith(base + ' '));
  for (let profile of owned.filter(p => p.attributes.profileState === 'ACTIVE' && future(p.attributes.expirationDate))) {
    const linkedBundle = (await api.call(`/v1/profiles/${encodeURIComponent(profile.id)}/bundleId`)).data;
    const certs = await api.all(`/v1/profiles/${encodeURIComponent(profile.id)}/certificates`);
    if (linkedBundle.id !== bundle.id || certs.length !== 1 || certs[0].id !== certificate.id) continue;
    if (!profile.attributes.profileContent) profile = (await api.call(`/v1/profiles/${encodeURIComponent(profile.id)}`)).data;
    return profile;
  }
  const name = owned.length ? `${base} ${Date.now()}-${randomBytes(3).toString('hex')}` : base;
  let created = (await api.call('/v1/profiles', 'POST', { type: 'profiles', attributes: { name, profileType: type }, relationships: {
    bundleId: { data: { type: 'bundleIds', id: bundle.id } }, certificates: { data: [{ type: 'certificates', id: certificate.id }] },
  } })).data;
  if (!created.attributes.profileContent) created = (await api.call(`/v1/profiles/${encodeURIComponent(created.id)}`)).data;
  return created;
}
export function signingEntitlements(platform, requested, grants, warn = console.warn) {
  const result = { ...requested };
  if (platform === 'mac' && 'com.apple.developer.applesignin' in result &&
      JSON.stringify(grants['com.apple.developer.applesignin']) !== JSON.stringify(['Default'])) {
    delete result['com.apple.developer.applesignin'];
    warn('::warning::Native Sign in with Apple is disabled in this Mac build because the App Store profile does not authorize it');
  }
  return result;
}
export function profileCheck(profile, target, certificate, team) {
  const grants = profile.Entitlements || {}, prefix = profile.ApplicationIdentifierPrefix?.[0];
  check(JSON.stringify(profile.TeamIdentifier) === JSON.stringify([team]) && grants['com.apple.developer.team-identifier'] === team, 'profile', `Profile team mismatch for ${target.bundle}.`);
  check(future(profile.ExpirationDate) && !profile.ProvisionsAllDevices && !profile.ProvisionedDevices, 'profile', `An unexpired App Store distribution profile is required for ${target.bundle}.`);
  const appId = `${prefix}.${target.bundle}`;
  check((grants['application-identifier'] || grants['com.apple.application-identifier']) === appId, 'profile', `Profile application identifier mismatch for ${target.bundle}.`);
  check(!grants['get-task-allow'] && !grants['com.apple.security.get-task-allow'], 'profile', 'Development profiles are forbidden.');
  check(profile.DeveloperCertificates?.some(c => new X509Certificate(Buffer.from(c, 'base64')).fingerprint.replaceAll(':', '') === certificate.fingerprint), 'profile', 'Profile does not authorize the selected distribution certificate.');
  for (const [key, value] of Object.entries(target.entitlements)) {
    if (key.startsWith('com.apple.security.') && !['com.apple.security.application-groups', 'com.apple.security.get-task-allow'].includes(key)) continue;
    const expected = JSON.stringify(value).replaceAll('$(AppIdentifierPrefix)', prefix + '.').replaceAll('$(TeamIdentifierPrefix)', team + '.').replaceAll('$(PRODUCT_BUNDLE_IDENTIFIER)', target.bundle);
    check(JSON.stringify(grants[key]) === expected, 'capabilities', `Profile for ${target.bundle} does not authorize ${key}. Configure the App ID/capability on the owner side.`);
  }
  return appId;
}
export function targetGraph(project, rootName) {
  const objects = project.objects;
  const root = Object.keys(objects).find(id => objects[id].isa === 'PBXNativeTarget' && objects[id].name === rootName);
  check(root, 'targets', `Missing archive target ${rootName}.`);
  const visited = new Set(), targets = [];
  function walk(id) {
    if (visited.has(id)) return; visited.add(id);
    const target = objects[id];
    check(target?.isa === 'PBXNativeTarget', 'targets', 'An external target dependency needs explicit manual-signing configuration.');
    if (/application|app-extension|watchkit/.test(target.productType)) targets.push({ id, ...target });
    for (const dependency of target.dependencies || []) { const dep = objects[dependency]; check(dep?.target, 'targets', `Unresolved embedded target dependency in ${target.name}.`); walk(dep.target); }
  }
  walk(root); return targets;
}
export function configureTargets(project, targets, profiles, fingerprint, team, keychain) {
  for (const target of targets) {
    const configurations = project.objects[project.objects[target.id].buildConfigurationList].buildConfigurations;
    for (const config of configurations) Object.assign(project.objects[config].buildSettings ||= {}, {
      CODE_SIGN_STYLE: 'Manual', CODE_SIGN_IDENTITY: fingerprint, DEVELOPMENT_TEAM: team,
      PROVISIONING_PROFILE_SPECIFIER: profiles[target.bundle].name,
      ...(target.entitlementsFile ? { CODE_SIGN_ENTITLEMENTS: target.entitlementsFile } : {}),
      OTHER_CODE_SIGN_FLAGS: `--keychain "${keychain}"`,
    });
    const attributes = project.objects[project.rootObject].attributes?.TargetAttributes?.[target.id];
    if (attributes) attributes.ProvisioningStyle = 'Manual';
  }
}
export function manualExportOptions(distribution, installer, profiles, team) {
  return { method: 'app-store-connect', destination: 'export', signingStyle: 'manual', signingCertificate: distribution.fingerprint,
    ...(installer ? { installerSigningCertificate: installer.fingerprint } : {}),
    provisioningProfiles: Object.fromEntries(Object.entries(profiles).map(([bundle, profile]) => [bundle, profile.name])),
    teamID: team, uploadSymbols: true, manageAppVersionAndBuildNumber: false };
}
const decodePlist = bytes => JSON.parse(command('python3', ['-c', 'import sys,plistlib,json,base64; print(json.dumps(plistlib.loads(sys.stdin.buffer.read()),default=lambda x:base64.b64encode(x).decode() if isinstance(x,bytes) else x.isoformat()))'], { input: bytes }));
const writePlist = (file, data) => fs.writeFileSync(file, command('python3', ['-c', 'import sys,json,plistlib; sys.stdout.buffer.write(plistlib.dumps(json.load(sys.stdin)))'], { input: JSON.stringify(data) }), { mode: 0o600 });

export class Native {
  constructor(cache, keychain, job, team, run = command) { Object.assign(this, { cache, keychain, job, team, run }); this.password = fs.readFileSync(path.join(cache, 'keychain-password.txt'), 'utf8'); }
  identities() {
    // As with Developer ID, -v enumeration may omit a usable imported identity.
    // Bind a local private-key identity by fingerprint, then verify its leaf separately.
    const text = this.run('security', ['find-identity', '-p', 'basic', this.keychain]);
    return new Set([...text.matchAll(/\b([A-Fa-f0-9]{40})\s+"/g)].map(m => m[1].toUpperCase()));
  }
  verifyIdentity(info) {
    const file = path.join(this.job, `verify-${info.type}.cer`);
    try {
      fs.writeFileSync(file, info.cert.raw, { mode: 0o600 });
      this.run('security', ['verify-cert', '-c', file, '-p', info.type === 'DISTRIBUTION' ? 'codeSign' : 'basic', '-k', this.keychain]);
      return true;
    } finally { fs.rmSync(file, { force: true }); }
  }
  pending(type) {
    const keyPath = path.join(this.cache, `pending-${type}.key`), csrPath = path.join(this.cache, `pending-${type}.csr`);
    if (!fs.existsSync(keyPath)) this.run('openssl', ['genrsa', '-out', keyPath, '2048']);
    fs.chmodSync(keyPath, 0o600);
    this.run('openssl', ['req', '-new', '-key', keyPath, '-out', csrPath, '-subj', '/CN=Swarm CI Distribution']);
    fs.chmodSync(csrPath, 0o600);
    return { keyPath, key: fs.readFileSync(keyPath), csr: fs.readFileSync(csrPath, 'utf8') };
  }
  clearPending(type) { for (const suffix of ['key', 'csr']) fs.rmSync(path.join(this.cache, `pending-${type}.${suffix}`), { force: true }); }
  remember(info) {
    const file = path.join(this.cache, 'state.json');
    const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { certificates: {} };
    saved.certificates[info.type] = { id: info.id, fingerprint: info.fingerprint, name: info.name, team: this.team };
    writeJSON(file, saved);
  }
  partition(allowEmpty = false) {
    // Intermediates contain no private keys. Use basic (not codesigning) so a
    // cached Mac installer identity counts too; never inspect another keychain.
    if (!this.identities().size) {
      check(allowEmpty, 'keychain', 'No private-key identity was found after import; cannot prepare noninteractive signing.');
      return false;
    }
    try {
      this.run('security', ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', this.password, this.keychain]);
    } catch (error) {
      // Some macOS versions return 1 rather than 44 for an empty keychain. Only
      // tolerate that exact condition during public-certificate setup, and only
      // after confirming the keychain became empty. Import/ACL errors stay fatal.
      if (allowEmpty && error instanceof BuildNumberError && error.diagnostic.stage === 'native tool' &&
          error.diagnostic.command?.[0] === 'security' && error.diagnostic.command?.[1] === 'set-key-partition-list' &&
          /^security: SecItemCopyMatching: The specified item could not be found in the keychain\.$/m.test(error.diagnostic.stderrTail || '') &&
          !this.identities().size) return false;
      throw error;
    }
    return true;
  }
  importIdentity(info, pending) {
    const directory = fs.mkdtempSync(path.join(this.job, 'pkcs12-'));
    try {
      const certificate = path.join(directory, 'certificate.pem'), p12 = path.join(directory, 'identity.p12');
      fs.writeFileSync(certificate, info.cert.toString(), { mode: 0o600 });
      const password = randomBytes(32).toString('base64');
      this.run('openssl', ['pkcs12', '-export', '-inkey', pending.keyPath, '-in', certificate, '-out', p12, '-passout', 'env:SWARM_CI_P12_PASSWORD', '-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1'], { env: { ...process.env, SWARM_CI_P12_PASSWORD: password } });
      this.run('security', ['import', p12, '-k', this.keychain, '-P', password, '-T', '/usr/bin/codesign', '-T', '/usr/bin/productbuild', '-T', '/usr/bin/security', '-T', '/usr/bin/xcodebuild']);
      this.partition();
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
  async intermediates(request = fetch, certificates = INTERMEDIATES) {
    for (const [name, digest] of Object.entries(certificates)) {
      const file = path.join(this.cache, name);
      let bytes = fs.existsSync(file) ? fs.readFileSync(file) : null;
      if (!bytes) { const response = await request(`https://www.apple.com/certificateauthority/${name}`, { redirect: 'error', signal: AbortSignal.timeout(30_000) }); check(response.ok, 'trust', 'Could not download an Apple intermediate.'); bytes = Buffer.from(await response.arrayBuffer()); }
      check(hash(bytes) === digest, 'trust', 'Apple intermediate checksum mismatch.');
      fs.writeFileSync(file, bytes, { mode: 0o600 });
      // Repeated runs must not fail on Security.framework's duplicate-item error.
      const existing = this.run('security', ['find-certificate', '-a', '-p', this.keychain], { allowedStatuses: [0, 44] });
      const fingerprint = new X509Certificate(bytes).fingerprint256;
      const present = [...existing.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)]
        .some(match => new X509Certificate(match[0]).fingerprint256 === fingerprint);
      if (!present) {
        this.run('security', ['import', file, '-k', this.keychain]);
        this.partition(true); // Skip until a private-key identity exists.
      }
    }
  }
}

export async function bootstrap(platform, env = process.env) {
  check(['ios', 'mac'].includes(platform), 'setup', 'Choose ios or mac.');
  const team = env.APPLE_TEAM_ID, job = env.APPLE_RUN_TEMP;
  check(/^[A-Z0-9]{10}$/.test(team || ''), 'setup', 'APPLE_TEAM_ID must be a ten-character team ID.');
  const projectPath = path.join(ROOT, 'apple', platform === 'ios' ? 'Swarm.xcodeproj' : 'SwarmAppStore.xcodeproj');
  const file = path.join(projectPath, 'project.pbxproj');
  const project = JSON.parse(command('plutil', ['-convert', 'json', '-o', '-', file]));
  const graph = targetGraph(project, platform === 'ios' ? 'Swarm-iOS' : 'Swarm-macOS-AppStore');
  const targets = graph.map(target => {
    const output = JSON.parse(command('xcodebuild', ['-project', projectPath, '-target', target.name, '-configuration', 'Release', '-showBuildSettings', '-json', 'CODE_SIGNING_ALLOWED=NO']));
    const settings = output.find(item => item.target === target.name)?.buildSettings;
    check(settings?.PRODUCT_BUNDLE_IDENTIFIER && !settings.PRODUCT_BUNDLE_IDENTIFIER.includes('$'), 'targets', `Cannot resolve bundle ID for ${target.name}.`);
    const entitlements = settings.CODE_SIGN_ENTITLEMENTS ? decodePlist(fs.readFileSync(path.resolve(settings.SRCROOT, settings.CODE_SIGN_ENTITLEMENTS))) : {};
    return { ...target, bundle: settings.PRODUCT_BUNDLE_IDENTIFIER, entitlements };
  });
  const key = fs.readFileSync(env.ASC_KEY_PATH);
  const api = new AppleAPI(() => appleToken(key, env.APP_STORE_CONNECT_KEY_ID, env.APP_STORE_CONNECT_ISSUER_ID));
  const bundles = [];
  for (const target of targets) bundles.push(await findBundle(api, target, platform));
  const { cache, keychain } = JSON.parse(command('python3', [path.join(ROOT, 'scripts/apple-signing-keychain.py'), 'begin']));
  env.APPLE_SIGNING_KEYCHAIN = keychain;
  const native = new Native(cache, keychain, job, team);
  await native.intermediates();
  const inventory = await api.all('/v1/certificates?limit=200');
  const distribution = await ensureCertificate(api, native, 'DISTRIBUTION', team, inventory);
  const installer = platform === 'mac' ? await ensureCertificate(api, native, 'MAC_INSTALLER_DISTRIBUTION', team, inventory) : null;
  native.partition();
  const profiles = {};
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i], record = await ensureProfile(api, target, bundles[i], distribution, platform);
    const profileFile = path.join(job, `profile-${i}.mobileprovision`);
    fs.writeFileSync(profileFile, Buffer.from(record.attributes.profileContent, 'base64'), { mode: 0o600 });
    const profile = decodePlist(command('security', ['cms', '-D', '-i', profileFile]));
    const effective = signingEntitlements(platform, target.entitlements, profile.Entitlements || {});
    if (JSON.stringify(effective) !== JSON.stringify(target.entitlements)) {
      target.entitlementsFile = path.join(job, `target-${i}.entitlements`);
      writePlist(target.entitlementsFile, effective);
      target.entitlements = effective;
    }
    const appId = profileCheck(profile, target, distribution, team);
    check(profile.Name === record.attributes.name, 'profile', 'Profile name does not match the API record.');
    command('python3', [path.join(ROOT, 'scripts/apple-signing-keychain.py'), 'install-profile', profileFile, platform, profile.UUID]);
    profiles[target.bundle] = { name: profile.Name, uuid: profile.UUID, appId, entitlements: target.entitlements,
      nativeSignInWithApple: JSON.stringify(target.entitlements['com.apple.developer.applesignin']) === JSON.stringify(['Default']) };
  }
  configureTargets(project, targets, profiles, distribution.fingerprint, team, keychain);
  writePlist(file, project);
  const options = path.join(job, 'ExportOptions.plist');
  writePlist(options, manualExportOptions(distribution, installer, profiles, team));
  writeJSON(path.join(job, 'manual-signing-plan.json'), { team, fingerprint: distribution.fingerprint, profiles });
  for (const [name, value] of Object.entries({ APPLE_SIGNING_KEYCHAIN: keychain, APPLE_DISTRIBUTION_IDENTITY: distribution.fingerprint, APPLE_EXPORT_OPTIONS: options })) {
    check(!/[\r\n]/.test(value), 'setup', 'Invalid signing path.'); fs.appendFileSync(env.GITHUB_ENV, `${name}=${value}\n`);
  }
  console.log(`Manual ${platform} signing prepared for ${targets.map(t => t.bundle).join(', ')}. No certificates or profiles were revoked/deleted.`);
}

export function verifyArchive(archive, job, run = command) {
  const plan = JSON.parse(fs.readFileSync(path.join(job, 'manual-signing-plan.json'))), found = new Set();
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const bundle = path.join(directory, entry.name);
      if (/\.(app|appex)$/.test(entry.name)) {
        const mac = fs.existsSync(path.join(bundle, 'Contents/Info.plist'));
        const info = decodePlist(fs.readFileSync(path.join(bundle, mac ? 'Contents/Info.plist' : 'Info.plist')));
        const expected = plan.profiles[info.CFBundleIdentifier];
        check(expected, 'archive', `Unexpected embedded app/extension ${info.CFBundleIdentifier}.`);
        check(typeof info.CFBundleExecutable === 'string' && /^[^/\\]+$/.test(info.CFBundleExecutable), 'archive', 'Bundle executable is missing or invalid.');
        found.add(info.CFBundleIdentifier);
        // Deep verification covers nested frameworks, dylibs and helpers across
        // all their slices. Display defaults to only the host slice, so select
        // each actual executable architecture explicitly for the remaining checks.
        run('codesign', ['--verify', '--deep', '--strict', '--all-architectures', bundle]);
        const executable = path.join(bundle, mac ? 'Contents/MacOS' : '', info.CFBundleExecutable);
        const architectures = [...new Set(run('lipo', ['-archs', executable]).trim().split(/\s+/))];
        check(architectures.length > 0 && architectures.every(arch => /^[A-Za-z0-9_]+$/.test(arch)), 'archive', 'Invalid executable architecture list.');
        const profile = decodePlist(run('security', ['cms', '-D', '-i', path.join(bundle, mac ? 'Contents/embedded.provisionprofile' : 'embedded.mobileprovision')]));
        check(profile.UUID === expected.uuid, 'archive', 'Archive embedded a different provisioning profile.');
        const requested = expected.entitlements || {};
        check(profileCheck(profile, { bundle: info.CFBundleIdentifier, entitlements: requested }, { fingerprint: plan.fingerprint }, plan.team) === expected.appId,
          'archive', 'Embedded profile application identifier differs from the signing plan.');
        const appPrefix = expected.appId.slice(0, -info.CFBundleIdentifier.length);
        const expanded = JSON.parse(JSON.stringify(requested).replaceAll('$(AppIdentifierPrefix)', appPrefix)
          .replaceAll('$(TeamIdentifierPrefix)', plan.team + '.').replaceAll('$(PRODUCT_BUNDLE_IDENTIFIER)', info.CFBundleIdentifier));
        for (const architecture of architectures) {
          const slice = ['--architecture', architecture];
          const details = run('codesign', ['--display', '--verbose=4', ...slice, bundle], { stderr: true }).split(/\r?\n/).map(line => line.trim());
          check(details.find(line => line.startsWith('Authority='))?.startsWith('Authority=Apple Distribution:') && details.includes(`TeamIdentifier=${plan.team}`),
            'archive', `Archive does not have the expected distribution identity/team (${architecture}).`);
          const certificates = fs.mkdtempSync(path.join(job, 'archive-certificate-'));
          try {
            const prefix = path.join(certificates, 'leaf-');
            // This option has an optional argument. A separate prefix can be
            // parsed as another input path; bind it using '=' instead.
            run('codesign', ['--display', ...slice, `--extract-certificates=${prefix}`, bundle]);
            check(fs.existsSync(prefix + '0'), 'archive', `codesign did not extract the signing certificate (${architecture}).`);
            check(new X509Certificate(fs.readFileSync(prefix + '0')).fingerprint.replaceAll(':', '') === plan.fingerprint,
              'archive', `Archive signing certificate differs from the selected CI identity (${architecture}).`);
          } finally { fs.rmSync(certificates, { recursive: true, force: true }); }
          // XML is on stdout for ':-'; codesign display diagnostics are on stderr.
          const entitlements = decodePlist(run('codesign', ['--display', ...slice, '--entitlements', ':-', bundle]));
          check(!entitlements['get-task-allow'] && !entitlements['com.apple.security.get-task-allow'], 'archive', 'Distribution archive permits debugging.');
          if (mac) check(entitlements['com.apple.security.app-sandbox'] === true, 'archive', `Mac App Store sandbox is missing (${architecture}).`);
          for (const [key, value] of Object.entries(expanded)) check(isDeepStrictEqual(entitlements[key], value), 'archive', `Signed entitlement differs from the profile-approved plan: ${key} (${architecture}).`);
          const automatic = new Set(['application-identifier', 'com.apple.application-identifier', 'com.apple.developer.team-identifier',
            'keychain-access-groups', 'get-task-allow', 'com.apple.security.get-task-allow', 'beta-reports-active']);
          check(Object.keys(entitlements).every(key => key in expanded || automatic.has(key)), 'archive', `Unexpected signed entitlement (${architecture}).`);
          check((entitlements['application-identifier'] || entitlements['com.apple.application-identifier']) === expected.appId && entitlements['com.apple.developer.team-identifier'] === plan.team, 'archive', 'Signed application/team identifier mismatch.');
          const groups = entitlements['keychain-access-groups'] || [];
          check(Array.isArray(groups) && groups.every(group => group === expected.appId || expanded['keychain-access-groups']?.includes(group)), 'archive', 'Unexpected shared keychain access.');
          if ('beta-reports-active' in entitlements) check(entitlements['beta-reports-active'] === profile.Entitlements['beta-reports-active'], 'archive', 'Beta reporting entitlement is not authorized by the profile.');
        }
      }
      visit(bundle);
    }
  }
  visit(path.join(archive, 'Products/Applications'));
  check(Object.keys(plan.profiles).every(bundle => found.has(bundle)), 'archive', 'An expected embedded app/extension was not archived.');
  console.log('Manual distribution archive identities, teams, entitlements and embedded profiles verified in every architecture.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  try {
    if (process.argv[2] === 'verify') verifyArchive(process.argv[3], process.env.APPLE_RUN_TEMP);
    else await bootstrap(process.argv[2]);
  } catch (error) {
    const values = [...issuedTokens, ...['APP_STORE_CONNECT_KEY_ID', 'APP_STORE_CONNECT_ISSUER_ID', 'APP_STORE_CONNECT_KEY_P8', 'APPLE_TEAM_ID'].map(k => process.env[k])];
    if (process.env.ASC_KEY_PATH && fs.existsSync(process.env.ASC_KEY_PATH)) values.push(fs.readFileSync(process.env.ASC_KEY_PATH, 'utf8'));
    console.error('::error::Manual signing: ' + safeBuildNumberDiagnostic(error, 'allocation', values));
    process.exitCode = 1;
  }
}
