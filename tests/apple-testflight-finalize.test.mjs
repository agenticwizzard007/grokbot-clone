import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { APPS, FinalizeAPI, finalize, main, reporter } from '../scripts/apple-testflight-finalize.mjs';

const failure = (status, code, detail) => Response.json({ errors: [{ status: String(status), code, title: 'Apple refusal', detail, headers: 'never emit this', source: { pointer: 'omit' } }], raw: 'do not emit' }, { status });
function fixture(options = {}) {
  const log = [], calls = [], groups = new Map(), testers = new Map(), membership = new Map();
  const apps = APPS.map((bundleId, index) => ({ id: `app${index}`, attributes: { bundleId } }));
  const builds = apps.map((app, index) => ({ id: `build${index}`, attributes: { version: index ? '1101' : '2401',
    processingState: options.initial?.[index] || 'VALID', usesNonExemptEncryption: options.encryption?.[index] ?? null,
    expired: options.expired?.[index] || false, uploadedDate: '2026-12-07T12:00:00Z' },
    relationships: { preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'version' + index } } } }));
  const users = [{ id: 'owner', attributes: { username: 'owner@example.net', firstName: 'Account', lastName: 'Holder', roles: ['ACCOUNT_HOLDER'] } },
    { id: 'admin', attributes: { username: 'admin@example.net', firstName: 'Team', lastName: 'Admin', roles: ['ADMIN'] } },
    { id: 'developer', attributes: { username: 'developer@example.net', roles: ['DEVELOPER'] } }];
  let serial = 0;
  const request = async (input, init) => {
    const url = new URL(input), method = init.method, data = init.body ? JSON.parse(init.body).data : undefined;
    calls.push({ url, method, data });
    assert.equal(url.origin, 'https://api.appstoreconnect.apple.com');
    assert.equal(init.redirect, 'error');
    const resource = url.pathname;
    if (options.refuseUsers && resource === '/v1/users') return failure(403, 'FORBIDDEN', 'User listing unavailable');
    if (resource === '/v1/users') return Response.json({ data: users });
    if (resource === '/v1/apps') return Response.json({ data: apps }); // Deliberately fuzzy bundle filter.
    if (resource === '/v1/builds') {
      assert.equal(url.searchParams.get('sort'), '-uploadedDate'); assert.equal(url.searchParams.get('limit'), '5');
      assert.equal(url.searchParams.get('include'), 'preReleaseVersion');
      const index = apps.findIndex(app => app.id === url.searchParams.get('filter[app]'));
      assert.ok(index >= 0);
      return Response.json({ data: [builds[index]], included: [{ type: 'preReleaseVersions', id: 'version' + index, attributes: { version: '1.2.0' } }] });
    }
    const index = builds.findIndex(build => resource === '/v1/builds/' + build.id);
    if (index >= 0) {
      assert.equal(url.search, '');
      if (method === 'PATCH') {
        assert.deepEqual(data.attributes, { usesNonExemptEncryption: false });
        if (options.refuseEncryption) return failure(403, 'FORBIDDEN', 'Cannot update owner@example.net private-issuer-value');
        builds[index].attributes.usesNonExemptEncryption = false;
      } else builds[index].attributes.processingState = options.polled?.[index] || 'VALID';
      return Response.json({ data: builds[index] });
    }
    if (resource === '/v1/betaGroups') {
      if (method === 'GET') return Response.json({ data: groups.has(url.searchParams.get('filter[app]')) ? [groups.get(url.searchParams.get('filter[app]'))] : [] });
      assert.equal(data.attributes.name, 'Swarm Internal'); assert.equal(data.attributes.isInternalGroup, true);
      if (options.refuseGroups) return failure(403, 'FORBIDDEN', 'Group creation unavailable');
      if (options.rejectAllBuilds && data.attributes.hasAccessToAllBuilds) return failure(400, 'PARAMETER_ERROR.ILLEGAL', 'hasAccessToAllBuilds is not allowed here');
      const group = { id: 'group' + ++serial, attributes: data.attributes };
      groups.set(data.relationships.app.data.id, group); membership.set(group.id, { builds: [], betaTesters: [] });
      return Response.json({ data: group }, { status: 201 });
    }
    const relationship = resource.match(/^\/v1\/betaGroups\/([^/]+)\/relationships\/(builds|betaTesters)$/);
    if (relationship) {
      assert.equal(url.search, '', 'Never add limit to relationship endpoints');
      const [, group, kind] = relationship, members = membership.get(group)[kind];
      if (method === 'GET') return Response.json({ data: members.map(id => ({ type: kind, id })) });
      for (const item of data) if (!members.includes(item.id)) members.push(item.id);
      if (options.duplicateRelationship) return failure(409, 'ENTITY_ERROR.RELATIONSHIP.INVALID', 'Relationship already exists');
      return new Response(null, { status: 204 });
    }
    if (resource === '/v1/betaTesters') {
      if (method === 'GET') return Response.json({ data: testers.has(url.searchParams.get('filter[email]')) ? [testers.get(url.searchParams.get('filter[email]'))] : [] });
      const email = data.attributes.email;
      assert.notEqual(email, 'developer@example.net');
      if (testers.has(email)) return failure(409, 'ENTITY_ERROR.ATTRIBUTE.INVALID', 'Tester already exists');
      const tester = { id: 'tester' + ++serial, attributes: data.attributes }; testers.set(email, tester);
      for (const group of data.relationships.betaGroups.data) membership.get(group.id).betaTesters.push(tester.id);
      return Response.json({ data: tester }, { status: 201 });
    }
    assert.fail(`Unexpected API route: ${method} ${resource}`);
  };
  const api = new FinalizeAPI(() => 'synthetic-token', request);
  let time = 0; const waits = [];
  const run = (extra = {}) => finalize(api, { log: reporter(['private-issuer-value'], line => log.push(line)), now: () => time,
    wait: async ms => { waits.push(ms); time += ms; }, ...extra });
  return { api, request, log, calls, groups, testers, membership, builds, waits, run };
}

