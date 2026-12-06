// S26 iOS steer on touch (PAR-52, PAR-61, B12.1 to B12.2): the 'steer' chat (one message "Steered", one "Sent as a
// new message", flags turn_steer and enter_steers on), plus what a running turn needs on the offline demo server: the
// account runs on its Claude plan through a computer bridge, paired with the fixed demo token below.
// SteerTouchParityUITests (apple/SwarmUITests) connects to /api/cli-bridge with that token as the linked computer,
// answers the status check and holds the generation open, so the turn stays running while the test taps Steer and
// Queue in the iPhone composer. iOS only: web and the Mac smoke run the 'steer' scenario, which this one extends.
import { createHash } from 'node:crypto';
import type { Scenario } from './registry.mts';
import steer from './steer.mts';

/** Demo pairing token for the throwaway local server only (it pairs nothing else). Kept in sync with the iOS test. */
export const BRIDGE_TOKEN = 'parity-steer-touch-bridge';

export default {
  name: 'steer-touch',
  platforms: ['ios'],
  async seed(h) {
    const result = await steer.seed(h);
    await import('../../../server/src/cli/store.js');
    const [{ userId }] = h.users();
    const bot = h.db.prepare('SELECT id FROM bots WHERE user_id=? AND is_primary=1').get(userId) as { id: string };
    h.db.prepare('INSERT OR REPLACE INTO cli_preferences(user_id,provider) VALUES (?,?)').run(userId, 'claude');
    h.db.prepare("INSERT OR REPLACE INTO cli_runtimes(user_id,location) VALUES (?,'bridge')").run(userId);
    // expires_at NULL: a pairing the computer has already used, so a slow simulator start never outlives it.
    h.db.prepare('INSERT OR REPLACE INTO cli_pairings(user_id,token_hash,expires_at) VALUES (?,?,NULL)')
      .run(userId, createHash('sha256').update(BRIDGE_TOKEN).digest('hex'));
    h.db.prepare('UPDATE bots SET model=?,effort=? WHERE id=?').run('claude/default', 'high', bot.id);
    return result;
  },
} satisfies Scenario;
