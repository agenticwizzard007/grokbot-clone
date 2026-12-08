import type { BotScreen, BrowserResult } from '../computers/types.js';

/** A navigation error alone is insufficient: a redirect may have already reached a server. */
export async function browserNavigationNotSent(name: string, args: any, result: BrowserResult, screen: BotScreen): Promise<boolean> {
  if (name !== 'browser_navigate' || !result.isError || typeof args?.url !== 'string') return false;
  const diagnostic = result.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
  const first = diagnostic.replace(/^### Error\s*\n/, '').split('\n')[0];
  // Only an invalid input URL, never an arbitrary page error containing these words.
  if (/^(?:Error: )?page\.goto: Protocol error \(Page\.navigate\): Cannot navigate to invalid URL$/.test(first)) {
    try { new URL(args.url); } catch { return true; }
  }
  const match = /^(?:Error: )?page\.goto: net::(ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_REFUSED) at (\S+)$/.exec(first);
  if (!match || !screen.browser) return false;
  let url: string;
  try { url = new URL(args.url).href; if (new URL(match[2]).href !== url) return false; } catch { return false; }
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