test('finds exact apps, prints marketing/build versions, declares encryption and configures separate internal groups', async () => {
  const f = fixture(); assert.equal(await f.run(), 0);
  assert.equal(f.groups.size, 2);
  for (const [index, app] of ['app0', 'app1'].entries()) {
    const group = f.groups.get(app), members = f.membership.get(group.id);
    assert.equal(group.attributes.hasAccessToAllBuilds, true);
    assert.deepEqual(members.builds, ['build' + index]); assert.equal(members.betaTesters.length, 2);
  }
  assert.equal(f.testers.size, 2);
  const text = f.log.join('\n');
  for (const field of ['version', 'buildNumber', 'processingState', 'usesNonExemptEncryption', 'expired', 'uploadedDate']) assert.match(text, new RegExp(field));
  assert.match(text, /1.2.0/); assert.match(text, /2401/); assert.match(text, /1101/);
  assert.match(text, /o\*\*\*@example.net/); assert.doesNotMatch(text, /owner@example|admin@example|developer@example/);
});

test('reruns reuse groups and testers, preserve existing encryption answers and avoid duplicate relationships', async () => {
  const f = fixture({ encryption: [false, true] }); await f.run(); f.calls.length = 0;
  assert.equal(await f.run(), 0);
  assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.equal(f.builds[1].attributes.usesNonExemptEncryption, true);
});

test('all-builds rejection falls back to explicit builds, duplicate POSTs require confirmed membership', async () => {
  const f = fixture({ rejectAllBuilds: true, duplicateRelationship: true });
  assert.equal(await f.run(), 0);
  for (const group of f.groups.values()) assert.equal(group.attributes.hasAccessToAllBuilds, false);
  assert.match(f.log.join('\n'), /PARAMETER_ERROR.ILLEGAL/);
  assert.match(f.log.join('\n'), /already added/);
});

test('polls every 60 seconds and stops on VALID, INVALID or FAILED while completing both apps', async () => {
  for (const state of ['VALID', 'INVALID', 'FAILED']) {
    const f = fixture({ initial: ['PROCESSING', 'VALID'], polled: [state, 'VALID'] });
    assert.equal(await f.run(), state === 'VALID' ? 0 : 1);
    assert.deepEqual(f.waits, [60000]); assert.equal(f.groups.size, 2);
    assert.match(f.log.join('\n'), new RegExp(state));
    if (state !== 'VALID') assert.deepEqual(f.membership.get(f.groups.get('app0').id).builds, []);
  }
});

test('polling stops at twenty minutes without claiming readiness or adding a PROCESSING/expired build', async () => {
  const f = fixture({ initial: ['PROCESSING', 'VALID'], polled: ['PROCESSING', 'VALID'], expired: [false, true] });
  assert.equal(await f.run(), 0); assert.equal(f.waits.length, 20);
  for (const members of f.membership.values()) assert.deepEqual(members.builds, []);
  assert.match(f.log.join('\n'), /Still PROCESSING/);
});

