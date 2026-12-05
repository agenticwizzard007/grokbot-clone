/**
 * Pure helpers that turn generated MCP tool names and per-Bot policy keys into
 * readable text. No database or DOM imports, so the server, the web client and
 * tests can all load this file. The server-side lookup of the account's server
 * name is mcpToolDisplay in ./labels.ts; this file cleans text that was already
 * stored or rendered with a raw key.
 *
 * Generated tool names look like `mcp_<12 hex>_<revision>_<tool>_<8 hex>` (see
 * mcpToolName in ./store.ts); per-Bot policy keys add `:bot:<botId>`.
 */

const BOT_SUFFIX = /:bot:\S*$/;

export const isMcpToolName = (name: string) => /^mcp_[0-9a-f]{6,}_/.test(name);

/** Strips the per-Bot suffix from a policy key, leaving the tool name. */
export const approvalKeyTool = (key: string) => key.replace(BOT_SUFFIX, '');

/** Any generated MCP tool name or per-Bot policy key inside free text. */
const MCP_IN_TEXT = /\bmcp_[0-9a-f]{12}_\d+_([A-Za-z0-9_-]+?)_[0-9a-f]{8}(?::bot:\S*)?(?![A-Za-z0-9_-])/g;
/** The same key after it went through an old slug humanizer: "mcp: 3422d08748ae 1 ask wiki question 073cec47:bot:bot x". */
const MCP_HUMANIZED = /\bmcp: [0-9a-f]{12} \d+ (.+?) [0-9a-f]{8}(?::bot:\S*(?: [A-Za-z0-9-]+)?)?(?=$|[\s.,;!?)])/gi;
/** An older run log step: "MCP: 1 ask wiki question 073cec47" (revision, words, name hash). */
const OLD_STEP = /\bMCP: \d+ ((?:[a-z0-9]+ )*?[a-z0-9]+) [0-9a-f]{8}(?![A-Za-z0-9])/g;
const STRAY_BOT_SUFFIX = /:bot:(?:bot[_ ])?[A-Za-z0-9-]+/g;

/** Rewrites raw MCP keys in display text to their readable tool names. Text without them is returned unchanged. */
export function stripMcpKeys(text: string): string {
  if (!text || !/mcp|:bot:/i.test(text)) return text;
  return text
    .replace(MCP_IN_TEXT, (_m, tool: string) => tool)
    .replace(MCP_HUMANIZED, (_m, tool: string) => tool)
    .replace(OLD_STEP, (_m, tool: string) => `MCP: ${tool}`)
    .replace(STRAY_BOT_SUFFIX, '');
}
