import { appName, toolkitHasLogo } from '../tool-activity.js';
import type { ActivitySource } from './types.js';
import { redactText, redactValue } from './redact.js';
import { mcpToolDisplay } from '../mcp/labels.js';

/** Swarm tools grouped under a readable app name. Unknown tools fall back to "Swarm". */
const SWARM_APPS: [RegExp, string, ActivitySource][] = [
  [/^shell$/, 'Shell', 'shell'],
  [/^(computer_|open_browser$|wait_for_browser_access$|browser_)/, 'Computer', 'computer'],
  [/^(web_search|web_fetch|search_web|research_web|find_places|fetch_url|read_url)/, 'Web', 'web'],
  [/^(create_task|update_task|list_tasks)$/, 'Tasks', 'swarm'],
  [/^(remember|forget|update_memory|memory_|recall)/, 'Memory', 'swarm'],
  [/^(save_file|read_file|list_files|delete_file)$/, 'Files', 'swarm'],
  [/routine|event_triggers|set_checkins/, 'Routines', 'swarm'],
  [/^(send_to_bot|create_bot|replicate_bot|retry_bot_setup|spawn_subagent|list_subagents|message_subagent|stop_subagent|create_group|post_to_group)$/, 'Team', 'swarm'],
  [/^(save_agent_setup|update_profile|get_platform_state)$/, 'Setup', 'swarm'],
  [/^(list_app_connections|search_apps|request_app_connection)$/, 'Connected apps', 'composio'],
  [/vault/, 'Vault', 'swarm'],
];

const sentence = (text: string) => text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
const words = (slug: string) => slug.replace(/[_-]+/g, ' ').trim().toLowerCase();
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** A short, single line summary of arguments: `key: value` pairs, secrets redacted. */
export function summarizeArgs(args: unknown, max = 160): string {
  const safe = redactValue(args);
  if (safe === undefined || safe === null) return '';
  if (typeof safe !== 'object') return clip(String(safe).replace(/\s+/g, ' '), max);
  const parts: string[] = [];
  for (const [key, value] of Object.entries(safe as Record<string, unknown>)) {
    if (value === undefined || value === null || value === '') continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    parts.push(`${words(key)}: ${clip(text.replace(/\s+/g, ' '), 60)}`);
  }
  return clip(parts.join(', '), max);
}

/** Pretty, redacted, size limited arguments for the expanded view. */
export function detailArgs(args: unknown, max = 64000): string | null {
  if (args === undefined || args === null) return null;
  const safe = redactValue(args);
  const text = typeof safe === 'string' ? safe : JSON.stringify(safe, null, 2);
  return text ? clip(text, max) : null;
}

export interface ToolDescription { app: string; appSlug: string | null; appLogo?: boolean; source: ActivitySource; action: string; args: string; argsDetail: string | null; stepText: string }

/**
 * Describes one real tool call for people. `label` is the human phrase the agent
 * loop already stored on the row, used for Swarm tools without a better name.
 */
export function describeTool(name: string, rawArgs: unknown, label: string, userId?: string | null): ToolDescription {
  const a = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs as Record<string, unknown> : {};
  // Connected apps through Composio: a direct slug or the execute wrapper.
  const slug = name === 'SWARM_APPS_EXECUTE' ? a.tool_slug : name;
  if (typeof slug === 'string' && /^[A-Z][A-Z0-9]*_[A-Z0-9_]{1,180}$/.test(slug) && !/^(COMPOSIO|SWARM)_/.test(slug)) {
    const [toolkit, ...rest] = slug.split('_');
    const app = appName(toolkit.toLowerCase()) ?? sentence(words(toolkit));
    const action = sentence(words(rest.join('_')));
    const inner = name === 'SWARM_APPS_EXECUTE' ? a.arguments : rawArgs;
    return { app, appSlug: toolkit.toLowerCase(), appLogo: toolkitHasLogo(toolkit), source: 'composio', action, args: summarizeArgs(inner), argsDetail: detailArgs(inner), stepText: `Calling ${app}: ${action.toLowerCase()}` };
  }
  if (name === 'SWARM_APPS_SEARCH') {
    const app = appName(a.toolkit) ?? 'Connected apps';
    const action = 'Find actions';
    return { app, appSlug: typeof a.toolkit === 'string' ? a.toolkit.toLowerCase() : null, appLogo: toolkitHasLogo(a.toolkit), source: 'composio', action, args: summarizeArgs({ query: a.query }), argsDetail: detailArgs(rawArgs), stepText: `Searching ${app} actions` };
  }
  if (name.startsWith('mcp_')) {
    // The account's server name and the tool's own name; never the hashed model-facing name.
    const mcp = mcpToolDisplay(name, userId)!;
    return { app: mcp.server, appSlug: null, source: 'mcp', action: mcp.tool, args: summarizeArgs(rawArgs), argsDetail: detailArgs(rawArgs), stepText: `Calling ${mcp.label}` };
  }
  if (name === 'shell') {
    const command = typeof a.command === 'string' ? a.command : typeof a.cmd === 'string' ? a.cmd : '';
    const shown = clip(redactText(command).replace(/\s+/g, ' '), 120);
    return { app: 'Shell', appSlug: null, source: 'shell', action: 'Run command', args: shown || summarizeArgs(rawArgs), argsDetail: detailArgs(rawArgs), stepText: shown ? `Running: ${clip(shown, 60)}` : 'Running a command' };
  }
  // Connecting an app names that app with its logo ("Connecting Hacker News"), never its slug.
  const connecting = name === 'request_app_connection' ? appName(a.toolkit) : undefined;
  if (connecting) {
    const slug = String(a.toolkit).toLowerCase();
    return { app: connecting, appSlug: slug, appLogo: toolkitHasLogo(slug), source: 'composio', action: `Connect ${connecting}`, args: summarizeArgs(rawArgs), argsDetail: detailArgs(rawArgs), stepText: `Connecting ${connecting}` };
  }
  const match = SWARM_APPS.find(([pattern]) => pattern.test(name));
  const app = match?.[1] ?? 'Swarm';
  const action = sentence(label?.trim() || words(name));
  return { app, appSlug: null, source: match?.[2] ?? 'swarm', action, args: summarizeArgs(rawArgs), argsDetail: detailArgs(rawArgs), stepText: action };
}

/** Tool output as redacted text, truncated for storage. */
export function resultText(output: unknown, max = 16000, imageNote = '[Screenshot: sent to the Bot as an image]'): { text: string | null; truncated: boolean } {
  if (output === undefined || output === null) return { text: null, truncated: false };
  let text: string;
  if (typeof output === 'string') {
    // Pretty print JSON output so the expanded view is readable.
    try { const parsed = JSON.parse(output); text = typeof parsed === 'object' && parsed ? JSON.stringify(redactValue(parsed), null, 2) : redactText(output); }
    catch { text = redactText(output); }
  } else if (Array.isArray(output)) {
    // Responses API content parts: keep the text, describe images.
    text = output.map(part => part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text)
      : part && typeof part === 'object' && (part as { type?: string }).type === 'input_image' ? imageNote : JSON.stringify(part)).join('\n');
    text = redactText(text);
  } else text = JSON.stringify(redactValue(output), null, 2);
  if (!text) return { text: null, truncated: false };
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}