test('API refusals are reported safely and do not block independent build, group or tester work', async () => {
  for (const options of [{ refuseEncryption: true }, { refuseUsers: true }, { refuseGroups: true }]) {
    const f = fixture(options); assert.equal(await f.run(), 0);
    const text = f.log.join('\n'); assert.match(text, /FORBIDDEN/);
    assert.doesNotMatch(text, /never emit|do not emit|private-issuer-value|owner@example/);
    if (options.refuseEncryption) assert.equal(f.testers.size, 2);
    if (options.refuseUsers) assert.equal(f.groups.size, 2);
    assert.ok(f.calls.some(call => call.url.searchParams.get('filter[app]') === 'app1'));
  }
});

test('pagination stays on Apple and reads every user page; forbidden operations never send credentials', async () => {
  let calls = 0;
  const api = new FinalizeAPI(() => 'synthetic', async url => {
    calls++; return Response.json({ data: [{ id: String(calls) }], links: { next: calls === 1 ? '/v1/users?cursor=next' : null } });
  });
  assert.equal((await api.all('/v1/users?limit=200')).length, 2);
  for (const [url, method] of [['https://example.invalid/v1/users', 'GET'], ['/v1/users/id', 'DELETE'], ['/v1/betaGroups/id', 'PATCH']]) await assert.rejects(api.call(url, method));
  assert.equal(calls, 2);
  const hostile = new FinalizeAPI(() => 'synthetic', async () => Response.json({ data: [], links: { next: 'https://example.invalid/v1/users' } }));
  await assert.rejects(hostile.all('/v1/users'));
});

test('reporter masks credentials, JWTs, PEM material and all tester emails, including Apple error details', () => {
  const output = [], log = reporter(['synthetic-kid', 'synthetic-issuer', 'synthetic-team', 'synthetic-seed'], value => output.push(value));
  log({ detail: 'synthetic-kid synthetic-issuer synthetic-team synthetic-seed owner@example.net eyJhbGciOiJub25lIn0.eyJpc3MiOiJhIn0.c2ln',
    key: '-----BEGIN PRIVATE KEY-----\nsynthetic-private-material\n-----END PRIVATE KEY-----' });
  const text = output.join('\n');
  assert.doesNotMatch(text, /synthetic-|owner@example|eyJ|PRIVATE KEY/); assert.match(text, /o\*\*\*@example.net/);
});

test('entry point writes a private key file, removes it on success/refusal/setup failure and never logs credentials', async () => {
  const folder = fs.mkdtempSync(path.join(tmpdir(), 'finalize-test-'));
  try {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const key = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), output = [];
    const env = { RUNNER_TEMP: folder, APP_STORE_CONNECT_KEY_ID: 'synthetic-kid', APP_STORE_CONNECT_ISSUER_ID: 'synthetic-issuer',
      APPLE_TEAM_ID: 'synthetic-team', APP_STORE_CONNECT_KEY_P8: Buffer.from(key).toString('base64') };
    let calls = 0;
    assert.equal(await main(env, { output: line => output.push(line), request: async () => {
      calls++; const directory = path.join(folder, fs.readdirSync(folder)[0]);
      assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(directory, 'AuthKey.p8')).mode & 0o777, 0o600);
      return failure(403, 'FORBIDDEN', 'synthetic-kid synthetic-issuer synthetic-team owner@example.net');
    } }), 0);
    assert.ok(calls > 0); assert.deepEqual(fs.readdirSync(folder), []);
    assert.equal(await main({ ...env, APP_STORE_CONNECT_KEY_P8: Buffer.from('not a key').toString('base64') }, { output: line => output.push(line) }), 1);
    assert.deepEqual(fs.readdirSync(folder), []);
    assert.doesNotMatch(output.join('\n'), /synthetic-kid|synthetic-issuer|synthetic-team|owner@example|PRIVATE KEY/);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

test('workflow is dispatch-only on main, uses hosted API-only runner and always removes its private directory', () => {
  const workflow = YAML.parse(fs.readFileSync('.github/workflows/testflight-finalize.yml', 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const job = workflow.jobs.finalize;
  assert.equal(job['runs-on'], 'ubuntu-latest'); assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.equal(job.steps.at(-1).if, 'always()'); assert.match(job.steps.at(-1).run, /swarm-testflight-finalize-\*/);
});
