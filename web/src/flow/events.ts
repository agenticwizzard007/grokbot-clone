// Event types that can change a bot's flow. Only events that name the bot cause a refetch:
// account-wide events (heartbeats, connection changes) reach a flow through the server's per-bot 'flow' event,
// which App routes through notifyFlow with its version, so it is not handled here as well.
const RELEVANT = new Set(['activity','live','heartbeat','skills','tasks','routines','setup','memories','bot','connections','messaging','output','handoff','loop','native']);
export function flowEventBot(event: unknown): string | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const e = event as { type?: unknown; botId?: unknown; bot?: { id?: unknown }; event?: { botId?: unknown } };
  if (typeof e.type !== 'string' || !RELEVANT.has(e.type)) return undefined;
  const id = e.botId ?? e.bot?.id ?? e.event?.botId;
  return typeof id === 'string' && id ? id : undefined;
}
