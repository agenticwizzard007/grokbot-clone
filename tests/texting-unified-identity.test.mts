import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';
import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-texting-'));
const origin = 'https://swarm.test';
const secret = 'fixture-webhook-signing';
Object.assign(process.env, {
  DB_PATH: path.join(root, 'test.db'), FILES_DIR: path.join(root, 'files'), NODE_ENV: 'test', SWARM_ROLE: 'standalone',
  SESSION_SECRET: 'fixture-session-key-for-texting', COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: 'fixture-app-project',
  GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-google-client-secret',
  DIRECT_API_KEY: 'fixture', LLM_PROVIDER: 'direct', SERVER_URL: origin, APP_URL: origin, DEV_LOGIN: '1',
  INKBOX_TUNNEL: '0', INKBOX_BASE_URL: 'https://inkbox.test', INKBOX_IDENTITY_ID: 'fixture-identity', INKBOX_API_KEY: 'fixture-inkbox-key',
  INKBOX_SIGNING_KEY: secret, INKBOX_LINE_NUMBER: '+15550100000', INKBOX_PHONE_NUMBER_ID: 'fixture-sms',
  INKBOX_INBOUND_PHONE_LIMIT: '8', INKBOX_INBOUND_ACCOUNT_LIMIT: '6', INKBOX_SEND_INTERVAL_MS: '0',
  INKBOX_ACCOUNT_SEND_INTERVAL_MS: '0', MESSAGING_SIGNUP_MODE: 'open',
  VAULT_MASTER_KEY: randomBytes(32).toString('base64'), VAULT_MASTER_KEY_ID: 'texting-fixture',
});
const fixture = await import('./fixtures/api-approval-backends.mjs');
const { db } = fixture;
const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256', use: 'sig' };
let nonce = '', identity = { subject: '', email: '' };
const fallbackFetch = globalThis.fetch;
const sent: { channel: string; text: string; conversation_id?: string; to?: string; route: string; idempotency?: string }[] = [];
let rejectSendOnce = false;
let throttledKey: string | undefined;
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === 'www.googleapis.com') return Response.json({ keys: [jwk] });
  if (url.hostname === 'oauth2.googleapis.com') {
    return Response.json({ id_token: await new SignJWT({ sub: identity.subject, email: identity.email, email_verified: true, nonce })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer('https://accounts.google.com')
      .setAudience('fixture-client').setIssuedAt().setExpirationTime('5m').sign(privateKey) });
  }
  if (url.hostname === 'inkbox.test') {
    const route = url.pathname;
    const channel = route.endsWith('/texts') ? 'sms' : route.includes('/whatsapp/') ? 'whatsapp' : 'imessage';
    if (route.endsWith('/messages') || route.endsWith('/texts')) {
      const idempotency = new Headers(init?.headers).get('Idempotency-Key') ?? undefined;
      if (rejectSendOnce) {
        rejectSendOnce = false; throttledKey = idempotency;
        return Response.json({ detail: 'throttled' }, { status: 429, headers: { 'Retry-After': '0' } });
      }
      sent.push({ ...JSON.parse(String(init?.body)), channel, route, idempotency });
      return Response.json({ message: { id: `out-${sent.length}` }, id: `out-${sent.length}` });
    }
    if (route.includes('/whatsapp/onboarding')) return Response.json({ ready: true, number: '+15550100010', message_link: 'https://wa.me/15550100010?text=hello' });
    return Response.json({});
  }
  return fallbackFetch(input, init);
});
const { api } = await import('../server/src/routes.js');
const { messagingApi, messagingPublic } = await import('../server/src/messaging/routes.js');
const { inkboxWebhook, inkboxAdapter } = await import('../server/src/messaging/inkbox/adapter.js');
const { createAccount, accountByPhone } = await import('../server/src/accounts.js');
const { settleAgentJobs } = await import('../server/src/agent/loop.js');
const { registerAdapter, startBridge, drain, deliver } = await import('../server/src/messaging/bridge.js');
const { settle } = await import('../server/src/messaging/inbox.js');
const { getLink, getPrefs, setPrefs } = await import('../server/src/messaging/store.js');
const { appendRow, listBots } = await import('../server/src/store.js');
const { sessionHash } = await import('../server/src/lib/auth.js');
const { AccountMergeError, mergeVerifiedAccount } = await import('../server/src/messaging/account-merge.js');
const { messagingActionLink } = await import('../server/src/messaging/actions.js');
const { personalOpenRouterKey, saveOpenRouterKey } = await import('../server/src/providers/openrouter.js');
const { privateKey: readPrivateKey, savePrivateKey } = await import('../server/src/providers/private-keys.js');
const { accountPreferences, saveAccountPreferences, sealSecret } = await import('../server/src/settings.js');
const { openPrivate } = await import('../server/src/security/secrets.js');
const { directLine } = await import('../server/src/messaging/inkbox/lines.js');
const { hub } = await import('../server/src/lib/hub.js');
const { composio } = await import('../server/src/composio.js');
const { createItem, revealItem, grantSession, hasSessionGrant } = await import('../server/src/vault/store.js');
const app = new Hono().route('/api/messaging/inkbox/webhook', inkboxWebhook).route('/api', messagingPublic)
  .route('/api/messaging', messagingApi).route('/api', api);
registerAdapter(inkboxAdapter);
const stopBridge = startBridge();

