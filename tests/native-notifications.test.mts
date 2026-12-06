// S24: local notifications when a run needs you (PAR-57, PAR-64, PAR-65).
// Server side: the native_notifications flag and the GET /api/needs-you field the iOS and Mac apps
// read, the notify parity scenario, and static checks on the Apple sources (Debug-only hooks,
// Info.plist, mounts, copy). The Swift logic itself is unit tested in apple/SwarmTests.
//   node --import tsx --test tests/native-notifications.test.mts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it, mock } from 'node:test';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-s24-'));
Object.assign(process.env, { DB_PATH: path.join(temp, 'test.db'), FILES_DIR: path.join(temp, 'files'), SESSION_SECRET: 's24-secret', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', INKBOX_TUNNEL: '0' });
delete process.env.SWARM_FLAG_NATIVE_NOTIFICATIONS;
mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request in S24 tests'); });
after(() => fs.rmSync(temp, { recursive: true, force: true }));

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const { seedHelpers } = await import('./fixtures/parity-scenarios/helpers.mts');
const { loadScenario, checkResult, scenariosFor } = await import('./fixtures/parity-scenarios/registry.mts');
const { NOTIFY_QUESTION } = await import('./fixtures/parity-scenarios/notify.mts');
const helpers = await seedHelpers();
const { FLAGS, flagMode, setOverride } = await import('../server/src/lib/flags.js');
const { needsYouBody, needsYouSummary, attentionApi } = await import('../server/src/routes-attention.js');

const scenario = await loadScenario('notify');
const result = checkResult('notify', await scenario.seed(helpers));
const owner = helpers.users()[0];

describe('native_notifications flag', () => {
  it('is registered, off by default', () => {
    assert.equal(FLAGS.native_notifications, 'off');
    assert.equal(flagMode('native_notifications'), 'off');
  });

  it('off: GET /api/needs-you is exactly the summary main returns', () => {
    const other = 'parity-notify-other';
    helpers.db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(other, 'other@example.test', 'Other Demo', Date.now());
    assert.deepEqual(needsYouBody(other), needsYouSummary(other));
    assert.ok(!('nativeNotifications' in needsYouBody(other)));
  });

  it('on or log: adds nativeNotifications and keeps every existing field', () => {
    const body = needsYouBody(owner.userId);
    assert.equal(body.nativeNotifications, 'on');
    const { nativeNotifications, ...rest } = body;
    assert.deepEqual(rest, needsYouSummary(owner.userId));
    setOverride(owner.userId, 'native_notifications', 'log');
    assert.equal(needsYouBody(owner.userId).nativeNotifications, 'log');
    setOverride(owner.userId, 'native_notifications', null);
    assert.ok(!('nativeNotifications' in needsYouBody(owner.userId)), 'without the override the server default (off) applies');
    setOverride(owner.userId, 'native_notifications', 'on');
  });

  it('the route answers with the session cookie the apps send, and refuses without it', async () => {
    const ok = await attentionApi.request('/needs-you', { headers: { Cookie: `swarm_session=${owner.session}` } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const body = await ok.json() as any;
    assert.equal(body.nativeNotifications, 'on');
    assert.equal(body.items.length, 1);
    const denied = await attentionApi.request('/needs-you');
    assert.equal(denied.status, 401);
  });
});

describe('notify scenario', () => {
  it('runs on iOS and the Mac, not the web (the web shows the Tasks badge)', async () => {
    assert.deepEqual(scenario.platforms, ['ios', 'mac']);
    assert.ok((await scenariosFor('ios')).includes('notify'));
    assert.ok((await scenariosFor('mac')).includes('notify'));
    assert.ok(!(await scenariosFor('web')).includes('notify'));
  });

  it('seeds one waiting question that carries bot id and seq for the tap', () => {
    const items = needsYouBody(owner.userId).items;
    assert.equal(items.length, 1);
    const [item] = items;
    assert.equal(item.type, 'question');
    assert.equal(item.botName, 'Notify Bot');
    assert.equal(item.title, NOTIFY_QUESTION);
    assert.match(item.botId, /^[A-Za-z0-9_-]{1,128}$/, 'the app only routes plain bot ids');
    assert.equal(typeof item.seq, 'number');
    assert.equal(item.id, `question:${item.botId}:${item.seq}`);
    assert.match(result.fragment, /^bot\/helper-bot/);
    assert.deepEqual(result.expect, ['Helper Bot', 'Notification posted and cleared']);
  });
});

describe('Apple sources', () => {
  const swift = (file: string) => read(`apple/Swarm/${file}`);

  it('Debug-only switches and the Mac smoke stay out of Release builds', () => {
    const debug = swift('NotificationsDebug.swift');
    assert.match(debug, /^#if DEBUG\n/);
    assert.match(debug, /\n#endif\n$/);
    for (const file of ['Notifications.swift', 'NotificationsLogic.swift', 'SwarmApp.swift', 'iOS/IOSShell.swift']) {
      const text = swift(file);
      // Every reference to the Debug switches sits inside an #if DEBUG block.
      const outside = text.replace(/#if DEBUG[^\n]*\n[\s\S]*?#endif/g, '').replace(/\/\/[^\n]*/g, '');
      assert.doesNotMatch(outside, /NeedsYouDebug|NeedsYouMacSmoke|NeedsYouNotificationsForceOn|NeedsYouNotificationsAssumeDenied/, file);
    }
    for (const file of ['Notifications.swift', 'NotificationsLogic.swift']) {
      assert.doesNotMatch(swift(file), /SwarmUITest|SwarmParity|parity-server|parity-result/, `${file} must not carry strings the Release checks reject`);
    }
  });

  it('mounts once in the app, once in iOS settings and once in Mac settings', () => {
    const app = swift('SwarmApp.swift');
    assert.equal(app.match(/NeedsYouNotifier\.install\(\)/g)?.length, 1);
    assert.equal(app.match(/NotificationsMount\(model: model\)/g)?.length, 1);
    assert.match(app, /IOSSettingsSections\(\)\n\s*#else\n\s*NotificationsSettingsSection\(\)\n\s*#endif/);
    assert.equal(swift('iOS/IOSShell.swift').match(/NotificationsSettingsSection\(\)/g)?.length, 1);
  });

  it('never prompts at launch and reads the session from the web view cookie store only', () => {
    const notifier = swift('Notifications.swift');
    assert.equal(notifier.match(/center\.requestAuthorization/g)?.length, 1);
    assert.match(notifier, /permission == \.notDetermined, !response\.items\.isEmpty/);
    assert.match(notifier, /httpCookieStore/);
    assert.doesNotMatch(notifier, /Keychain|SecItem|UserDefaults\.standard\.set\([^)]*cookie/i);
    assert.match(notifier, /willPerformHTTPRedirection[\s\S]*completionHandler\(nil\)/, 'redirects never carry the cookie elsewhere');
    assert.match(swift('NotificationsLogic.swift'), /pollSeconds: UInt64 = 30\b/);
    assert.match(notifier, /NeedsYouPolling\.delay\(after: self\.pollMode\)/);
  });

  it('wakes unknown polling on page load, cookie changes and activation on both platforms', () => {
    const notifier = swift('Notifications.swift');
    assert.match(notifier, /webView\.observe\(\\\.isLoading/);
    assert.match(notifier, /httpCookieStore\.add\(self\)/);
    assert.match(notifier, /func cookiesDidChange[\s\S]*?pollMode = nil[\s\S]*?wakePolling\(\)/);
    for (const platform of ['UIApplication', 'NSApplication']) {
      assert.match(notifier, new RegExp(`${platform}\\.didBecomeActiveNotification[\\s\\S]*?becameActive\\(\\)`));
    }
    assert.match(notifier, /func becameActive\(\) \{\s*wakePolling\(\)/);
    assert.match(notifier, /applicationState == \.active else \{ return \}/, 'no foreground loop while iOS is backgrounded');
    assert.match(notifier, /loop != nil && \(pollMode == \.off \|\| pollMode == \.log\) \{ return \}/);
    const tests = read('apple/SwarmTests/NotificationsTests.swift');
    assert.match(tests, /testUnknownSessionAndFailedFetchRetryWithinThirtySeconds/);
    assert.match(tests, /testConfirmedOffAndLogKeepTheirExistingPollingCadence/);
  });

  it('iOS declares the background refresh it registers', () => {
    const plist = read('apple/Configuration/iOS-Info.plist');
    assert.match(plist, /<key>UIBackgroundModes<\/key>\s*<array>\s*<string>fetch<\/string>\s*<\/array>/);
    assert.match(plist, /<key>BGTaskSchedulerPermittedIdentifiers<\/key>\s*<array>\s*<string>so\.swarms\.app\.needs-you-refresh<\/string>\s*<\/array>/);
    assert.match(swift('Notifications.swift'), /refreshTaskID = "so\.swarms\.app\.needs-you-refresh"/);
  });

  it('the unit tested logic is compiled into both test targets', () => {
    const project = read('apple/project.yml');
    assert.equal(project.match(/Swarm\/NotificationsLogic\.swift/g)?.length, 2);
  });

  it('user facing copy has the agreed wording and no em or en dashes', () => {
    const logic = swift('NotificationsLogic.swift');
    assert.match(logic, /"Notifications are off\. Turn them on in Settings\."/);
    assert.match(logic, /"\\\(name\) needs you"/);
    for (const file of ['Notifications.swift', 'NotificationsLogic.swift', 'NotificationsDebug.swift']) assert.doesNotMatch(swift(file), /[–—]/, file);
  });
});

describe('LR waits-1: account notification preference', () => {
  it('persists through the account API, scopes to the session and suppresses alerts without hiding waiting items', async () => {
    const { Hono } = await import('hono');
    const { preferencesApi } = await import('../server/src/routes-preferences.js');
    const { needsYouNotificationsEnabled } = await import('../server/src/notification-preferences.js');
    const { default: Database } = await import('better-sqlite3');
    const app = new Hono().route('/api/account', preferencesApi).route('/api', attentionApi);
    const other = await helpers.createUser({ id: 'notifications-other', email: 'notifications-other@example.test' });
    setOverride(other.userId, 'native_notifications', 'on');
    const call = (user: typeof owner, body?: unknown) => app.request('/api/account/preferences', {
      method: body ? 'PATCH' : 'GET', headers: { Cookie: `swarm_session=${user.session}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal((await (await call(owner)).json() as any).needsYouNotifications, true);
    const before = needsYouSummary(owner.userId);
    const off = await call(owner, { needsYouNotifications: false });
    assert.equal(off.status, 200);
    assert.equal((await off.json() as any).needsYouNotifications, false);
    assert.deepEqual(needsYouBody(owner.userId), { ...before, nativeNotifications: 'off' });
    assert.equal((await (await call(other)).json() as any).needsYouNotifications, true);
    assert.equal((await call(owner, { askBeforeComputer: true })).status, 200);
    assert.equal(needsYouNotificationsEnabled(owner.userId), false, 'unrelated preferences do not reset the choice');
    const reopened = new Database(process.env.DB_PATH!, { readonly: true });
    assert.equal(reopened.prepare('SELECT needs_you FROM notification_preferences WHERE user_id=?').pluck().get(owner.userId), 0);
    reopened.close();
    assert.equal((await call(owner, { needsYouNotifications: 'false' })).status, 400);
    assert.equal((await call(owner, { needsYouNotifications: false, userId: other.userId })).status, 400);
    assert.equal((await app.request('/api/account/preferences', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ needsYouNotifications: true }) })).status, 401);
    assert.equal(needsYouNotificationsEnabled(owner.userId), false);
    setOverride(owner.userId, 'native_notifications', 'off');
    setOverride(owner.userId, 'remote_push', 'off');
    assert.ok(!('needsYouNotifications' in await (await call(owner)).json() as any));
    assert.deepEqual(needsYouBody(owner.userId), before, 'flag off retains the original needs-you response');
    assert.equal((await call(owner, { needsYouNotifications: true })).status, 400);
    setOverride(owner.userId, 'native_notifications', 'on');
    assert.equal((await (await call(owner)).json() as any).needsYouNotifications, false, 'rollout changes preserve the saved choice');
    assert.equal((await call(owner, { needsYouNotifications: true })).status, 200);
    assert.equal(needsYouBody(owner.userId).nativeNotifications, 'on');
  });
});
