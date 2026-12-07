import { asksBeforeEveryAction } from '../agent/approval-level.js';
import { currentBotId, currentUserId, executionAudience } from '../usage-context.js';
import { agentCli } from './catalog.js';
import { cliSupportsNativeWebSearch } from './bridge.js';

/**
 * Shared with server search tool selection. This synchronous check does not probe a CLI.
 * agentCli resolves the current run's pinned plan, then the Bot/account billing choice.
 * Unknown or older remote bridges return false so server search remains available.
 * Structured/internal callers must still opt out separately.
 */
export function nativeWebSearchEnabled(userId: string | null | undefined,
  botId: string | null | undefined = currentUserId() === userId ? currentBotId() : null): boolean {
  if (!userId || asksBeforeEveryAction(userId)) return false;
  const provider = agentCli(userId, botId);
  return !!provider && cliSupportsNativeWebSearch(userId, provider);
}

/**
 * The exact per-turn decision: loop.ts passes this as the CLI webSearch flag and tools.ts uses it to
 * hide server search, so the model never loses both. Group turns and internal runs do not get native search.
 */
export function nativeWebSearchForTurn(userId: string | null | undefined, botId: string | null | undefined, roomId?: string | null): boolean {
  if (roomId || !botId || executionAudience(botId) === 'internal') return false;
  return nativeWebSearchEnabled(userId, botId);
}
