import { asksBeforeEveryAction } from '../agent/approval-level.js';
import { currentBotId, currentUserId } from '../usage-context.js';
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
