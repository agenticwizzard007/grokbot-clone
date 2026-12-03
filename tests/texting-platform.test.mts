import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Directory } from '../server/src/platform/directory.js';

const dbUrl = process.env.TEST_DATABASE_URL;
test('platform Google plus phone proof reuses the tenant and can add a second text channel', { skip: !dbUrl }, async t => {
  const origin = 'https://swarm.test';
  Object.assign(process.env, { PLATFORM_URL: origin, SESSION_SECRET: 'local-platform-texting-fixture-secret', MESSAGING_SIGNUP_MODE: 'open',
    GOOGLE_CLIENT_ID: 'fixture-platform-client', GOOGLE_CLIENT_SECRET: 'fixture-platform-secret' });
  const schema = `texting_${randomBytes(8).toString('hex')}`;
  const admin = new Directory(dbUrl!);
  await admin.pool.query(`CREATE SCHEMA ${schema}`);
  const db = new URL(dbUrl!);
  db.searchParams.set('options', `-c search_path=${schema},public`);
  const directory = new Directory(db.href);
  t.after(async () => {
    await directory.pool.end();
    await admin.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.pool.end();
  });
  await directory.migrate();
  const { platformAuth } = await import('../server/src/platform/auth.js');
  const { platformMessaging } = await import('../server/src/platform/messaging.js');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture-key', alg: 'RS256' };
  let nonce = '', subject = '';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
    if (host === 'www.googleapis.com') return Response.json({ keys: [jwk] });
    if (host === 'oauth2.googleapis.com') {
      return Response.json({ id_token: await new SignJWT({ sub: subject, email: 'p@example.test', email_verified: true, nonce })
        .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' }).setIssuer('https://accounts.google.com')
        .setAudience('fixture-platform-client').setIssuedAt().setExpirationTime('5m').sign(privateKey) });
    }
    throw Error('Fixture prohibits external calls.');
  });
  const phone = '15550100080';
  const tenant = await directory.identity('phone', phone, { name: 'Phone first' });
  await directory.pool.query("INSERT INTO messaging_routes(tenant_id,channel,phone,conversation_id) VALUES ($1,'imessage',$2,'fixture-conversation')", [tenant, phone]);
  const envelopes = { create: async () => {}, encrypt: async () => 'fixture-bytes' } as any;
  let code = '';
  const messenger = {
    ready: () => true, verify: () => true, line: async () => null,
    async send(_channel: string, _destination: unknown, message: { text: string }) {
      code = message.text.match(/code is (\d{6})/)?.[1] ?? '';
      return 'sent-fixture';
    },
  };
  const app = new Hono().route('/api/auth', platformAuth(directory, envelopes, () => {}))
    .route('/', platformMessaging(directory, envelopes, {} as any, () => {}, messenger));
  const cookie = (r: Response, name: string) => r.headers.getSetCookie().find(v => v.startsWith(`${name}=`))?.split(';')[0] ?? '';
  const post = (url: string, body: unknown, cookies = '') => app.request(url, { method: 'POST',
    headers: { 'content-type': 'application/json', cookie: cookies }, body: JSON.stringify(body) });
  const google = async (id: string, hint = '') => {
    subject = id;
    const start = await app.request('/api/auth/google/start', { headers: { cookie: hint } });
    const provider = new URL(start.headers.get('location')!);
    nonce = provider.searchParams.get('nonce')!;
    return app.request(`/api/auth/google/callback?state=${provider.searchParams.get('state')}&code=fixture`,
      { headers: { cookie: [cookie(start, 'swarm_google_attempt'), hint].filter(Boolean).join('; ') } });
  };
  const ordinary = await google('fixture-ordinary-google-subject');
  assert.equal(ordinary.headers.get('location'), origin);
  assert.ok(cookie(ordinary, 'swarm_session'));

  const phoneStart = await post('/api/auth/phone/start', { phone });
  const { id: phoneId } = await phoneStart.json() as any;
  assert.match(code, /^\d{6}$/);
  const phoneSignIn = await post('/api/auth/phone/verify', { id: phoneId, code }, cookie(phoneStart, 'swarm_phone_attempt'));
  assert.equal(phoneSignIn.status, 200);
  const hint = cookie(phoneSignIn, 'swarm_text_hint');
  assert.ok(hint);
  assert.equal(hint.includes(phone), false);
  const choice = await google('fixture-google-subject', hint);
  assert.match(choice.headers.get('location')!, /google_phone_choice/);
  const proofCookie = cookie(choice, 'swarm_platform_google_phone');
  const beginPhone = await post('/api/auth/phone/start', { phone, google: true }, proofCookie);
  const { id } = await beginPhone.json() as any;
  assert.ok(id);
  assert.match(code, /^\d{6}$/);
  const phoneCookie = cookie(beginPhone, 'swarm_phone_attempt');
  assert.equal((await post('/api/auth/phone/verify', { id, code, google: true }, phoneCookie)).status, 410);
  const verified = await post('/api/auth/phone/verify', { id, code, google: true }, `${proofCookie}; ${phoneCookie}`);
  assert.equal(verified.status, 200);
  const { user, googleLinked } = await (await app.request('/api/auth/me', { headers: { cookie: cookie(verified, 'swarm_session') } })).json() as any;
  assert.equal(user.id, tenant);
  assert.equal(googleLinked, true);
  assert.equal((await directory.pool.query('SELECT count(*) AS n FROM tenants')).rows[0].n, '2');
  const inbound = { id: 'fixture-wa-event', event_type: 'whatsapp.received',
    data: { message: { id: 'fixture-wa-message', remote_number: `+${phone}`, conversation_id: 'wa-thread', text: 'Hi' } } };
  assert.ok((await post('/api/messaging/inkbox/webhook', inbound)).ok);
  const route = (await directory.pool.query("SELECT tenant_id FROM messaging_routes WHERE channel='whatsapp' AND phone=$1", [phone])).rows[0];
  assert.equal(route.tenant_id, tenant);
});
