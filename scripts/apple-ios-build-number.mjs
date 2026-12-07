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

const APPLE_ORIGIN = 'https://api.appstoreconnect.apple.com';
const STAGES = new Set(['token', 'apps lookup', 'builds list', 'reservation read', 'allocation', 'reservation write']);

// Only controlled summaries and allowlisted API fields can reach release logs.
export class BuildNumberError extends Error {
  constructor(stage, message, details = {}) {
    super(message);
    this.diagnostic = { stage, message, ...details };
  }
}

export function safeBuildNumberDiagnostic(error, stage, secrets = []) {
  const diagnostic = error instanceof BuildNumberError ? error.diagnostic : {
    stage: STAGES.has(stage) ? stage : 'allocation', message: 'Operation failed; raw exception omitted.',
  };
  // Apple diagnostics can mention identifiers. Defense in depth alongside the existing
  // workflow redactor: never emit known credentials, generated JWTs or PEM lines.
  const parts = [...new Set(secrets.filter(Boolean).flatMap(value => [String(value), ...String(value).split(/\r?\n/)]).filter(Boolean))].sort((a, b) => b.length - a.length);
  const text = JSON.stringify(diagnostic, (_key, value) => {
    if (typeof value !== 'string') return value;
    for (const secret of parts) value = value.split(secret).join('[REDACTED]');
    return value;
  });
  return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

async function json(url, token, origin, request, stage) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new BuildNumberError(stage, 'Invalid API pagination URL.'); }
  if (parsed.origin !== origin) throw new BuildNumberError(stage, 'Unexpected API pagination origin.');
  let response;
  try {
    response = await request(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch { throw new BuildNumberError(stage, 'API request failed before an HTTP response.'); }
  let body;
  try { body = await response.json(); } catch { /* Never print a raw response body. */ }
  if (!response.ok) {
    const details = { httpStatus: response.status };
    if (origin === APPLE_ORIGIN && Array.isArray(body?.errors)) {
      details.appleErrors = body.errors.map(error => Object.fromEntries(
        ['status', 'code', 'title', 'detail'].filter(key => ['string', 'number'].includes(typeof error?.[key])).map(key => [key, error[key]])
      ));
    }
    throw new BuildNumberError(stage, `API returned HTTP ${response.status}.`, details);
  }
  if (!body || typeof body !== 'object') throw new BuildNumberError(stage, 'API response was not a JSON object.', { httpStatus: response.status });
  return { body, status: response.status };
}

export async function uploadedHighWater(token, request = fetch, bundleId = 'so.swarms.app', notice = message => console.log(`::notice::${message}`)) {
  const apps = [], appPages = new Set();
  let url = `${APPLE_ORIGIN}/v1/apps?filter[bundleId]=${encodeURIComponent(bundleId)}&limit=200`, status;
  while (url) {
    if (appPages.has(url)) throw new BuildNumberError('apps lookup', 'Repeated App Store Connect pagination URL.');
    appPages.add(url);
    const response = await json(url, token, APPLE_ORIGIN, request, 'apps lookup');
    status = response.status;
    if (!Array.isArray(response.body.data)) throw new BuildNumberError('apps lookup', 'Invalid App Store Connect apps response.', { httpStatus: status });
    apps.push(...response.body.data);
    url = response.body.links?.next;
  }
  const exact = apps.filter(app => app?.attributes?.bundleId === bundleId);
  if (exact.length !== 1 || typeof exact[0].id !== 'string' || !exact[0].id) {
    throw new BuildNumberError('apps lookup', 'Expected exactly one matching app record.', {
      httpStatus: status, requestedBundleId: bundleId, returnedApps: apps.length, exactMatches: exact.length,
      bundleIds: apps.map(app => typeof app?.attributes?.bundleId === 'string' ? app.attributes.bundleId : null),
    });
  }
  url = `${APPLE_ORIGIN}/v1/builds?filter[app]=${encodeURIComponent(exact[0].id)}&limit=200`;
  let high = 0, skipped = 0;
  const seen = new Set();
  while (url) {
    if (seen.has(url)) throw new BuildNumberError('builds list', 'Repeated App Store Connect pagination URL.');
    seen.add(url);
    const { body: page, status } = await json(url, token, APPLE_ORIGIN, request, 'builds list');
    if (!Array.isArray(page.data)) throw new BuildNumberError('builds list', 'Invalid App Store Connect builds response.', { httpStatus: status });
    for (const build of page.data) {
      const version = build?.attributes?.version;
      if (typeof version !== 'string' || !/^\d+$/.test(version)) { skipped++; continue; }
      if (!Number.isSafeInteger(Number(version))) throw new BuildNumberError('builds list', 'Uploaded integer build exceeds the safe numeric range.', { httpStatus: status });
      high = Math.max(high, Number(version));
    }
    url = page.links?.next;
  }
  if (skipped) notice(`Skipped ${skipped} non-integer App Store build version(s); only integer versions participate in allocation.`);
  return String(high);
}

// The reservation artifact is written before archive/upload. It covers Apple's processing delay
// and uncertain upload outcomes. App Store Connect is a second high-water mark after expiration.
export async function reservationRun(token, repository, request = fetch, prefix = 'ios-build-number') {
  const origin = 'https://api.github.com';
  // GitHub lists newest first. Walk past unrelated artifacts without deleting a prior
  // reservation on rerun; an interrupted artifact upload must leave the old mark intact.
  for (let page = 1; ; page++) {
    const { body: result, status } = await json(`${origin}/repos/${repository}/actions/artifacts?per_page=100&page=${page}`, token, origin, request, 'reservation read');
    const artifacts = result.artifacts;
    if (!Array.isArray(artifacts)) throw new BuildNumberError('reservation read', 'Invalid build reservation response.', { httpStatus: status });
    const latest = artifacts.filter(a => a.name.startsWith(`${prefix}-`) && /^\d+-\d+$/.test(a.name.slice(prefix.length + 1))).sort((a, b) => b.id - a.id)[0];
    if (latest?.expired) throw new BuildNumberError('reservation read', 'The latest build reservation expired. Recover its high-water mark before releasing.', { httpStatus: status });
    if (latest) return { id: latest.id, run: latest.workflow_run.id };
    if (artifacts.length < 100) return null;
  }
}

// Both entry points use the same stage tracking and redaction, including local I/O errors.
export async function runBuildNumber({ bundleId = 'so.swarms.app', prefix = 'ios-build-number', label = 'iOS' } = {}) {
  let stage = 'reservation read';
  const env = process.env;
  const secrets = ['GH_TOKEN', 'APPLE_TEAM_ID', 'APP_STORE_CONNECT_KEY_ID', 'APP_STORE_CONNECT_ISSUER_ID', 'APP_STORE_CONNECT_KEY_P8'].map(name => env[name]);
  try {
    if (process.argv[2] === 'reservation') {
      const previous = await reservationRun(env.GH_TOKEN, env.GITHUB_REPOSITORY, fetch, prefix);
      stage = 'reservation write';
      if (previous) appendFileSync(env.GITHUB_OUTPUT, `artifact_id=${previous.id}\nrun_id=${previous.run}\n`);
      return true;
    }
    let uploaded = '0';
    if (env.DRY_RUN === 'false') {
      stage = 'token';
      const key = readFileSync(env.ASC_KEY_PATH);
      secrets.push(key.toString());
      const token = appleToken(key, env.APP_STORE_CONNECT_KEY_ID, env.APP_STORE_CONNECT_ISSUER_ID);
      secrets.push(token);
      stage = 'apps lookup';
      uploaded = await uploadedHighWater(token, fetch, bundleId);
    }
    stage = 'reservation read';
    const reserved = env.HAS_RESERVATION === 'true' ? readFileSync(`${env.APPLE_RUN_TEMP || env.RUNNER_TEMP}/${prefix}/build-number.txt`, 'utf8').trim() : '0';
    if (!/^\d+$/.test(reserved) || !Number.isSafeInteger(Number(reserved))) throw new BuildNumberError(stage, 'Reservation must contain a safe nonnegative integer.');
    stage = 'allocation';
    const number = nextBuildNumber({ run: env.GITHUB_RUN_NUMBER, attempt: env.GITHUB_RUN_ATTEMPT, offset: env.BUILD_NUMBER_OFFSET, reserved, uploaded });
    stage = 'reservation write';
    writeFileSync(`${env.APPLE_RUN_TEMP || env.RUNNER_TEMP}/build-number.txt`, `${number}\n`);
    appendFileSync(env.GITHUB_ENV, `BUILD_NUMBER=${number}\n`);
    console.log(`Reserved ${label} build ${number}.`);
    return true;
  } catch (error) {
    console.error(`::error::Build-number allocation failed: ${safeBuildNumberDiagnostic(error, stage, secrets)} No archive or upload was started.`);
    return false;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!await runBuildNumber()) process.exitCode = 1;
}
