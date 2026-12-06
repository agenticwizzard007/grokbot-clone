import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { nextBuildNumber, appleToken, uploadedHighWater, reservationRun } from '../scripts/apple-ios-build-number.mjs';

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
    { data: [{ id: 'app' }] },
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

test('missing app, denied API, unsafe pagination and non-integer versions stop allocation', async () => {
  await assert.rejects(uploadedHighWater('test-only', async () => Response.json({ data: [] })), /app record/);
  await assert.rejects(uploadedHighWater('test-only', async () => new Response('', { status: 403 })), /HTTP 403/);
  for (const page of [{ data: [], links: { next: 'https://other.invalid/' } }, { data: [{ attributes: { version: '1.2' } }] }]) {
    let calls = 0;
    await assert.rejects(uploadedHighWater('test-only', async () => Response.json(calls++ ? page : { data: [{ id: 'app' }] })));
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
