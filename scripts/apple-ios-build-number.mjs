#!/usr/bin/env node
// Serialized by ios-testflight-upload. Reserve before archiving, including failed uploads.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function nextBuildNumber({ run, attempt, offset = '0', reserved = '0', uploaded = '0' }) {
  const values = [run, attempt, offset, reserved, uploaded].map(value => {
    if (!/^\d+$/.test(String(value))) throw new Error('Build numbers must be nonnegative whole numbers.');
    const n = Number(value);
    if (!Number.isSafeInteger(n)) throw new Error('Build number is too large.');
    return n;
  });
  const [r, a, o, previous, apple] = values;
  if (!r || !a) throw new Error('Run number and attempt must be positive.');
  const next = Math.max(r * 100 + a, r + o, previous + 1, apple + 1);
  if (!Number.isSafeInteger(next)) throw new Error('Build number is too large.');
  return String(next);
}

export function appleToken(key, keyId, issuer, now = Math.floor(Date.now() / 1000)) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${encode({ iss: issuer, iat: now, exp: now + 1200, aud: 'appstoreconnect-v1' })}`;
  return `${body}.${sign('sha256', Buffer.from(body), { key: createPrivateKey(key), dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

async function json(url, token, origin, request = fetch) {
  if (new URL(url).origin !== origin) throw new Error('Unexpected API pagination origin.');
  const response = await request(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Build-number API returned HTTP ${response.status}.`);
  return response.json();
}

export async function uploadedHighWater(token, request = fetch, bundleId = 'so.swarms.app') {
  const origin = 'https://api.appstoreconnect.apple.com';
  const apps = await json(`${origin}/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=2`, token, origin, request);
  if (apps.data?.length !== 1) throw new Error(`Create the ${bundleId} app record in App Store Connect before uploading.`);
  let url = `${origin}/v1/builds?filter[app]=${encodeURIComponent(apps.data[0].id)}&limit=200`;
  let high = 0;
  const seen = new Set();
  while (url) {
    if (seen.has(url)) throw new Error('Repeated App Store Connect pagination URL.');
    seen.add(url);
    const page = await json(url, token, origin, request);
    if (!Array.isArray(page.data)) throw new Error('Invalid App Store Connect builds response.');
    for (const build of page.data) {
      const version = build.attributes?.version;
      if (!/^\d+$/.test(version ?? '') || !Number.isSafeInteger(Number(version))) throw new Error('An uploaded build has a non-integer version; migrate the build-number allocator before releasing.');
      high = Math.max(high, Number(version));
    }
    url = page.links?.next;
  }
  return String(high);
}

// The reservation artifact is written before archive/upload. It covers Apple's processing delay
// and uncertain upload outcomes. App Store Connect is a second high-water mark after expiration.
export async function reservationRun(token, repository, request = fetch, prefix = 'ios-build-number') {
  const origin = 'https://api.github.com';
  // GitHub lists newest first. Walk past unrelated artifacts without deleting a prior
  // reservation on rerun; an interrupted artifact upload must leave the old mark intact.
  for (let page = 1; ; page++) {
    const result = await json(`${origin}/repos/${repository}/actions/artifacts?per_page=100&page=${page}`, token, origin, request);
    const artifacts = result.artifacts;
    if (!Array.isArray(artifacts)) throw new Error('Invalid build reservation response.');
    const latest = artifacts.filter(a => a.name.startsWith(`${prefix}-`) && /^\d+-\d+$/.test(a.name.slice(prefix.length + 1))).sort((a, b) => b.id - a.id)[0];
    if (latest?.expired) throw new Error('The latest build reservation expired. Recover its high-water mark before releasing.');
    if (latest) return { id: latest.id, run: latest.workflow_run.id };
    if (artifacts.length < 100) return null;
  }
}

async function main() {
  if (process.argv[2] === 'reservation') {
    const previous = await reservationRun(process.env.GH_TOKEN, process.env.GITHUB_REPOSITORY);
    if (previous) appendFileSync(process.env.GITHUB_OUTPUT, `artifact_id=${previous.id}\nrun_id=${previous.run}\n`);
    return;
  }
  let uploaded = '0';
  if (process.env.DRY_RUN === 'false') {
    const token = appleToken(readFileSync(process.env.ASC_KEY_PATH), process.env.APP_STORE_CONNECT_KEY_ID, process.env.APP_STORE_CONNECT_ISSUER_ID);
    uploaded = await uploadedHighWater(token);
  }
  const reserved = process.env.HAS_RESERVATION === 'true' ? readFileSync(`${process.env.RUNNER_TEMP}/ios-build-number/build-number.txt`, 'utf8').trim() : '0';
  const number = nextBuildNumber({ run: process.env.GITHUB_RUN_NUMBER, attempt: process.env.GITHUB_RUN_ATTEMPT, offset: process.env.BUILD_NUMBER_OFFSET, reserved, uploaded });
  writeFileSync(`${process.env.RUNNER_TEMP}/build-number.txt`, `${number}\n`);
  appendFileSync(process.env.GITHUB_ENV, `BUILD_NUMBER=${number}\n`);
  console.log(`Reserved iOS build ${number}.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('::error::Could not reserve a unique iOS build number. Check the reservation artifact, App Store Connect app record and API access. No archive or upload was started.'); process.exitCode = 1; });
}
