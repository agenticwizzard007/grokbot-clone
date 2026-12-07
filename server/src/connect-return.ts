/** Match the web app's ID-based chat route. Never accept a caller-provided URL/path. */
export function connectReturnPath(botId?: unknown): string | undefined {
  return typeof botId === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(botId) ? `/#bot/${encodeURIComponent(botId)}` : undefined;
}

/** Only call for native callback pages; appURL must come from server configuration. */
export function connectReturnLinks(appURL: string, botId?: unknown): string {
  const origin = new URL(appURL).origin;
  const path = connectReturnPath(botId);
  const link = new URL('so.swarms.app://connected');
  link.searchParams.set('server', origin);
  if (path) link.searchParams.set('to', path);
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // Custom-scheme handling varies by browser. A click opens separately so even an
  // unsupported-scheme error cannot replace this page and its browser fallback.
  return `<a id="swarm-return" href="${escape(link.href)}" target="_blank" rel="noopener noreferrer">Return to Swarm</a><p><a href="${escape(origin + (path ?? '/'))}">Open in browser</a></p>`;
}