const cookie = (r: Response, name: string) => r.headers.getSetCookie().find(v => v.startsWith(`${name}=`))?.split(';')[0] ?? '';
const post = (url: string, data: unknown, cookies = '') =>
  app.request(url, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cookies, origin }, body: JSON.stringify(data) });
const me = async (cookies: string) => (await (await app.request('/api/auth/me', { headers: { cookie: cookies } })).json() as any).user;
const webAccount = async (email: string) => cookie(await post('/api/auth/dev', { email }), 'swarm_session');
const primary = (id: string) => listBots(id).find(b => b.isPrimary)!;
const enableBot = (id: string) => db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(id);
const codeFor = (phone: string) => sent.findLast(item => item.conversation_id === `thread-${phone}` && / is \d{6}/.test(item.text))?.text.match(/ is (\d{6})/)?.[1];
const users = () => (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;

async function google(subject: string, email: string, cookies = '', intent?: 'merge') {
  identity = { subject, email };
  const start = await app.request(`/api/auth/google/start${intent ? '?intent=' + intent : ''}`, { headers: { cookie: cookies } });
  const url = new URL(start.headers.get('location')!);
  nonce = url.searchParams.get('nonce')!;
  return app.request(`/api/auth/google/callback?state=${url.searchParams.get('state')}&code=fixture`, {
    headers: { cookie: [cookies, cookie(start, 'swarm_google_attempt')].filter(Boolean).join('; ') },
  });
}

const inbound = (phone: string, text: string, channel = 'imessage', id = randomUUID(), line = '+15550100000') => ({
  id: randomUUID(), event_type: channel === 'sms' ? 'text.received' : `${channel}.received`,
  data: { message: { id, remote_number: `+${phone}`, local_number: line, conversation_id: `thread-${phone}`, text } },
});
async function hook(event: ReturnType<typeof inbound>, signingKey = secret) {
  const raw = JSON.stringify(event), timestamp = String(Math.floor(Date.now() / 1000)), requestId = randomUUID();
  const response = await app.request('/api/messaging/inkbox/webhook', {
    method: 'POST', body: raw, headers: { 'x-inkbox-request-id': requestId, 'x-inkbox-timestamp': timestamp,
      'x-inkbox-signature': `sha256=${createHmac('sha256', signingKey).update(`${requestId}.${timestamp}.${raw}`).digest('hex')}` },
  });
  await settle();
  return response;
}
async function send(phone: string, text: string, channel?: string) {
  assert.ok((await hook(inbound(phone, text, channel))).ok);
}
async function turn(userId: string) {
  await settleAgentJobs();
  await drain(userId);
}

after(async () => { stopBridge(); await settleAgentJobs(); mock.restoreAll(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

let googleUser: { id: string }, googleSession: string;
test('Google-first account links by signed SMS webhook and keeps one Bot thread across web, iMessage, SMS and WhatsApp', async () => {
  const response = await google('first-google', 'first@example.test');
  assert.match(response.headers.get('location')!, /signed_in/);
  googleSession = cookie(response, 'swarm_session');
  googleUser = await me(googleSession);
  const bot = primary(googleUser.id);
  enableBot(bot.id);
  const phone = '15550100101';
  const count = users();
  const codeResponse = await post('/api/messaging/code', {}, googleSession);
  const { code, smsLink } = await codeResponse.json() as any;
  assert.match(smsLink, /body=LINK%20/);
  await send(phone, `LINK ${code}`, 'sms');
  assert.equal(accountByPhone(phone)?.id, googleUser.id);
  assert.equal(users(), count);

  const offline = hub.subscribe(googleUser.id, () => {});
  try {
    assert.equal((await post(`/api/bots/${bot.id}/messages`, { text: 'from browser' }, googleSession)).status, 200);
    await turn(googleUser.id);
    for (const channel of ['imessage', 'sms', 'whatsapp']) {
      await send(phone, `from ${channel}`, channel);
      await turn(googleUser.id);
      assert.equal(sent.findLast(m => m.text.includes('Fixture turn finished.'))?.channel, channel);
    }
  } finally { offline(); }

  const web = await app.request(`/api/bots/${bot.id}/rows?limit=200`, { headers: { cookie: googleSession } });
  const { rows } = await web.json() as any;
  assert.deepEqual(rows.filter((r: any) => r.body.role === 'user').slice(-4).map((r: any) => [r.body.text, r.body.from?.kind]),
    [['from browser', undefined], ['from imessage', 'imessage'], ['from sms', 'sms'], ['from whatsapp', 'whatsapp']]);
  assert.equal(listBots(googleUser.id).length, 1);
  const disconnect = await app.request('/api/messaging/links/whatsapp', { method: 'DELETE', headers: { cookie: googleSession, origin } });
  assert.equal(disconnect.status, 200);
  await send(phone, 'message after disconnection', 'whatsapp');
  assert.equal(getLink(googleUser.id, 'whatsapp')?.status, 'logged_out');
});

test('new Google users on a server with phone accounts sign in directly without a browser hint', async () => {
  assert.ok(accountByPhone('15550100101'));
  const r = await google('new-google-browser', 'new-google-browser@example.test');
  assert.match(r.headers.get('location')!, /signed_in=1/);
  assert.equal(cookie(r, 'swarm_google_phone_choice'), '');
  assert.equal((await me(cookie(r, 'swarm_session'))).email, 'new-google-browser@example.test');
});

test('a signed text sign-in link remembers the browser and Google then offers phone proof or separate signup', async () => {
  const phone = '15550100102';
  const starting = users();
  const event = inbound(phone, 'First message from this phone');
  const bad = await hook(event, 'wrong-secret');
  assert.equal(bad.status, 401);
  assert.equal(users(), starting);
  const nonPhone = inbound(phone, 'Sender address is not a phone');
  nonPhone.data.message.remote_number = `person${phone}@fixture.test`;
  assert.equal((await hook(nonPhone)).status, 204);
  assert.equal(users(), starting);
  assert.equal((await hook(event)).status, 204);
  assert.equal((await hook({ ...event, id: randomUUID() })).status, 204);
  const existing = accountByPhone(phone)!;
  await turn(existing.id);
  assert.equal(users(), starting + 1);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messaging_inbox WHERE id LIKE ?').get(`%${event.data.message.id}`) as any).n, 1);
  await send(phone, '/web');
  await drain(existing.id);
  const link = sent.findLast(m => m.conversation_id === `thread-${phone}` && m.text.includes('/api/auth/text?'))?.text.match(/https:\/\/\S+/)?.[0];
  assert.ok(link);
  const login = await app.request(link);
  const hint = cookie(login, 'swarm_text_hint');
  const hintHeader = login.headers.getSetCookie().find(v => v.startsWith('swarm_text_hint=')) ?? '';
  assert.ok(hint);
  assert.match(hintHeader, /HttpOnly/i);
  assert.match(hintHeader, /SameSite=Lax/i);
  assert.match(hintHeader, /Secure/i);
  assert.match(hintHeader, /Max-Age=7776000/i);
  assert.equal(hintHeader.includes(phone), false);
  assert.equal(hintHeader.includes(existing.id), false);
  assert.match(decodeURIComponent(hint.slice(hint.indexOf('=') + 1)), /^[\w-]{43}\.[A-Za-z0-9+/=]+$/);

  const r = await google('phone-google', 'phone-google@example.test', hint);
  assert.equal(r.headers.get('location'), `${origin}/?login=google_phone_choice`);
  assert.equal(cookie(r, 'swarm_session'), '');
  assert.equal(users(), starting + 1);
  const choice = cookie(r, 'swarm_google_phone_choice');
  const attempt = await post('/api/auth/phone/start', { phone, google: true }, choice);
  assert.equal(attempt.status, 200);
  const { id } = await attempt.json() as any;
  const code = codeFor(phone);
  assert.ok(code);
  assert.equal((await post('/api/auth/phone/verify', { id, code, google: true })).status, 410);
  assert.equal((await post('/api/auth/phone/verify', { id, code }, choice)).status, 400);
  const result = await post('/api/auth/phone/verify', { id, code, google: true }, choice);
  assert.equal(result.status, 200);
  assert.ok(cookie(result, 'swarm_text_hint'), 'phone code verification also remembers the browser');
  assert.equal((await me(cookie(result, 'swarm_session'))).id, existing.id);
  assert.equal((await me(cookie(await google('phone-google', 'phone-google@example.test', hint), 'swarm_session'))).id, existing.id);
  assert.equal(users(), starting + 1);
  assert.equal((await post('/api/auth/google/phone-choice', { action: 'create' }, choice)).status, 410);

  const next = await google('separate-google', 'separate@example.test', hint);
  const separate = await post('/api/auth/google/phone-choice', { action: 'create' }, cookie(next, 'swarm_google_phone_choice'));
  assert.equal(separate.status, 200);
  assert.equal((await me(cookie(separate, 'swarm_session'))).email, 'separate@example.test');
  assert.equal(users(), starting + 2);
});

test('Google errors take precedence over a valid hint, and tampered or expired hints are ignored', async () => {
  const phone = '15550100111';
  const { id: owner } = createAccount({ phone });
  const link = messagingActionLink(owner, 'connect', 'github', 'imessage');
  const signed = await app.request(link);
  const hint = cookie(signed, 'swarm_text_hint');
  assert.ok(hint, 'opening a signed app link remembers the browser');
  assert.equal((await me(hint)) ?? null, null, 'the browser hint cannot authenticate');
  assert.equal(cookie(await app.request(link + 'x'), 'swarm_text_hint'), '');

  createAccount({ email: 'planted-google-email@example.test' });
  const count = users();
  const collision = await google('google-collision', 'planted-google-email@example.test', hint);
  assert.equal(collision.headers.get('location'), `${origin}/?login=google_link_required`);
  assert.equal(cookie(collision, 'swarm_google_phone_choice'), '');

  db.exec(`CREATE TRIGGER fixture_google_promotion_failed BEFORE INSERT ON google_identities
    WHEN NEW.subject='google-promotion-failure' BEGIN SELECT RAISE(ABORT,'fixture binding failure'); END`);
  try {
    const failure = await google('google-promotion-failure', 'google-promotion-failure@example.test', hint);
    assert.equal(failure.headers.get('location'), `${origin}/?login=google_invalid`);
    assert.equal(cookie(failure, 'swarm_google_phone_choice'), '');
    assert.equal(users(), count);
  } finally { db.exec('DROP TRIGGER fixture_google_promotion_failed'); }

  const changed = hint.replace(/=(.)/, (_, start) => `=${start === 'a' ? 'b' : 'a'}`);
  const tampered = await google('tampered-google-hint', 'tampered-google-hint@example.test', changed);
  assert.match(tampered.headers.get('location')!, /signed_in=1/);
  db.prepare('UPDATE messaging_text_hints SET expires_at=0 WHERE user_id=?').run(owner);
  const expired = await google('expired-google-hint', 'expired-google-hint@example.test', hint);
  assert.match(expired.headers.get('location')!, /signed_in=1/);
});

test('a pending web connection intercepts an inbound without trusting an unverified form claim', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const session = await webAccount('attach@example.test');
  const owner = await me(session);
  const phone = '15550100103';
  const start = await post('/api/messaging/phone/start', { phone }, session);
  const { id } = await start.json() as any;
  const before = users();
  await send(phone, 'Hello');
  assert.equal(users(), before);
  assert.equal(accountByPhone(phone), null);
  const verified = await post('/api/messaging/phone/verify', { id, code: codeFor(phone) }, session);
  assert.equal(verified.status, 200);
  assert.ok(cookie(verified, 'swarm_text_hint'));
  assert.equal(accountByPhone(phone)?.id, owner.id);
  // Settle the scheduled connect poll while the fixture database is still open.
  t.mock.timers.tick(3000);
  await drain(owner.id);
});

test('verified merge keeps the target primary, moves both Bot histories and links, and repeats safely', async () => {
  const targetSession = await webAccount('merge-target@example.test');
  const target = await me(targetSession);
  const sourcePhone = '15550100104';
  await send(sourcePhone, 'Create the existing text account');
  const source = accountByPhone(sourcePhone)!;
  await turn(source.id);
  const bot = primary(source.id), keep = primary(target.id);
  const sourceSession = await webAccount(source.email);
  const loginSecrets = { username: 'vault-source-user@example.test', password: 'fixture-vault-transfer-password' };
  const cardSecrets = { name: 'Vault Transfer Fixture Card', number: '4242424242424242', expiry: '12/40' };
  const login = createItem(source.id, { type: 'login', label: 'Shared login', site: 'example.test', secrets: loginSecrets });
  const card = createItem(source.id, { type: 'card', label: 'Shared card', secrets: cardSecrets });
  grantSession(source.id, login.id, bot.id, 'https://example.test');
  assert.ok(hasSessionGrant(source.id, login.id, bot.id, 'https://example.test'));
  const keptLogin = createItem(target.id, { type: 'login', label: login.label, site: login.site, secrets: { password: 'fixture-kept-password' } });
  createItem(target.id, { type: 'login', label: 'Shared login (2)', site: login.site, secrets: { password: 'fixture-suffixed-password' } });
  const keptCard = createItem(target.id, { type: 'card', label: card.label, secrets: {} });
  const sourceVaultFields = db.prepare('SELECT rev,sealed FROM vault_items WHERE id=?').get(login.id) as { rev: number; sealed: string };
  appendRow(bot.id, 'message', { type: 'message', role: 'user', text: 'Source transcript' });
  db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES(?,?,?,?)').run('memory-merge', bot.id, 'Source memory', Date.now());
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('routine-merge', bot.id, 'Source routine', 'Test', '0 9 * * 1', 'UTC', 0, Date.now());
  db.prepare('INSERT INTO usage_events(user_id,bot_id,kind,provider,model,created_at) VALUES(?,?,?,?,?,?)')
    .run(source.id, bot.id, 'chat', 'fixture', 'merge-usage', Date.now());
  setPrefs(source.id, { activeBotId: bot.id, forward: 'engaged' });

  saveOpenRouterKey(source.id, 'fixture-openrouter-credential', 'oauth');
  savePrivateKey(source.id, 'direct', 'fixture-direct-credential');
  savePrivateKey(target.id, 'direct', null);
  db.prepare('INSERT INTO openrouter_identities(subject,user_id,created_at) VALUES(?,?,?)').run('fixture-openrouter-user', source.id, Date.now());
  db.prepare('INSERT INTO apple_refresh_tokens(user_id,client_id,token) VALUES(?,?,?)')
    .run(source.id, 'fixture-apple-client', sealSecret('fixture-apple-credential'));
  const currentConfig = { views: ['fixture dashboard'] };
  db.prepare('INSERT INTO ui_config(user_id,doc,schema_version,revision,updated_at,updated_by) VALUES(?,?,?,?,?,?)')
    .run(source.id, JSON.stringify(currentConfig), 1, 2, Date.now(), source.id);
  db.prepare("INSERT INTO coordination_supervision(user_id,primary_bot_id,source_cursor) VALUES(?,?,?)").run(source.id, bot.id, 37);
  db.prepare("INSERT INTO routine_runs(user_id,routine_id,kind,at) VALUES(?,?,'manual',?)")
    .run(source.id, 'routine-merge', Date.now());
  db.prepare("INSERT INTO provision_jobs(id,kind,user_id,status,next_at,created_at,updated_at) VALUES(?,?,?,'done',0,0,0)")
    .run('fixture-provision-job', 'create', source.id);
  saveAccountPreferences(source.id, { askBeforeComputer: true, apiApprovalLevel: 'standard' });
  saveAccountPreferences(target.id, { askBeforeComputer: false, apiApprovalLevel: 'every_action' });
  const files = (id: string) => path.join(root, 'files', id, 'fixture.txt');
  for (const id of [source.id, bot.id]) {
    fs.mkdirSync(path.dirname(files(id)), { recursive: true });
    fs.writeFileSync(files(id), `Source file for ${id}`);
  }
  const openRouterEnvelope = db.prepare('SELECT encrypted_key FROM provider_connections WHERE user_id=?').pluck().get(source.id);
  const privateEnvelope = db.prepare('SELECT secret FROM private_api_keys WHERE user_id=?').pluck().get(source.id);

  const args = { phone: sourcePhone, merge: true };
  assert.equal((await post('/api/messaging/phone/start', args)).status, 401);
  const start = await post('/api/messaging/phone/start', args, targetSession);
  const { id } = await start.json() as any;
  const code = codeFor(sourcePhone)!;
  assert.match(code, /^\d{6}$/);
  assert.equal((await post('/api/messaging/phone/verify', { id, code: code === '000000' ? '111111' : '000000', merge: true }, targetSession)).status, 400);
  assert.ok(accountByPhone(sourcePhone));
  const otherSession = await webAccount(target.email);
  assert.equal((await post('/api/messaging/phone/verify', { id, code, merge: true }, otherSession)).status, 400);
  const merged = await post('/api/messaging/phone/verify', { id, code, merge: true }, targetSession);
  assert.equal(merged.status, 200, await merged.clone().text());
  const summary = await merged.json() as any;
  assert.deepEqual(summary.reconnectAfterMerge, ['github', 'gmail']);
  assert.ok(summary.mergeNotices.some((text: string) => text.includes(`FILES_DIR/${source.id}`)));
  assert.equal(fs.readFileSync(files(source.id), 'utf8'), `Source file for ${source.id}`);
  assert.equal(fs.readFileSync(files(bot.id), 'utf8'), `Source file for ${bot.id}`);
  assert.equal(personalOpenRouterKey(target.id), 'fixture-openrouter-credential');
  assert.equal(readPrivateKey(target.id, 'direct'), 'fixture-direct-credential');
  const movedOpenRouterEnvelope = db.prepare('SELECT encrypted_key FROM provider_connections WHERE user_id=?').pluck().get(target.id) as string;
  const movedPrivateEnvelope = db.prepare('SELECT secret FROM private_api_keys WHERE user_id=?').pluck().get(target.id) as string;
  assert.notEqual(movedOpenRouterEnvelope, openRouterEnvelope);
  assert.notEqual(movedPrivateEnvelope, privateEnvelope);
  assert.throws(() => openPrivate(source.id, 'provider:openrouter', movedOpenRouterEnvelope));
  assert.throws(() => openPrivate(source.id, 'api:direct', movedPrivateEnvelope));
  const apple = db.prepare('SELECT token FROM apple_refresh_tokens WHERE user_id=?').pluck().get(target.id) as string;
  assert.equal(openPrivate(target.id, 'apple:fixture-apple-client', apple), 'fixture-apple-credential');
  assert.equal(db.prepare("SELECT user_id FROM openrouter_identities WHERE subject='fixture-openrouter-user'").pluck().get(), target.id);
  const config = db.prepare('SELECT doc,updated_by FROM ui_config WHERE user_id=?').get(target.id) as { doc: string; updated_by: string };
  assert.deepEqual(JSON.parse(config.doc), currentConfig);
  assert.equal(config.updated_by, target.id);
  assert.equal(db.prepare('SELECT source_cursor FROM coordination_supervision WHERE user_id=? AND primary_bot_id=?').pluck().get(target.id, bot.id), 37);
  assert.equal(db.prepare("SELECT user_id FROM routine_runs WHERE routine_id='routine-merge'").pluck().get(), target.id);
  assert.equal(db.prepare("SELECT user_id FROM provision_jobs WHERE id='fixture-provision-job'").pluck().get(), target.id);
  assert.equal(accountPreferences(target.id).apiApprovalLevel, 'every_action');
  assert.ok(db.prepare('SELECT 1 FROM agent_evolution WHERE user_id=? AND bot_id=?').get(target.id, bot.id));
  assert.throws(() => db.prepare('UPDATE agent_evolution SET reason=? WHERE user_id=? AND bot_id=?').run('changed', target.id, bot.id),
    /Agent history is immutable/);
  assert.equal((await post('/api/messaging/phone/verify', { id, code, merge: true }, targetSession)).status, 200);
  assert.equal(accountByPhone(sourcePhone)?.id, target.id);
  assert.equal(primary(target.id).id, keep.id);
  assert.equal(listBots(target.id).find(b => b.id === bot.id)?.name, 'Quinn (2)');
  assert.equal(getLink(target.id, 'imessage')?.phone, sourcePhone);
  assert.equal(getPrefs(target.id).activeBotId, bot.id);
  assert.equal((db.prepare("SELECT user_id FROM usage_events WHERE model='merge-usage'").get() as any).user_id, target.id);
  assert.ok(db.prepare("SELECT 1 FROM memories WHERE id='memory-merge' AND bot_id=?").get(bot.id));
  assert.ok(db.prepare("SELECT 1 FROM routines WHERE id='routine-merge' AND bot_id=?").get(bot.id));
  assert.ok(db.prepare('SELECT 1 FROM messaging_account_merges WHERE source_id=? AND target_id=?').get(source.id, target.id));
  assert.ok(!db.prepare('SELECT 1 FROM users WHERE id=?').get(source.id));
  assert.throws(() => mergeVerifiedAccount(target.id, source.id, { kind: 'phone', subject: sourcePhone, sessionHash: 'invalid' }, []), /Sign in again/);
  assert.deepEqual(mergeVerifiedAccount(target.id, source.id, { kind: 'phone', subject: sourcePhone, sessionHash: sessionHash(targetSession.split('=')[1]) }, []).reconnect, ['github', 'gmail']);

  const vault = await app.request('/api/vault/items', { headers: { cookie: targetSession } });
  assert.equal(vault.status, 200);
  const { items } = await vault.json() as { items: { id: string; label: string }[] };
  const labelFor = (id: string) => items.find(item => item.id === id)?.label;
  assert.equal(labelFor(login.id), 'Shared login (3)');
  assert.equal(labelFor(card.id), 'Shared card (2)');
  assert.equal(labelFor(keptLogin.id), 'Shared login');
  assert.equal(labelFor(keptCard.id), 'Shared card');
  for (const [item, secrets] of [[login, loginSecrets], [card, cardSecrets]] as const) {
    assert.equal(revealItem(source.id, item.id), null);
    assert.equal((await post(`/api/vault/items/${item.id}/reveal`, {}, sourceSession)).status, 401);
    const revealed = await post(`/api/vault/items/${item.id}/reveal`, {}, targetSession);
    assert.equal(revealed.status, 200);
    assert.deepEqual(await revealed.json(), { secrets: { id: item.id, ...secrets } });
    assert.ok(db.prepare("SELECT 1 FROM vault_audit WHERE user_id=? AND item_id=? AND action='create'").get(target.id, item.id));
  }
  const movedVaultFields = db.prepare('SELECT rev,sealed FROM vault_items WHERE id=?').get(login.id) as typeof sourceVaultFields;
  assert.equal(movedVaultFields.rev, sourceVaultFields.rev + 1);
  assert.notEqual(movedVaultFields.sealed, sourceVaultFields.sealed);
  for (const table of ['vault_keys', 'vault_session_grants', 'vault_audit', 'vault_items']) {
    assert.equal(db.prepare(`SELECT 1 FROM ${table} WHERE user_id=?`).get(source.id), undefined);
  }
  assert.equal(db.prepare('SELECT 1 FROM vault_session_grants WHERE item_id=?').get(login.id), undefined);
  assert.deepEqual(db.prepare("SELECT item_id, action FROM vault_audit WHERE user_id=? AND item_label='Account merge'").all(target.id),
    [{ item_id: null, action: 'update' }]);

  await send(sourcePhone, 'Continued after merge');
  await turn(target.id);
  const rows = await (await app.request(`/api/bots/${bot.id}/rows?limit=200`, { headers: { cookie: targetSession } })).json() as any;
  assert.ok(rows.rows.some((r: any) => r.body.text === 'Source transcript'));
  assert.ok(rows.rows.some((r: any) => r.body.text === 'Continued after merge' && r.body.from.kind === 'imessage'));
  const outbound = JSON.stringify({ summary, sent });
  for (const value of [...Object.values(loginSecrets), ...Object.values(cardSecrets)]) {
    assert.equal(outbound.includes(value), false, 'Merge output or outbound text contained a vault field');
  }
});

test('an unreadable vault field rolls back the whole merge, including newly created target keys', async () => {
  const targetSession = await webAccount('merge-vault-rollback@example.test');
  const { id: target } = await me(targetSession);
  const phone = '15550100152';
  const { id: source } = createAccount({ phone, source: 'text' });
  const bot = primary(source);
  const note = createItem(source, { type: 'note', label: 'Fixture note', secrets: { note: 'vault rollback fixture' } });
  const card = createItem(source, { type: 'card', label: 'Fixture card', secrets: { number: '5555555555554444' } });
  const sealed = db.prepare('SELECT sealed FROM vault_items WHERE id=?').pluck().get(card.id);
  db.prepare('UPDATE vault_items SET created_at=? WHERE id=?').run(1, note.id);
  db.prepare('UPDATE vault_items SET created_at=?,sealed=? WHERE id=?').run(2, JSON.stringify({ number: 'broken ciphertext' }), card.id);
  const proof = { kind: 'phone', subject: phone, sessionHash: sessionHash(targetSession.split('=')[1]) } as const;
  const key = db.prepare('SELECT wrapped_dek FROM vault_keys WHERE user_id=?').pluck();
  const originalKey = key.get(source);
  assert.throws(() => mergeVerifiedAccount(target, source, proof, []),
    error => error instanceof AccountMergeError && /Could not transfer credentials in vault_items/.test(error.message));
  assert.equal(accountByPhone(phone)?.id, source);
  assert.equal(primary(source).id, bot.id);
  assert.equal(key.get(source), originalKey);
  assert.equal(key.get(target), undefined);
  assert.equal(revealItem(target, note.id), null);
  assert.equal(revealItem(source, note.id)?.note, 'vault rollback fixture');
  assert.equal(db.prepare('SELECT 1 FROM vault_audit WHERE user_id=?').get(target), undefined);
  assert.equal(db.prepare('SELECT 1 FROM messaging_account_merges WHERE source_id=?').get(source), undefined);

  db.prepare('UPDATE vault_items SET sealed=? WHERE id=?').run(sealed, card.id);
  mergeVerifiedAccount(target, source, proof, []);
  assert.ok(key.get(target));
  assert.equal(key.get(source), undefined);
  assert.equal(revealItem(target, note.id)?.note, 'vault rollback fixture');
  assert.equal(revealItem(target, card.id)?.number, '5555555555554444');
});

test('unclassified account rows and session dependents block the merge without losing either account', async () => {
  const targetSession = await webAccount('merge-guard-target@example.test');
  const { id: target } = await me(targetSession);
  const phone = '15550100150';
  const { id: source } = createAccount({ phone, source: 'text' });
  const bot = primary(source);
  const account = accountByPhone(phone)!;
  const sourceSession = await webAccount(account.email);
  const sourceHash = sessionHash(sourceSession.split('=')[1]);
  const proof = { kind: 'phone', subject: phone, sessionHash: sessionHash(targetSession.split('=')[1]) } as const;

  const cases = [
    ['future_account_data', 'user_id TEXT NOT NULL', source, /no merge policy/],
    ['future_fk_data', 'owner_ref TEXT NOT NULL REFERENCES users ON DELETE CASCADE', source, /no merge policy/],
    ['future_email_data', 'email_ref TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE', account.email, /no merge policy/],
    ['future_session_data', 'session_ref TEXT NOT NULL REFERENCES auth_sessions(token) ON DELETE CASCADE', sourceHash, /depends on a record/],
  ] as const;
  for (const [table, definition, ref, expected] of cases) {
    db.exec(`CREATE TABLE ${table} (${definition}, note TEXT NOT NULL)`);
    try {
      db.prepare(`INSERT INTO ${table} VALUES(?,?)`).run(ref, 'Keep this');
      assert.throws(() => mergeVerifiedAccount(target, source, proof, []), error => error instanceof AccountMergeError && expected.test(error.message));
      assert.equal(accountByPhone(phone)?.id, source);
      assert.equal(primary(source).id, bot.id);
      assert.equal(db.prepare(`SELECT note FROM ${table}`).pluck().get(), 'Keep this');
      assert.ok(db.prepare('SELECT 1 FROM auth_sessions WHERE token=?').get(sourceHash));
      assert.equal(db.prepare('SELECT 1 FROM messaging_account_merges WHERE source_id=?').get(source), undefined);
    } finally {
      db.exec(`DROP TABLE ${table}`);
    }
  }
});

test('a conflicting credential rolls back previously moved data', async () => {
  const targetSession = await webAccount('merge-conflict@example.test');
  const { id: target } = await me(targetSession);
  const phone = '15550100151';
  const { id: source } = createAccount({ phone, source: 'text' });
  const original = primary(source);
  savePrivateKey(source, 'direct', 'source-fixture-key');
  savePrivateKey(target, 'direct', 'target-fixture-key');
  const proof = { kind: 'phone', subject: phone, sessionHash: sessionHash(targetSession.split('=')[1]) } as const;
  assert.throws(() => mergeVerifiedAccount(target, source, proof, []), /Both accounts have credentials/);
  assert.equal(accountByPhone(phone)?.id, source);
  assert.equal(primary(source).id, original.id);
  assert.equal(primary(source).name, original.name);
  assert.equal(readPrivateKey(source, 'direct'), 'source-fixture-key');
  assert.equal(readPrivateKey(target, 'direct'), 'target-fixture-key');
});

test('Google OAuth can prove the source account and merge it into the current phone account', async () => {
  const target = createAccount({ phone: '15550100105', source: 'text' }).id;
  const targetSession = await webAccount((db.prepare('SELECT email FROM users WHERE id=?').get(target) as any).email);
  const newGoogle = await google('merge-google', 'merge-google@example.test');
  const source = await me(cookie(newGoogle, 'swarm_session'));
  const merge = await google('merge-google', source.email, targetSession, 'merge');
  assert.match(merge.headers.get('location')!, /accounts_merged/);
  assert.equal((await me(cookie(merge, 'swarm_session'))).id, target);
  assert.equal(listBots(target).length, 2);
  assert.equal((await me(cookie(await google('merge-google', source.email), 'swarm_session'))).id, target);
});

test('rate limits inbound across channels, pins lines, and retries provider 429 with one dispatch id', async () => {
  process.env.INKBOX_LINE_POOL = '+15550100201=line_a,+15550100202=line_b';
  const a = createAccount({ phone: '15550100106' }).id;
  const b = createAccount({ phone: '15550100107' }).id;
  try {
    await hook(inbound('15550100106', '/help', 'sms', undefined, '+15550100201'));
    assert.equal(directLine(a)?.id, 'line_a');
    assert.equal(directLine(b)?.id, 'line_b');
    await hook(inbound('15550100106', '/help', 'sms', undefined, '+15550100202'));
    await drain(a);
    assert.equal(getLink(a, 'sms')?.line, '+15550100201');
    assert.match(sent.at(-1)!.route, /line_a\/texts$/);
    rejectSendOnce = true;
    await deliver(a, { text: 'Test provider retry' }, { kind: 'system', channel: 'sms' });
    assert.equal(sent.at(-1)?.idempotency, throttledKey);
    for (let n = 0; n < 8; n++) await send('15550100106', '/help', n % 2 ? 'sms' : 'imessage');
    await drain(a);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM messaging_messages WHERE kind='inbound' AND user_id=?").get(a) as any).n, 6);
  } finally { delete process.env.INKBOX_LINE_POOL; }
});

test('text-triggered Composio write waits for approval and dispatches once after yes', async () => {
  const phone = '15550100108';
  const userId = createAccount({ phone }).id;
  const bot = primary(userId);
  enableBot(bot.id);
  const before = fixture.appExecutions.length;
  fixture.planAction('SWARM_APPS_EXECUTE', { ...fixture.appArgs, tool_slug: 'GITHUB_CREATE_ISSUE' });
  await send(phone, 'Open a fixture issue for me');
  await turn(userId);
  const card = sent.findLast(m => m.conversation_id === `thread-${phone}` && /needs your OK/.test(m.text))!;
  assert.match(card?.text, /GITHUB_CREATE_ISSUE/);
  const token = card.text.match(/yes ([A-Z0-9]{4})/)![1];
  assert.equal(fixture.appExecutions.length, before);
  await send(phone, `yes ${token}`);
  await turn(userId);
  assert.equal(fixture.appExecutions.length, before + 1);
  assert.match(JSON.stringify(fixture.appExecutions.at(-1)), new RegExp(userId));
  const ticket = new URL(card.text.match(/https:\/\/\S+/)![0]).pathname;
  assert.equal((await decision(ticket, 'allow')).status, 410);
});

function decision(url: string, value: string) {
  return app.request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin }, body: new URLSearchParams({ decision: value }) });
}

