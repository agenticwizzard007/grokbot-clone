import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { nextBuildNumber, appleToken, uploadedHighWater, reservationRun, safeBuildNumberDiagnostic } from '../scripts/apple-ios-build-number.mjs';

test('offset removal, reruns, an old run rerun and delayed Apple processing never reuse a reserved number', () => {
  let reserved = '0';
  const results = [];
  for (const [run, attempt, offset, uploaded] of [[7, 1, 10000, 0], [8, 1, 0, 0], [8, 2, 0, 10007], [7, 2, 0, 10007], [9, 1, 0, 20000]]) {
    const next = nextBuildNumber({ run, attempt, offset, reserved, uploaded });
    assert.ok(Number(next) > Number(reserved));
    results.push(next); reserved = next;
  }
  assert.deepEqual(results, ['10007', '10008', '10009', '10010', '20001']);
});

test('unsigned builds use run and attempt without Apple credentials', () => {
  assert.equal(nextBuildNumber({ run: 7, attempt: 1 }), '701');
  assert.equal(nextBuildNumber({ run: 7, attempt: 2, reserved: '701' }), '702');
  assert.equal(nextBuildNumber({ run: 8, attempt: 1, reserved: '702' }), '801');
});

test('invalid offsets and corrupted reservations fail closed', () => {
  for (const offset of ['-1', '1.5', 'Infinity', '1e5', '', '99999999999999999999']) {
    assert.throws(() => nextBuildNumber({ run: 1, attempt: 1, offset }));
  }
  assert.throws(() => nextBuildNumber({ run: 1, attempt: 1, reserved: 'not a number' }));
});

test('Apple high-water mark scans every page, independent of upload order', async () => {
  const replies = [
    { data: [{ id: 'app', attributes: { bundleId: 'so.swarms.app' } }] },
    { data: [{ attributes: { version: '701' } }, { attributes: { version: '9000' } }], links: { next: 'https://api.appstoreconnect.apple.com/v1/builds?cursor=next' } },
    { data: [{ attributes: { version: '20000' } }] },
  ];
  let calls = 0;
  assert.equal(await uploadedHighWater('test-only', async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (!calls) assert.match(url, /so.swarms.app/);
    return Response.json(replies[calls++]);
  }), '20000');
  assert.equal(calls, 3);
});

test('missing app, denied API, unsafe pagination and oversized integers stop allocation', async () => {
  await assert.rejects(uploadedHighWater('test-only', async () => Response.json({ data: [] })), /app record/);
  await assert.rejects(uploadedHighWater('test-only', async () => new Response('', { status: 403 })), /HTTP 403/);
  for (const page of [{ data: [], links: { next: 'https://other.invalid/' } }, { data: [{ attributes: { version: '99999999999999999999' } }] }]) {
    let calls = 0;
    await assert.rejects(uploadedHighWater('test-only', async () => Response.json(calls++ ? page : { data: [{ id: 'app', attributes: { bundleId: 'so.swarms.app' } }] })));
    assert.equal(calls, 2);
  }
});

