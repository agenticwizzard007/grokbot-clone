/**
 * Human labels for approval keys. People should only ever see the MCP server name and
 * the tool name, for example "DeepWiki: ask_wiki_question", never
 * `mcp_<hash>_1_ask_wiki_question_<hash>:bot:<botId>`. Used by the waiting reason and
 * chat notifications; the run log step uses the same lookup (mcpToolDisplay).
 */
import { mcpToolDisplay } from '../mcp/labels.js';
import { approvalKeyTool, isMcpToolName } from '../mcp/tool-label.js';

const sentence = (text: string) => text ? text.charAt(0).toUpperCase() + text.slice(1) : text;

/**
 * Short label for an approval shown outside its card (waiting reason, notifications).
 * `toolkitName` is the display name stored on the approval card (the MCP server name for
 * MCP tools), used when the account no longer has that server.
 * Returns null for keys that already read well, so callers keep their existing wording.
 */
export function approvalKeyLabel(key: string, options: { userId?: string; toolkitName?: string | null } = {}): string | null {
  if (key.startsWith('mac-risk:')) return 'Sensitive action on your Mac';
  const tool = approvalKeyTool(key);
  if (isMcpToolName(tool)) {
    const display = mcpToolDisplay(tool, options.userId)!;
    const stored = options.toolkitName?.trim();
    return `${display.server === 'MCP' && stored ? stored : display.server}: ${display.tool}`;
  }
  if (tool !== key) return sentence(tool.replace(/[_-]+/g, ' ').trim().toLowerCase());
  return null;
}
