/** Apple provider transport. Credentials stay in this process and are never forwarded to tenants. */
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { connect, type ClientHttp2Session } from 'node:http2';
import { setPushSender, type PushMessage, type PushOutcome, type PushSender } from './sender.js';
import type { PushDevice } from './devices.js';

type Credentials = { key: string; keyId: string; teamId: string; topic: string };
type Dependencies = { connect?: typeof connect; now?: () => number; timeoutMs?: number };
export class APNsSender implements PushSender {
  readonly name = 'apns';
  private readonly key: KeyObject;
  private cached: { issued: number; token: string } | null = null;
  private readonly clock: () => number;
  constructor(private readonly credentials: Credentials, private readonly dependencies: Dependencies = {}) {
    this.key = createPrivateKey(credentials.key.includes('-----BEGIN') ? credentials.key : Buffer.from(credentials.key, 'base64'));
    if (this.key.asymmetricKeyType !== 'ec' || this.key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('APNs requires an ES256 key');
    if (![credentials.keyId, credentials.teamId, credentials.topic].every(value => /^[A-Za-z0-9.-]+$/.test(value))) throw new Error('Invalid APNs configuration');
    this.clock = dependencies.now ?? Date.now;
  }
  private token(): string {
    const issued = Math.floor(this.clock() / 1000);
    if (this.cached && issued >= this.cached.issued && issued - this.cached.issued < 50 * 60) return this.cached.token;
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = `${encode({ alg: 'ES256', kid: this.credentials.keyId })}.${encode({ iss: this.credentials.teamId, iat: issued })}`;
    const token = `${input}.${sign('sha256', Buffer.from(input), { key: this.key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
    this.cached = { issued, token };
    return token;
  }
  async send(device: PushDevice, message: PushMessage): Promise<PushOutcome> {
    const authorization = `bearer ${this.token()}`;
    const endpoint = device.environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    return new Promise(resolve => {
      let client: ClientHttp2Session | undefined;
      let submitted = false, finished = false;
      const finish = (outcome: PushOutcome) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        client?.destroy();
        resolve(outcome);
      };
      // Once a stream was submitted, transport errors cannot prove non-delivery.
      const failed = () => finish(submitted ? 'uncertain' : 'retry');
      const timer = setTimeout(failed, this.dependencies.timeoutMs ?? 10_000);
      try {
        client = (this.dependencies.connect ?? connect)(endpoint, { rejectUnauthorized: true });
        client.on('error', failed);
        client.on('close', failed);
        client.once('connect', () => {
          if (finished) return;
          try {
            const request = client!.request({ ':method': 'POST', ':path': `/3/device/${device.token}`,
              authorization, 'apns-topic': this.credentials.topic, 'apns-push-type': 'alert',
              'apns-priority': '10', 'apns-expiration': '0', 'apns-collapse-id': message.collapseId });
            let status = 0, body = '';
            request.on('response', headers => { status = Number(headers[':status']); });
            request.setEncoding('utf8');
            request.on('data', chunk => { if (body.length < 4096) body += chunk; });
            request.on('error', failed);
            request.on('end', () => {
              let reason = '';
              try { reason = JSON.parse(body).reason ?? ''; } catch { /* malformed error is not accepted */ }
              if (status === 200) finish('sent');
              else if (status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered') finish('gone');
              else if (status === 429 || status >= 500) finish('retry');
              else finish(status ? 'rejected' : 'uncertain');
            });
            submitted = true;
            request.end(JSON.stringify(message.payload));
          } catch { failed(); }
        });
      } catch { failed(); }
    });
  }
}

export function installAPNsSender(env: NodeJS.ProcessEnv = process.env): { ready: boolean; blocker: string | null } {
  const names = ['APNS_KEY_P8', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_TOPIC'] as const;
  if (names.some(name => !env[name])) {
    setPushSender(null);
    return { ready: false, blocker: 'missing_apns_configuration' };
  }
  try {
    setPushSender(new APNsSender({ key: env.APNS_KEY_P8!, keyId: env.APNS_KEY_ID!, teamId: env.APNS_TEAM_ID!, topic: env.APNS_TOPIC! }));
    return { ready: true, blocker: null };
  } catch {
    setPushSender(null);
    return { ready: false, blocker: 'invalid_apns_configuration' };
  }
}
