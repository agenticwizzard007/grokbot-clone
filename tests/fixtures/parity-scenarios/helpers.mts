// Seed helpers handed to every parity scenario. They write the throwaway SQLite database named by
// DB_PATH (set by scripts/apple-screenshot-server.mjs or the test that runs the seed), the way
// tests/fixtures/ios-screenshots.seed.mts does: invented names, no real user data, no provider,
// app or messaging credentials. Rows are written the way the agent loop writes them.
export async function seedHelpers() {
  if (!process.env.DB_PATH) throw new Error('Parity scenarios only seed a throwaway database: set DB_PATH');
  const { db } = await import('../../../server/src/db.js');
  (await import('../../../server/src/agent/rooms.js')).initRooms();
  const { createBot } = await import('../../../server/src/bots.js');
  const { appendRow, getBotRow } = await import('../../../server/src/store.js');
  const { botSlug } = await import('../../../server/src/lib/user-routes.js');
  const now = Date.now();
  const signedIn: { userId: string; session: string }[] = [];

  /** A signed-in, onboarded demo user with a session token for the swarm_session cookie. */
  async function createUser(input: { id?: string; email?: string; name?: string } = {}) {
    const userId = input.id ?? 'parity-demo-owner';
    const session = `${userId}-session`;
    db.prepare('INSERT INTO users(id,email,name,created_at) VALUES(?,?,?,?)').run(userId, input.email ?? 'parity@example.test', input.name ?? 'Alex Demo', now - 14 * 86400_000);
    // Loaded after the first user exists, as in the screenshot seed (it adds the onboarded_at column).
    await import('../../../server/src/accounts.js');
    db.prepare('UPDATE users SET onboarded_at=? WHERE id=?').run(now - 14 * 86400_000, userId);
    db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES(session_hash(?),?,?,?)').run(session, userId, now, now + 6 * 3600_000);
    signedIn.push({ userId, session });
    return { userId, session };
  }
  /** Marks a bot's setup as finished so it opens straight to chat. */
  const activateBot = (botId: string) => db.prepare("UPDATE bot_setups SET onboarding_status='active' WHERE bot_id=?").run(botId);
  /** The hash route of a bot's chat, for ScenarioResult.fragment. */
  const chatFragment = (botId: string) => `bot/${botSlug(getBotRow(botId)!)}`;
  const message = (botId: string, role: 'user' | 'assistant', text: string) => appendRow(botId, 'message', { type: 'message', role, text });

  return { db, now, users: () => [...signedIn], createUser, createBot, activateBot, appendRow, getBotRow, botSlug, chatFragment, message };
}
export type SeedHelpers = Awaited<ReturnType<typeof seedHelpers>>;
