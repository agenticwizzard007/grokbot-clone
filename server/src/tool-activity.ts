/** Public operation labels shared by live events and historical transcript rows.
 * Use identifiers only: never echo arbitrary app arguments or document contents. */
/** Curated display names, so labels read right before the app catalog has loaded (and in the web client). */
const KNOWN_TOOLKITS: Record<string, string> = {
  gmail: 'Gmail', github: 'GitHub', googlecalendar: 'Google Calendar', googledrive: 'Google Drive', googlesheets: 'Google Sheets',
  linkedin: 'LinkedIn', notion: 'Notion', slack: 'Slack', hackernews: 'Hacker News',
};
/** Names and artwork from the app catalog (server only): the catalog's own name wins over a guessed one. */
const catalogToolkits = new Map<string, { name: string; logo: boolean }>();
const toolkitKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Called whenever the app catalog loads, so every label uses the toolkit's display name. */
export function rememberToolkits(items: readonly { slug?: string; name?: string; logo?: string }[]) {
  for (const item of items) {
    const name = typeof item.name === 'string' ? item.name.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    if (typeof item.slug === 'string' && name && !/^[A-Z0-9_]+$/.test(name)) catalogToolkits.set(toolkitKey(item.slug), { name, logo: !!item.logo });
  }
}

/** True for curated or catalog toolkits. Used to validate explicit action slugs, never to match prose. */
export const isKnownToolkit = (value: string) => { const key = toolkitKey(value); return !!KNOWN_TOOLKITS[key] || catalogToolkits.has(key); };

/** True when the app catalog has artwork for this toolkit, so its logo can be shown instead of a letter. */
export const toolkitHasLogo = (value: unknown) => typeof value === 'string' && !!catalogToolkits.get(toolkitKey(value))?.logo;

/**
 * The display name of a toolkit for any label: "Hacker News" for hackernews or HACKERNEWS, never an upper
 * case slug. Curated names first, then the catalog's name, then the slug in words with a capital letter.
 */
export function appName(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,79}$/i.test(value)) return undefined;
  const key = toolkitKey(value);
  return KNOWN_TOOLKITS[key] ?? catalogToolkits.get(key)?.name ?? value.toLowerCase().replace(/[_-]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

export function appToolLabel(name: string, args?: unknown): string | undefined {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
  if (name === 'list_app_connections') return 'Checking app connections';
  if (name === 'search_apps') return 'Finding available apps';
  if (name === 'request_app_connection') return `Connecting ${appName(a.toolkit) ?? 'an app'}`;
  if (name === 'SWARM_APPS_SEARCH') return `Finding ${appName(a.toolkit) ?? 'app'} actions`;
  const slug = name === 'SWARM_APPS_EXECUTE' ? a.tool_slug : name;
  if (typeof slug !== 'string' || !/^[A-Z][A-Z0-9]*_[A-Z0-9_]{1,180}$/.test(slug) || /^(COMPOSIO|SWARM)_/.test(slug)) return undefined;
  const [toolkit, ...operation] = slug.split('_');
  const action = operation.join(' ').toLowerCase();
  return `${appName(toolkit) ?? 'Connected app'}: ${action.charAt(0).toUpperCase()}${action.slice(1)}`;
}
