import type { BotScreen, BrowserResult } from '../computers/types.js';

/** A navigation error alone is insufficient: a redirect may have already reached a server. */
export async function browserNavigationNotSent(name: string, args: any, result: BrowserResult, screen: BotScreen): Promise<boolean> {
  if (name !== 'browser_navigate' || !result.isError || typeof args?.url !== 'string') return false;
  const diagnostic = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
  const first = diagnostic.replace(/^### Error\s*\n/, '').split('\n')[0];
  let url: string;
  try {
    // Match Playwright MCP 0.0.85 checkUrlAndNavigate, including its loopback exception.
    const requested = args.url;
    const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(requested) || /^(about|data|blob|javascript):/i.test(requested);
    const loopback = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].some(host => requested.startsWith(host));
    url = new URL(hasScheme ? requested : `${loopback ? 'http' : 'https'}://${requested}`).href;
  } catch {
    // Only a genuinely invalid input plus the native diagnostic, never page-script text.
    return /^(?:Error: )?(?:browserBackend\.callTool|page\.goto): Protocol error \(Page\.navigate\): Cannot navigate to invalid URL$/.test(first);
  }
  const match = /^(?:Error: )?(?:browserBackend\.callTool|page\.goto): net::(ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED) at (\S+)$/.exec(first);
  if (!match || !screen.browser) return false;
  try { if (new URL(match[2]).href !== url) return false; } catch { return false; }
  try {
    // Include successful/static requests: otherwise a 302 before the failed destination is hidden.
    // Do not clear browser history or repeat the navigation to discover its outcome.
    const network = await screen.browser('browser_network_requests', { static: true });
    if (network.isError) return false;
    const text = network.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
    const section = /^### Result\n([\s\S]*?)(?:\n### |$)/.exec(text)?.[1].trim();
    if (!section) return false;
    const lines = section.split('\n').filter(line => line.trim());
    return lines.every(line => {
      const request = /^(?:\d+\. )?\[GET\] (\S+) => \[FAILED\] net::(ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED)$/.exec(line);
      return request !== null && new URL(request[1]).href === url && request[2] === match[1];
    });
  } catch { return false; } // Missing, malformed or unavailable evidence cannot establish no effect.
}
