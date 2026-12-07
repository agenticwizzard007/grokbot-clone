#!/usr/bin/env node
// API-only, explicitly dispatched TestFlight setup. Never revoke or delete resources.
import * as fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { appleToken } from './apple-ios-build-number.mjs';

const ORIGIN = 'https://api.appstoreconnect.apple.com';
export const APPS = ['so.swarms.app', 'so.swarms.app.macos'];
const GROUP = 'Swarm Internal';
const enc = encodeURIComponent;
export const maskEmail = email => String(email).replace(/^(.).*@([^@]+)$/, '$1***@$2');

export class FinalizeError extends Error {
  constructor(message, details = {}) { super(message); this.details = details; }
}
export function reporter(secrets = [], output = console.log) {
  return value => {
    let text = JSON.stringify(value);
    for (const secret of [...new Set(secrets.filter(Boolean).flatMap(v => [String(v), ...String(v).split(/\r?\n/)]))].sort((a, b) => b.length - a.length)) {
      for (const variant of [secret, enc(secret)]) text = text.split(variant).join('[REDACTED]');
    }
    text = text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED]')
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
      .replace(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, maskEmail);
    output(text);
  };
}
export class FinalizeAPI {
  constructor(token, request = fetch) { this.token = token; this.request = request; }
  async call(url, method = 'GET', data) {
    const parsed = new URL(url, ORIGIN);
    const permitted = method === 'GET' || (method === 'PATCH' && /^\/v1\/builds\/[^/]+$/.test(parsed.pathname)) ||
      (method === 'POST' && (/^\/v1\/(betaGroups|betaTesters)$/.test(parsed.pathname) || /^\/v1\/betaGroups\/[^/]+\/relationships\/(builds|betaTesters)$/.test(parsed.pathname)));
    if (parsed.origin !== ORIGIN || !parsed.pathname.startsWith('/v1/') || !permitted) throw new FinalizeError('Refused an unexpected API origin or operation.');
    let response;
    try {
      response = await this.request(parsed.href, { method, redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { Authorization: `Bearer ${this.token()}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        ...(data === undefined ? {} : { body: JSON.stringify({ data }) }) });
    } catch { throw new FinalizeError('Request failed before an HTTP response; no write was automatically retried.'); }
    if (response.status === 204) return {};
    let body;
    try { body = await response.json(); } catch { /* Never log a raw response. */ }
    if (!response.ok) throw new FinalizeError(`Apple refused ${method} ${parsed.pathname}.`, {
      httpStatus: response.status,
      appleErrors: (Array.isArray(body?.errors) ? body.errors : []).map(error => Object.fromEntries(
        ['status', 'code', 'title', 'detail'].filter(key => ['string', 'number'].includes(typeof error?.[key])).map(key => [key, error[key]]))),
    });
    if (!body || !('data' in body)) throw new FinalizeError('Apple returned an unexpected JSON response.');
    return body;
  }
  async all(url) {
    const records = [], seen = new Set();
    while (url) {
      if (seen.has(url)) throw new FinalizeError('Apple returned a repeated pagination URL.');
      seen.add(url);
      const body = await this.call(url);
      if (!Array.isArray(body.data)) throw new FinalizeError('Apple returned an unexpected collection.');
      records.push(...body.data); url = body.links?.next;
    }
    return records;
  }
}
const controlledError = error => error instanceof FinalizeError ? { message: error.message, ...error.details } : { message: 'Operation failed; raw exception omitted.' };
const rejectedWrite = error => error instanceof FinalizeError && [400, 409, 422].includes(error.details.httpStatus);

export async function finalize(api, { log = reporter(), wait = sleep, now = Date.now, pollMs = 60_000, maxPollMs = 20 * 60_000 } = {}) {
  async function attempt(app, step, operation) {
    try { return await operation(); }
    catch (error) { log({ app, step, result: 'refused', ...controlledError(error) }); return undefined; }
  }
  // List only ASC users and select the roles explicitly requested by the owner.
  const users = await attempt('both', 'list ASC users', () => api.all('/v1/users?limit=200')) || [];
  const eligible = [...new Map(users.filter(user => user.attributes?.roles?.some(role => ['ACCOUNT_HOLDER', 'ADMIN'].includes(role)))
    .filter(user => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user.attributes.username || ''))
    .map(user => [user.attributes.username.toLowerCase(), user])).values()];
  log({ step: 'eligible ASC users', testers: eligible.map(user => maskEmail(user.attributes.username)) });

  async function groupFor(app, id) {
    const find = async () => {
      const groups = (await api.all(`/v1/betaGroups?filter[app]=${enc(id)}&filter[name]=${enc(GROUP)}&limit=200`))
        .filter(group => group.attributes?.name === GROUP);
      if (groups.length > 1 || (groups.length === 1 && groups[0].attributes.isInternalGroup !== true)) throw new FinalizeError('Swarm Internal is ambiguous or is not an internal group; no group was changed.');
      return groups[0];
    };
    let group = await find();
    if (group) { log({ app, step: 'internal group', result: 'reused', hasAccessToAllBuilds: group.attributes.hasAccessToAllBuilds }); return group; }
    const create = async allBuilds => (await api.call('/v1/betaGroups', 'POST', { type: 'betaGroups',
      attributes: { name: GROUP, isInternalGroup: true, hasAccessToAllBuilds: allBuilds },
      relationships: { app: { data: { type: 'apps', id } } } })).data;
    try { group = await create(true); }
    catch (error) {
      if (!rejectedWrite(error)) throw error;
      log({ app, step: 'create group with all builds', result: 'refused; checking existing group then retrying with explicit builds', ...controlledError(error) });
      group = await find() || await create(false);
    }
    log({ app, step: 'internal group', result: 'ready', hasAccessToAllBuilds: group.attributes?.hasAccessToAllBuilds });
    return group;
  }
  async function add(app, group, type, id) {
    const url = `/v1/betaGroups/${enc(group.id)}/relationships/${type}`;
    const members = await attempt(app, `check group ${type}`, () => api.all(url)); // No limit on relationships.
    if (members?.some(member => member.id === id)) return 'already added';
    try { await api.call(url, 'POST', [{ type, id }]); return 'added'; }
    catch (error) {
      if (!rejectedWrite(error)) throw error;
      // Verify membership instead of treating every 409 as success.
      const current = await attempt(app, `confirm existing ${type}`, () => api.all(url));
      if (current?.some(member => member.id === id)) return 'already added';
      throw error;
    }
  }
  async function testerFor(user, group) {
    const { username: email, firstName, lastName } = user.attributes;
    const find = async () => {
      const matches = (await api.all(`/v1/betaTesters?filter[email]=${enc(email)}&limit=200`))
        .filter(tester => tester.attributes?.email?.toLowerCase() === email.toLowerCase());
      if (matches.length > 1) throw new FinalizeError('Multiple exact beta tester records matched an ASC user.');
      return matches[0];
    };
    let tester = await find();
    if (tester) return tester;
    try {
      tester = (await api.call('/v1/betaTesters', 'POST', { type: 'betaTesters', attributes: { email, firstName, lastName },
        relationships: { betaGroups: { data: [{ type: 'betaGroups', id: group.id }] } } })).data;
    } catch (error) {
      if (!rejectedWrite(error)) throw error;
      tester = await find(); // Another app/job may have just created this tester.
      if (!tester) throw error;
    }
    return tester;
  }
  async function appFinalize(bundle) {
    const app = await attempt(bundle, 'find app', async () => {
      const matches = (await api.all(`/v1/apps?filter[bundleId]=${enc(bundle)}&limit=200`)).filter(app => app.attributes?.bundleId === bundle);
      if (matches.length !== 1) throw new FinalizeError(`Expected one exact app match; found ${matches.length}.`);
      return matches[0];
    });
    if (!app) return false;
    let invalid = false;
    const builds = await attempt(bundle, 'list and poll builds', async () => {
      const response = await api.call(`/v1/builds?filter[app]=${enc(app.id)}&sort=-uploadedDate&limit=5&include=preReleaseVersion`);
      if (!Array.isArray(response.data)) throw new FinalizeError('Apple returned an unexpected build list.');
      const marketing = new Map((response.included || []).filter(item => item.type === 'preReleaseVersions').map(item => [item.id, item.attributes.version]));
      const builds = response.data.slice(0, 5);
      const show = build => {
        const a = build.attributes || {};
        log({ app: bundle, step: 'build status', version: marketing.get(build.relationships?.preReleaseVersion?.data?.id) ?? null,
          buildNumber: a.version, processingState: a.processingState, usesNonExemptEncryption: a.usesNonExemptEncryption ?? null,
          expired: a.expired, uploadedDate: a.uploadedDate });
      };
      builds.forEach(show);
      if (!builds.length) { log({ app: bundle, step: 'build status', result: 'No builds uploaded yet.' }); return builds; }
      const deadline = now() + maxPollMs;
      while (builds[0].attributes.processingState === 'PROCESSING' && now() + pollMs <= deadline) {
        await wait(pollMs);
        const latest = (await api.call(`/v1/builds/${enc(builds[0].id)}`)).data;
        // The detail response may omit included relationship IDs. A build's
        // marketing version is immutable, so retain the initial list mapping.
        builds[0] = { ...latest, relationships: builds[0].relationships };
        show(builds[0]);
      }
      const state = builds[0].attributes.processingState;
      invalid = ['INVALID', 'FAILED'].includes(state);
      if (invalid || state === 'PROCESSING') log({ app: bundle, step: 'processing', result: invalid ? 'Build rejected; job will exit non-zero after both apps are handled.' : 'Still PROCESSING after the polling window; dispatch again later.' });
      return builds;
    });
    const selected = builds?.find(build => build.attributes.processingState === 'VALID' && build.attributes.expired !== true);
    if (selected) await attempt(bundle, 'encryption declaration', async () => {
      const value = selected.attributes.usesNonExemptEncryption;
      if (value == null) {
        await api.call(`/v1/builds/${enc(selected.id)}`, 'PATCH', { type: 'builds', id: selected.id, attributes: { usesNonExemptEncryption: false } });
        log({ app: bundle, step: 'encryption declaration', buildNumber: selected.attributes.version, result: 'Set usesNonExemptEncryption=false, matching Info.plist.' });
      } else log({ app: bundle, step: 'encryption declaration', buildNumber: selected.attributes.version, usesNonExemptEncryption: value, result: 'Already answered; unchanged.' });
    });
    const group = await attempt(bundle, 'ensure internal group', () => groupFor(bundle, app.id));
    if (group) {
      if (selected) await attempt(bundle, 'add build', async () => log({ app: bundle, step: 'add build', buildNumber: selected.attributes.version, result: await add(bundle, group, 'builds', selected.id) }));
      else log({ app: bundle, step: 'add build', result: 'No unexpired VALID build among the newest five; no build added.' });
      for (const user of eligible) await attempt(bundle, `tester ${maskEmail(user.attributes.username)}`, async () => {
        const tester = await testerFor(user, group);
        log({ app: bundle, step: 'internal tester', email: maskEmail(user.attributes.username), result: await add(bundle, group, 'betaTesters', tester.id) });
      });
    }
    return invalid;
  }
  const outcomes = await Promise.all(APPS.map(bundle => appFinalize(bundle)));
  return outcomes.some(Boolean) ? 1 : 0;
}

export async function main(env = process.env, dependencies = {}) {
  const secrets = ['APP_STORE_CONNECT_KEY_ID', 'APP_STORE_CONNECT_ISSUER_ID', 'APP_STORE_CONNECT_KEY_P8', 'APPLE_TEAM_ID'].map(key => env[key]);
  const log = reporter(secrets, dependencies.output || console.log);
  let directory;
  const cleanup = () => { if (directory) fs.rmSync(directory, { recursive: true, force: true }); };
  const onSignal = () => { cleanup(); process.exit(130); };
  process.once('SIGTERM', onSignal); process.once('SIGINT', onSignal);
  try {
    if (!env.RUNNER_TEMP || secrets.some(value => !value)) throw new FinalizeError('Missing required Apple credentials or RUNNER_TEMP.');
    directory = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'swarm-testflight-finalize-'));
    fs.chmodSync(directory, 0o700);
    if (env.GITHUB_ENV) fs.appendFileSync(env.GITHUB_ENV, `TESTFLIGHT_FINALIZE_TEMP=${directory}\n`);
    const key = Buffer.from(env.APP_STORE_CONNECT_KEY_P8, 'base64'); secrets.push(key.toString());
    if (!key.toString().includes('-----BEGIN PRIVATE KEY-----')) throw new FinalizeError('APP_STORE_CONNECT_KEY_P8 must encode a .p8 private key.');
    const file = path.join(directory, 'AuthKey.p8'); fs.writeFileSync(file, key, { mode: 0o600, flag: 'wx' });
    const token = () => {
      const value = appleToken(fs.readFileSync(file), env.APP_STORE_CONNECT_KEY_ID, env.APP_STORE_CONNECT_ISSUER_ID);
      secrets.push(value); return value;
    };
    token(); // Fail configuration errors before issuing API requests.
    return await finalize(new FinalizeAPI(token, dependencies.request), { ...dependencies, log });
  } catch (error) { log({ step: 'finalize setup', result: 'failed', ...controlledError(error) }); return 1; }
  finally { cleanup(); process.removeListener('SIGTERM', onSignal); process.removeListener('SIGINT', onSignal); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