test('JWT is a valid ES256 signature with the App Store Connect audience and a short expiry', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwt = appleToken(privateKey.export({ type: 'pkcs8', format: 'pem' }), 'test-key-id', 'test-issuer', 1000);
  const [header, body, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'ES256', kid: 'test-key-id', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(body, 'base64url')), { iss: 'test-issuer', iat: 1000, exp: 2200, aud: 'appstoreconnect-v1' });
  assert.ok(verify('sha256', Buffer.from(`${header}.${body}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
});

test('reservation lookup uses the newest artifact, including failed-run reservations', async () => {
  const artifacts = [{ id: 3, name: 'ios-build-number-70-1', workflow_run: { id: 70 } }, { id: 9, name: 'ios-build-number-80-2', workflow_run: { id: 80 } }];
  assert.deepEqual(await reservationRun('test-only', 'owner/repo', async () => Response.json({ artifacts })), { id: 9, run: 80 });
  assert.equal(await reservationRun('test-only', 'owner/repo', async () => Response.json({ artifacts: [] })), null);
  await assert.rejects(reservationRun('test-only', 'owner/repo', async () => Response.json({ artifacts: [{ ...artifacts[0], expired: true }] })), /expired/);
});

test('workflow saves reservation before any archive and keeps masking, skip and cleanup guards', () => {
  const workflow = readFileSync('.github/workflows/ios-testflight.yml', 'utf8');
  assert.ok(workflow.indexOf('Save the build reservation before archiving') < workflow.indexOf('- name: Archive (unsigned dry run)'));
  assert.match(workflow, /group: ios-testflight-upload\n  cancel-in-progress: false/);
  assert.match(workflow, /name: ios-build-number-\$\{\{ github.run_id \}\}-\$\{\{ github.run_attempt \}\}/);
  assert.doesNotMatch(workflow, /overwrite: true/);
  assert.match(workflow, /::add-mask::\$line/);
  assert.match(workflow, /SKIP_RELEASE=true/);
  assert.match(workflow, /if: env.SKIP_RELEASE != 'true' && always\(\)/);
});

test('reservation lookup pages past unrelated artifacts and ignores their values', async () => {
  let calls = 0;
  const result = await reservationRun('test-only', 'owner/repo', async () => Response.json({ artifacts: calls++ === 0
    ? Array.from({ length: 100 }, (_, id) => ({ id: 200 + id, name: 'other-artifact' }))
    : [{ id: 9, name: 'ios-build-number-80-1', workflow_run: { id: 80 } }] }));
  assert.deepEqual(result, { id: 9, run: 80 });
  assert.equal(calls, 2);
});


test('fuzzy app filters select only the exact bundle ID and use limit 200 for either platform', async () => {
  const apps = [
    { id: 'mac', attributes: { bundleId: 'so.swarms.app.macos' } },
    { id: 'ios', attributes: { bundleId: 'so.swarms.app' } },
  ];
  for (const app of apps) {
    let calls = 0;
    const high = await uploadedHighWater('synthetic-token', async url => {
      const parsed = new URL(url);
      if (!calls++) {
        assert.equal(parsed.searchParams.get('limit'), '200');
        assert.equal(parsed.searchParams.get('filter[bundleId]'), app.attributes.bundleId);
        return Response.json({ data: apps });
      }
      assert.equal(parsed.searchParams.get('filter[app]'), app.id);
      return Response.json({ data: [] });
    }, app.attributes.bundleId);
    assert.equal(high, '0', 'a new app has no builds');
    assert.equal(calls, 2);
  }
});

test('apps lookup follows pagination and rejects missing or duplicate exact matches with safe context', async () => {
  for (const exactCount of [0, 1, 2]) {
    let calls = 0;
    const request = async url => {
      calls++;
      if (calls === 1) return Response.json({ data: [{ id: 'mac', attributes: { bundleId: 'so.swarms.app.macos' } }], links: { next: 'https://api.appstoreconnect.apple.com/v1/apps?cursor=second' } });
      if (calls === 2) return Response.json({ data: Array.from({ length: exactCount }, (_, i) => ({ id: `ios${i}`, attributes: { bundleId: 'so.swarms.app' } })) });
      assert.equal(new URL(url).searchParams.get('filter[app]'), 'ios0');
      return Response.json({ data: [] });
    };
    if (exactCount === 1) assert.equal(await uploadedHighWater('synthetic', request), '0');
    else await assert.rejects(uploadedHighWater('synthetic', request), error => {
      const diagnostic = JSON.parse(safeBuildNumberDiagnostic(error, 'allocation'));
      assert.equal(diagnostic.stage, 'apps lookup');
      assert.equal(diagnostic.httpStatus, 200);
      assert.equal(diagnostic.returnedApps, exactCount + 1);
      assert.equal(diagnostic.exactMatches, exactCount);
      assert.deepEqual(diagnostic.bundleIds, ['so.swarms.app.macos', ...Array(exactCount).fill('so.swarms.app')]);
      assert.equal(calls, 2, 'must not request builds for an ambiguous app');
      return true;
    });
  }
});

test('legacy non-integer build versions are skipped with a notice while integer high-water is retained', async () => {
  const notices = [];
  let calls = 0;
  assert.equal(await uploadedHighWater('synthetic', async () => Response.json(calls++ === 0
    ? { data: [{ id: 'ios', attributes: { bundleId: 'so.swarms.app' } }] }
    : { data: ['1.0', '99.2.1', '7', '9000', '12', null].map(version => ({ attributes: { version } })) }), 'so.swarms.app', message => notices.push(message)), '9000');
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Skipped 3 non-integer/);
});

test('HTTP diagnostics allow only Apple error fields and omit headers, raw bodies and exceptions', async () => {
  const response = () => Response.json({ errors: [{ status: '403', code: 'FORBIDDEN', title: 'Access denied', detail: 'Check app access.', id: 'do-not-print-id', source: { pointer: 'do-not-print-source' } }], debug: 'do-not-print-body' }, { status: 403, headers: { 'X-Synthetic': 'do-not-print-header' } });
  for (const failure of ['apps lookup', 'builds list']) {
    let calls = 0;
    await assert.rejects(uploadedHighWater('do-not-print-token', async () => failure === 'builds list' && calls++ === 0
      ? Response.json({ data: [{ id: 'ios', attributes: { bundleId: 'so.swarms.app' } }] }) : response()), error => {
      const diagnostic = JSON.parse(safeBuildNumberDiagnostic(error, 'allocation'));
      assert.equal(diagnostic.stage, failure);
      assert.equal(diagnostic.httpStatus, 403);
      assert.deepEqual(diagnostic.appleErrors, [{ status: '403', code: 'FORBIDDEN', title: 'Access denied', detail: 'Check app access.' }]);
      assert.doesNotMatch(JSON.stringify(diagnostic), /do-not-print/);
      return true;
    });
  }
  await assert.rejects(reservationRun('do-not-print-token', 'owner/repo', response), error => {
    const diagnostic = JSON.parse(safeBuildNumberDiagnostic(error, 'reservation read'));
    assert.equal(diagnostic.httpStatus, 403);
    assert.equal(diagnostic.appleErrors, undefined, 'GitHub bodies are never logged');
    return true;
  });
  assert.doesNotMatch(safeBuildNumberDiagnostic(new Error('do-not-print-raw-error'), 'token'), /do-not-print/);
});

test('both CLI entry points report each failure stage without leaking synthetic credentials or JWTs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'apple-build-diagnostics-'));
  try {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const keyPath = path.join(dir, 'key.p8');
    const preload = path.join(dir, 'mock.mjs');
    writeFileSync(preload, `
      globalThis.fetch = async (url, options) => {
        const apps = new URL(url).pathname.endsWith('/apps');
        if (process.env.TEST_STAGE === (apps ? 'apps lookup' : 'builds list')) {
          return Response.json({ errors: [{ status: '401', code: 'NOT_AUTHORIZED', title: 'Authentication failed',
            detail: [process.env.APP_STORE_CONNECT_KEY_ID, process.env.APP_STORE_CONNECT_ISSUER_ID, options.headers.Authorization.split(' ')[1]].join(' '),
            source: 'synthetic-private-source' }] }, { status: 401 });
        }
        return Response.json({ data: apps ? [{ id: 'app', attributes: { bundleId: new URL(url).searchParams.get('filter[bundleId]') } }] : [] });
      };
    `);
    for (const platform of ['ios', 'mac']) for (const stage of ['token', 'apps lookup', 'builds list', 'reservation read']) {
      writeFileSync(keyPath, stage === 'token' ? 'synthetic-invalid-private-key' : pem);
      const env = { PATH: process.env.PATH, DRY_RUN: 'false', RUNNER_TEMP: dir, GITHUB_ENV: path.join(dir, 'env'),
        HAS_RESERVATION: stage === 'reservation read' ? 'true' : 'false', GITHUB_RUN_NUMBER: '1', GITHUB_RUN_ATTEMPT: '1', BUILD_NUMBER_OFFSET: '0', ASC_KEY_PATH: keyPath,
        APP_STORE_CONNECT_KEY_ID: 'SYNTHETIC-KEY-ID', APP_STORE_CONNECT_ISSUER_ID: 'SYNTHETIC-ISSUER', APP_STORE_CONNECT_KEY_P8: Buffer.from(pem).toString('base64'), TEST_STAGE: stage };
      const result = spawnSync(process.execPath, ['--import', preload, `scripts/apple-${platform}-build-number.mjs`], { env, encoding: 'utf8' });
      assert.equal(result.status, 1, `${platform} ${stage}`);
      assert.ok(result.stderr.includes(`"stage":"${stage}"`), result.stderr);
      if (stage.endsWith('lookup') || stage === 'builds list') {
        assert.match(result.stderr, /"httpStatus":401/);
        assert.match(result.stderr, /NOT_AUTHORIZED/);
        assert.match(result.stderr, /Authentication failed/);
        assert.match(result.stderr, /\[REDACTED\]/);
      }
      assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC-KEY-ID|SYNTHETIC-ISSUER|synthetic-invalid-private-key|synthetic-private-source|eyJ[A-Za-z0-9_-]+\./);
      for (const line of pem.trim().split('\n')) assert.ok(!result.stderr.includes(line), 'PEM line must never be logged');
      assert.ok(!result.stderr.includes(env.APP_STORE_CONNECT_KEY_P8));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