test('signed approval is one use, expires, and sends no credential values', async () => {
  const phone = '15550100109';
  const userId = createAccount({ phone }).id;
  const bot = primary(userId);
  await send(phone, '/help');
  await drain(userId);
  const make = async (id: string) => {
    const row = appendRow(bot.id, 'card', { type: 'card', card: 'approval', approvalId: id, tool: 'fixture_tool',
      title: 'fixture title with title-secret-value', detail: 'password: inline-secret-value', args: { access_token: 'tool-secret-value' }, status: 'pending' });
    db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, bot.id, row.seq, id, 'fixture_tool', 'pending', Date.now());
    await Promise.resolve();
    await drain(userId);
    const card = sent.findLast(m => m.text.includes('fixture_tool'))!;
    return new URL(card.text.match(/https:\/\/\S+/)![0]).pathname;
  };
  const live = await make('fixture-action-live');
  const opened = await app.request(live);
  assert.equal(opened.status, 200);
  assert.ok(cookie(opened, 'swarm_text_hint'));
  assert.equal((await decision(live, 'deny')).status, 200);
  assert.equal((await decision(live, 'allow')).status, 410);
  const expired = await make('fixture-action-expired');
  db.prepare('UPDATE messaging_actions SET expires_at=0 WHERE ref=?').run('fixture-action-expired');
  assert.equal((await decision(expired, 'allow')).status, 410);
  await deliver(userId, { text: 'api_key=fixture-app-project OAuth code: oauth-fixture-value' }, { channel: 'imessage', kind: 'system' });
  assert.doesNotMatch(JSON.stringify(sent), /inline-secret-value|tool-secret-value|title-secret-value|fixture-app-project|oauth-fixture-value|fixture-google-client-secret/);
});

