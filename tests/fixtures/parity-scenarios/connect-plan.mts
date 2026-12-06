// PAR-56 (S25), with a plan: the connect scenario's account with a Claude plan selected, so it has
// model access (the same hasModelAccess signal the web connect prompt uses) and the native prompt
// must stay hidden. The flag is on for this account, so a hidden prompt is the visibility rule at
// work, not the flag. The Mac smoke expects the Debug-only probe line "hidden"; the iPhone test
// (ConnectPromptWithPlanParityUITests) asserts the prompt never appears.
import { createHash } from 'node:crypto';
import type { Scenario } from './registry.mts';

// A throwaway local computer bridge, as in steer-touch. No real login or provider calls.
const BRIDGE_TOKEN = 'parity-connect-plan-bridge';

export default {
  name: 'connect-plan',
  platforms: ['web', 'ios', 'mac'],
  web: {
    expect: ['Planner', 'Your week is planned on your Claude plan.'],
    absent: ['Connect a plan to start chatting', 'Connect a plan to get a reply', 'Add an API key'],
    // Absence during catalog loading proves nothing. Wait for the composer to confirm plan access.
    readySelector: '.model-pill[aria-busy="false"][aria-label*="Uses your Claude"]',
    async setup(base) {
      const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/cli-bridge`);
      let timer: ReturnType<typeof setTimeout>;
      try {
        await new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('connect-plan: demo bridge did not answer status')), 10_000);
          ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', version: 1, token: BRIDGE_TOKEN, device: 'Parity web test', nativeMcp: true, noGenerationDeadline: true, claudeLivePreview: true }));
          ws.onerror = () => reject(new Error('connect-plan: demo bridge connection failed'));
          ws.onclose = () => reject(new Error('connect-plan: demo bridge closed before status'));
          ws.onmessage = event => {
            const m = JSON.parse(String(event.data));
            if (!m.method) return;
            const reply = (result: unknown) => ws.send(JSON.stringify({ id: m.id, type: 'result', result }));
            if (m.method === 'status') {
              reply({ claude: { installed: true, authenticated: true, subscription: true }, codex: { installed: false, authenticated: false, subscription: false } });
              resolve();
            } else if (m.method === 'catalog') {
              reply({ models: [{ id: 'claude/default', name: 'Claude Code default', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', vision: true }],
                defaultModel: 'claude/default', plan: null, usage: { available: false, checkedAt: Date.now(), windows: [] } });
            } else ws.send(JSON.stringify({ id: m.id, type: 'error', error: 'Not available in this test.' }));
          };
        });
        return () => ws.close();
      } catch (error) { ws.close(); throw error; }
      finally { clearTimeout(timer!); }
    },
  },
  async seed(h) {
    const { userId } = await h.createUser({ id: 'parity-connect-plan-owner', name: 'Alex Demo' });
    const { setOverride } = await import('../../../server/src/lib/flags.js');
    setOverride(userId, 'native_connect_prompt', 'on');
    (await import('../../../server/src/cli/store.js')).selectCli(userId, 'claude');
    h.db.prepare("INSERT OR REPLACE INTO cli_runtimes(user_id,location) VALUES (?,'bridge')").run(userId);
    h.db.prepare('INSERT OR REPLACE INTO cli_pairings(user_id,token_hash,expires_at) VALUES (?,?,NULL)')
      .run(userId, createHash('sha256').update(BRIDGE_TOKEN).digest('hex'));
    const bot = h.createBot(userId, { name: 'Planner', isPrimary: true, avatarShape: 'bird-solo', avatarColor: 'green' });
    h.activateBot(bot.id);
    h.message(bot.id, 'user', 'Can you help me plan my week?');
    h.message(bot.id, 'assistant', 'Your week is planned on your Claude plan.');
    return { fragment: h.chatFragment(bot.id), expect: ['Your week is planned on your Claude plan.', 'Native connect prompt: hidden'] };
  },
} satisfies Scenario;
