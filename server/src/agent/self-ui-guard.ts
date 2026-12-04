import { env } from '../env.js';

/**
 * Agents never open or drive Swarm's own app in their browser (chat fixes t205u): settings, MCP servers and app
 * connections have native tools and chat cards, and the user never signs in to Swarm inside an agent's browser.
 * Matches the app, server and platform origins by host (scheme-insensitive, so http and https are both refused).
 */
const hostOf = (url: string) => { try { return new URL(url).host.toLowerCase(); } catch { return null; } };

export function isSwarmSelfUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const text = raw.trim();
  const target = hostOf(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  if (!target) return false;
  return [env.appUrl, env.serverUrl, process.env.PLATFORM_URL ?? ''].map(hostOf).some(host => !!host && host === target);
}

export const SELF_UI_REFUSAL = 'Refused: this is the Swarm app itself. Never open or drive Swarm\'s own app, Settings or sign-in page in your browser, and never ask the user to sign in to Swarm there. Use native tools instead: add_mcp_server and list_mcp_servers for MCP servers, request_app_connection for apps, get_platform_state for configuration, and request_takeover when the user must act on your screen.';