test('a signed app connection opens without a session and confirms the exact authorization by text', async t => {
  const phone = '15550100110';
  const userId = createAccount({ phone }).id;
  const bot = primary(userId);
  enableBot(bot.id);
  await send(phone, '/help');
  await drain(userId);
  let callback: URL | undefined;
  const providerAccount = { id: 'new-fixture-authorization', toolkit: { slug: 'notion' }, status: 'ACTIVE' };
  t.mock.method(composio(), 'create', async () => ({
    sessionId: 'fixture-session',
    authorize: async (_slug: string, input: { callbackUrl: string }) => {
      callback = new URL(input.callbackUrl);
      return { redirectUrl: 'https://oauth.fixture/consent?opaque=not-for-text', id: providerAccount.id };
    },
  }));
  t.mock.method(composio().connectedAccounts, 'list', async () => ({ items: [providerAccount] }));
  const row = appendRow(bot.id, 'card', { type: 'card', card: 'connect', toolkit: 'notion', toolkitName: 'Notion', reason: 'fixture-reason-secret', status: 'pending' });
  await Promise.resolve();
  await drain(userId);
  const card = sent.findLast(m => m.text.includes('needs Notion'))!;
  assert.doesNotMatch(card.text, /fixture-reason-secret|not-for-text|new-fixture-authorization/);
  const url = new URL(card.text.match(/https:\/\/\S+/)![0]).pathname;
  assert.equal((await app.request(url)).status, 200);
  assert.equal(callback, undefined, 'a preview cannot start the provider request');
  const connect = await decision(url, 'connect');
  assert.equal(connect.status, 303);
  assert.equal(connect.headers.get('location'), 'https://oauth.fixture/consent?opaque=not-for-text');
  assert.equal((await decision(url, 'connect')).status, 410);
  assert.ok(callback);
  const altered = new URL(callback!);
  altered.searchParams.set('textChannel', 'sms');
  assert.doesNotMatch(await (await app.request(altered.pathname + altered.search)).text(), /<title>Connected<\/title>/);
  const response = await app.request(callback!.pathname + callback!.search);
  assert.match(await response.text(), /<title>Connected<\/title>/);
  await turn(userId);
  const stored = JSON.parse((db.prepare('SELECT body FROM rows WHERE bot_id=? AND seq=?').get(bot.id, row.seq) as any).body);
  assert.equal(stored.status, 'connected');
  assert.ok(stored.answerJobId);
  assert.equal(sent.filter(m => m.text.includes('Connected Notion. Your Bot will continue')).length, 1);
  await app.request(callback!.pathname + callback!.search);
  await turn(userId);
  assert.equal(sent.filter(m => m.text.includes('Connected Notion. Your Bot will continue')).length, 1);
});
