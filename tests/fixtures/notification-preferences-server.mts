// Isolated real server for the notification settings browser regression. No external services.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
const infoFile = process.argv[2];
const socket = net.createServer();
await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
const port = (socket.address() as net.AddressInfo).port;
await new Promise<void>(resolve => socket.close(() => resolve()));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-notification-settings-'));
const base = `http://127.0.0.1:${port}`;
Object.assign(process.env, {
  PORT: String(port), APP_URL: base, SERVER_URL: base, DB_PATH: path.join(temp, 'app.db'), FILES_DIR: path.join(temp, 'files'),
  CLI_PROFILES_DIR: path.join(temp, 'profiles'), SWARM_ROLE: 'standalone', SWARM_NO_SCHEDULER: '1', NODE_ENV: 'test',
  COMPUTER_PROVIDER: 'local', COMPOSIO_API_KEY: '', DIRECT_API_KEY: '', OPENROUTER_API_KEY: '', INKBOX_TUNNEL: '0',
  WHATSAPP_DISABLED: '1', SESSION_SECRET: 'notification-settings-fixture',
});
const source = fs.readFileSync('server/src/lib/flags.ts', 'utf8').split('export const FLAGS = {')[1].split('} as const')[0];
for (const [, flag] of source.matchAll(/^\s+(\w+): '(?:off|on)',/gm)) process.env[`SWARM_FLAG_${flag.toUpperCase()}`] = 'on';
if (process.argv[3] === 'off') {
  process.env.SWARM_FLAG_NATIVE_NOTIFICATIONS = 'off';
  process.env.SWARM_FLAG_REMOTE_PUSH = 'off';
}
const localFetch = globalThis.fetch;
globalThis.fetch = ((input: any, init: any) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return ['127.0.0.1', 'localhost'].includes(url.hostname) ? localFetch(input, init) : Promise.resolve(Response.json({ data: [], items: [] }));
}) as typeof fetch;
const { seedHelpers } = await import('./parity-scenarios/helpers.mts');
const h = await seedHelpers();
const owner = await h.createUser({ id: 'notification-settings-owner', email: 'wizzardagentic@gmail.com', name: 'Notification Test' });
const bot = h.createBot(owner.userId, { name: 'Notify Bot', isPrimary: true });
h.activateBot(bot.id);
h.appendRow(bot.id, 'card', { type: 'card', card: 'question', question: 'Review this pending question?', options: ['Yes', 'No'], status: 'pending', jobId: 'notification-test' } as any);
await import('../../server/src/index.ts');
fs.writeFileSync(infoFile, JSON.stringify({ base, session: owner.session }), { mode: 0o600 });
process.on('SIGTERM', () => { h.db.close(); fs.rmSync(temp, { recursive: true, force: true }); process.exit(0); });
