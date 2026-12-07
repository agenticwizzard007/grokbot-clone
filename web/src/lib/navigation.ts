import { botSlug, routeBot, linkedWork, workHash, workTabLabel, type WorkRoute } from './userRoutes';

export const APP_SECTIONS = ['general', 'appearance', 'agents', 'keys', 'usage', 'computer', 'messaging', 'permissions', 'apps', 'mcp', 'account', 'subscriptions', 'learning', 'vault', 'mac', 'phone', 'computers'] as const;
export const SETTINGS_LABELS: Record<AppSection, string> = {
  general: 'General', appearance: 'Layout', keys: 'API keys', usage: 'Usage', computer: 'Computer', messaging: 'Messaging',
  permissions: 'Permissions', apps: 'Connected apps', mcp: 'MCP servers', account: 'Account',
  subscriptions: 'Models & access', learning: 'Learning', agents: 'Agents', vault: 'Vault', mac: 'Your Mac', phone: 'Phone', computers: 'Computers',
};
export const BOT_TABS = ['general', 'skills', 'memories', 'routines', 'learning', 'analytics'] as const;
export type AppSection = typeof APP_SECTIONS[number];
export type BotSettingsTab = typeof BOT_TABS[number];
export type DetailTab = 'activity' | 'tasks' | 'library' | 'configuration';
export type SetupTab = 'responsibilities' | 'harness' | 'files' | 'history';
export type Screen =
  | { kind: 'bots' }
  | { kind: 'dashboards' }
  | { kind: 'dash'; dashboard: string }
  | { kind: 'loops' }
  | { kind: 'routines' }
  | { kind: 'loop' | 'handoff'; id: string }
  | { kind: 'output'; id: string; part?: string; send?: boolean }
  | { kind: 'chat'; bot: string }
  // `landing` marks a details link that names no known tab. It is never written to a hash:
  // the app resolves it to the panel's default tab (Flow for a new Bot, otherwise Activity).
  | { kind: 'details'; bot: string; tab: DetailTab; setup?: SetupTab; reports?: boolean; flow?: boolean; link?: string; landing?: true }
  | { kind: 'bot-settings'; bot: string; tab: BotSettingsTab }
  | { kind: 'settings'; section?: AppSection; use?: true; dashboards?: true }
  | { kind: 'work'; route: WorkRoute }
  | { kind: 'create' | 'group' | 'search' | 'apps' | 'first-run' };

/** Legacy Settings links use the same section parser as hash navigation. */
export function settingsLocationHash(location: { pathname: string; search: string; hash: string }): string {
  if (location.hash || location.pathname.replace(/\/$/, '') !== '/settings') return location.hash;
  const section = new URLSearchParams(location.search).get('section');
  const screen = parseScreen(section ? `#settings/${section}` : '#settings');
  return screen ? screenHash(screen) : '#settings';
}

export function parseScreen(hash: string): Screen | null {
  if (!hash.startsWith('#')) return null;
  if (hash === '#first-run') return { kind: 'first-run' };
  if (hash === '#dashboards') return { kind: 'dashboards' };
  if (hash === '#bots') return { kind: 'bots' };
  if (hash === '#loops') return { kind: 'loops' };
  if (hash === '#routines') return { kind: 'routines' };
  const item = hash.match(/^#(loop|handoff|output)\/([A-Za-z0-9_-]{1,256})(?:\?([^#]*))?$/);
  if (item) {
    const kind = item[1] as 'loop' | 'handoff' | 'output';
    if (kind !== 'output') return item[3] ? null : { kind, id: item[2] };
    const query = new URLSearchParams(item[3]);
    if ([...query.keys()].some(key => !['part', 'send'].includes(key))) return null;
    const part = query.get('part');
    if (part && !/^[A-Za-z0-9_-]{1,256}$/.test(part)) return null;
    return { kind, id: item[2], ...(part ? { part } : {}), ...(query.get('send') === '1' ? { send: true } : {}) };
  }
  if (hash === '#new-bot') return { kind: 'create' };
  if (hash === '#new-bot/group') return { kind: 'group' };
  if (hash === '#search' || hash === '#apps/connect') return { kind: hash === '#search' ? 'search' : 'apps' };
  if (hash === '#settings/appearance/use') return { kind: 'settings', section: 'appearance', use: true };
  if (hash === '#settings/dashboards' || hash === '#settings/appearance/dashboards') return { kind: 'settings', section: 'appearance', dashboards: true };
  if (/^#settings\/?$/.test(hash)) return { kind: 'settings' };
  const section = hash.replace(/^#(?:settings\/)?/, '').replace(/^whatsapp$/, 'messaging').replace(/^api-keys$/, 'keys');
  if (APP_SECTIONS.includes(section as AppSection)) return { kind: 'settings', section: section as AppSection };
  if (hash.startsWith('#settings/')) return { kind: 'settings' };
  const dashboard = hash.match(/^#dash\/([^/]{1,256})$/);
  if (dashboard) {
    try { const reference = decodeURIComponent(dashboard[1]); return /^[a-z0-9][a-z0-9_-]*$/i.test(reference) ? { kind: 'dash', dashboard: reference } : null; } catch { return null; }
  }
  const work = linkedWork(hash);
  if (work) return { kind: 'work', route: work };
  const match = hash.match(/^#bot\/([^/]{1,256})(?:\/(.*))?$/);
  if (!match) return null;
  let bot: string;
  try { bot = decodeURIComponent(match[1]); } catch { return null; }
  if (!bot) return null;
  const flow = match[2]?.match(/^details\/flow(?:\?link=([A-Za-z0-9_%.-]{1,768}))?$/);
  if (flow) {
    try { return { kind: 'details', bot, tab: 'activity', flow: true, ...(flow[1] ? { link: decodeURIComponent(flow[1]) } : {}) }; } catch { return null; }
  }
  const parts = match[2]?.split('/') ?? [];
  if (!parts.length) return { kind: 'chat', bot };
  if (parts[0] === 'settings' && parts.length <= 2 && BOT_TABS.includes((parts[1] ?? 'general') as BotSettingsTab))
    return { kind: 'bot-settings', bot, tab: (parts[1] ?? 'general') as BotSettingsTab };
  if (parts[0] !== 'details') return null;
  const detailTabs = { activity: 'activity', tasks: 'tasks', files: 'library', setup: 'configuration' } as const;
  const key = parts[1] ?? '';
  const tab = Object.hasOwn(detailTabs, key) ? detailTabs[key as keyof typeof detailTabs] : null;
  // Every details link opens the panel. Without a known tab it lands on the default tab,
  // and an unknown section inside a known tab opens that tab.
  if (!tab) return { kind: 'details', bot, tab: 'activity', landing: true };
  if (tab === 'configuration' && parts.length === 3 && ['responsibilities', 'harness', 'files', 'history'].includes(parts[2])) return { kind: 'details', bot, tab, setup: parts[2] as SetupTab };
  if (tab === 'library' && parts.length === 3 && parts[2] === 'reports') return { kind: 'details', bot, tab, reports: true };
  return { kind: 'details', bot, tab };
}

export function screenHash(screen: Screen): string {
  switch (screen.kind) {
    case 'first-run': return '#first-run';
    case 'bots': return '#bots';
    case 'dashboards': return '#dashboards';
    case 'dash': return `#dash/${encodeURIComponent(screen.dashboard)}`;
    case 'loops': return '#loops';
    case 'routines': return '#routines';
    case 'loop': case 'handoff': return `#${screen.kind}/${encodeURIComponent(screen.id)}`;
    case 'output': {
      const query = new URLSearchParams();
      if (screen.part) query.set('part', screen.part);
      if (screen.send) query.set('send', '1');
      return `#output/${encodeURIComponent(screen.id)}${query.size ? `?${query}` : ''}`;
    }
    case 'chat': return `#bot/${encodeURIComponent(screen.bot)}`;
    case 'details': return `#bot/${encodeURIComponent(screen.bot)}/details/${screen.flow ? `flow${screen.link ? `?link=${encodeURIComponent(screen.link)}` : ''}` : ({ activity: 'activity', tasks: 'tasks', library: 'files', configuration: 'setup' })[screen.tab]}${screen.setup ? `/${screen.setup}` : screen.reports ? '/reports' : ''}`;
    case 'bot-settings': return `#bot/${encodeURIComponent(screen.bot)}/settings/${screen.tab}`;
    case 'settings': if (screen.section === 'computers') return '#computers'; return `#settings${screen.section ? `/${screen.section}` : ''}${screen.use ? '/use' : screen.dashboards ? '/dashboards' : ''}`;
    case 'work': return workHash(screen.route);
    case 'create': return '#new-bot';
    case 'group': return '#new-bot/group';
    case 'search': return '#search';
    case 'apps': return '#apps/connect';
  }
}

// Server notices name Settings tabs in plain text so messaging channels stay readable.
// Earlier releases called Models & access "Subscriptions"; stored rows and older bridges still say so.
const SETTINGS_REFERENCE_SECTIONS = [
  ...APP_SECTIONS.map((section): [string, AppSection] => [SETTINGS_LABELS[section], section]),
  ['Subscriptions', 'subscriptions'] as [string, AppSection],
].sort((a, b) => b[0].length - a[0].length);
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SETTINGS_REFERENCE = new RegExp(`Settings (?:→|>) (${SETTINGS_REFERENCE_SECTIONS.map(([label]) => escapeRegExp(label)).join('|')})(?![\\w&])`, 'g');

export type SettingsReferencePart = string | { text: string; hash: string };
/**
 * Splits notice text around "Settings → Models & access" style references so the row can render
 * each one as a real in-app link to its existing #settings/<section> route, named with the tab's
 * current label (older rows may say "Subscriptions"). Returns null when the text names no Settings tab.
 */
export function settingsReferenceParts(text: string): SettingsReferencePart[] | null {
  const parts: SettingsReferencePart[] = [];
  let last = 0;
  for (const match of text.matchAll(SETTINGS_REFERENCE)) {
    const section = SETTINGS_REFERENCE_SECTIONS.find(([name]) => name === match[1])![1];
    if (match.index > last) parts.push(text.slice(last, match.index));
    // Stored rows keep the label from when they were written; the link always shows today's tab name.
    const label = match[0].slice(0, match[0].length - match[1].length) + SETTINGS_LABELS[section];
    parts.push({ text: label, hash: screenHash({ kind: 'settings', section }) });
    last = match.index + match[0].length;
  }
  if (!parts.length) return null;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** Structural parents never depend on how a screen was opened. */
export function parentScreen(screen: Screen): Screen | null {
  switch (screen.kind) {
    case 'routines': return { kind: 'bots' };
    case 'loops': return { kind: 'work', route: { tab: 'Tasks' } };
    case 'loop': return { kind: 'loops' };
    case 'handoff': case 'output': return { kind: 'bots' };
    case 'first-run': case 'chat': case 'create': case 'dash': case 'dashboards': return { kind: 'bots' };
    case 'group': return { kind: 'create' };
    case 'details':
      if (screen.flow && screen.link) return { ...screen, link: undefined };
      if (screen.reports) return { kind: 'details', bot: screen.bot, tab: 'library' };
      if (screen.setup) return { kind: 'details', bot: screen.bot, tab: 'configuration' };
      return { kind: 'chat', bot: screen.bot };
    case 'bot-settings': return { kind: 'chat', bot: screen.bot };
    case 'settings': return screen.use ? { kind: 'settings', section: 'appearance' } : screen.section ? { kind: 'settings' } : null;
    case 'work': return screen.route.botSlug ? { kind: 'work', route: { tab: screen.route.tab } } : null;
    default: return null;
  }
}

/** Delay scoped links until the roster arrives; never resolve across accounts. */
export function resolveScreen(screen: Screen, bots: { id: string; name: string; isPrimary?: boolean; kind?: string; hidden?: boolean }[], loaded: boolean): Screen | null {
  if (screen.kind === 'routines') {
    if (!loaded) return null;
    // Routines belong to Bot settings. Resolve identically on cold entry and from Loops.
    const candidates = bots.filter(bot => bot.kind !== 'room' && !bot.hidden).sort((a, b) => a.id.localeCompare(b.id));
    const bot = candidates.find(bot => bot.isPrimary) ?? candidates[0];
    return bot ? { kind: 'bot-settings', bot: botSlug(bot), tab: 'routines' } : { kind: 'bots' };
  }
  if ('bot' in screen) {
    const bot = routeBot(screen.bot, bots);
    if (!bot) return loaded ? { kind: 'bots' } : null;
    return { ...screen, bot: botSlug(bot) };
  }
  if (screen.kind === 'work' && screen.route.botSlug) {
    const bot = routeBot(screen.route.botSlug, bots);
    if (bot) return { kind: 'work', route: { ...screen.route, botSlug: botSlug(bot) } };
  }
  return screen;
}

export function outsideSurface(screen: Screen, other: Screen) {
  if (screen.kind === 'create' || screen.kind === 'group') return other.kind !== 'create' && other.kind !== 'group';
  if (screen.kind === 'work' && other.kind === 'work') return screenHash(screen) !== screenHash(other);
  return other.kind !== screen.kind;
}

type NavigationBot = { id: string; name: string; kind?: string };

export function backLabel(screen: Screen, bots: NavigationBot[] = []): string {
  if (screen.kind === 'work') return `Back to ${workTabLabel(screen.route.tab)}`;
  if (screen.kind === 'chat') return `Back to ${routeBot(screen.bot, bots)?.name ?? 'Bot'} chat`;
  if (screen.kind === 'details') return screen.flow ? 'Back to Flow' : screen.tab === 'library' ? 'Back to artifacts' : screen.tab === 'configuration' ? 'Back to setup' : 'Back to details';
  const names: Record<Screen['kind'], string> = {
    'first-run': 'model setup',
    routines: 'Routines', loops: 'Loops', loop: 'loop', handoff: 'handoff', output: 'output',
    dashboards: 'Dashboards', dash: 'dashboard', work: 'Tasks', details: 'details', bots: 'Bots', create: 'create a Bot', group: 'new group chat',
    'bot-settings': 'Bot settings', settings: 'Settings', chat: 'chat', search: 'search', apps: 'apps',
  };
  return `Back to ${names[screen.kind]}`;
}

export function parentLabel(screen: Screen, bots: NavigationBot[] = []): string {
  const parent = parentScreen(screen);
  return parent ? backLabel(parent, bots) : '';
}

/** Titles belong to the route, so hidden or lazy screens cannot overwrite them. */
export function screenTitle(screen: Screen, bots: NavigationBot[] = [], loaded = false): string {
  const bot = 'bot' in screen ? routeBot(screen.bot, bots) : undefined;
  const name = bot?.name ?? 'Bot';
  let title: string;
  switch (screen.kind) {
    case 'bots': title = 'Bots'; break;
    case 'dash': title = 'Dashboard'; break;
    case 'dashboards': title = 'Dashboards'; break;
    case 'loops': title = 'Loops'; break;
    case 'routines': title = 'Routines'; break;
    case 'loop': title = 'Loop'; break;
    case 'handoff': title = 'Handoff'; break;
    case 'output': title = 'Output'; break;
    case 'chat': title = name; break;
    case 'settings': title = screen.use ? 'Settings · About you' : screen.dashboards ? 'Settings · Dashboards' : screen.section ? `Settings · ${SETTINGS_LABELS[screen.section]}` : 'Settings'; break;
    case 'work': {
      const scoped = screen.route.botSlug && routeBot(screen.route.botSlug, bots);
      const scope = scoped ? `${scoped.name} · ` : screen.route.botSlug && loaded ? 'Bot unavailable · ' : '';
      title = `${scope}${workTabLabel(screen.route.tab)}`;
      break;
    }
    case 'create': title = 'Create a Bot'; break;
    case 'group': title = 'New group chat'; break;
    case 'first-run': title = 'Set up Swarm'; break;
    case 'search': title = 'Search'; break;
    case 'apps': title = 'Connect apps'; break;
    case 'bot-settings': title = `${name} · ${screen.tab[0].toUpperCase()}${screen.tab.slice(1)}`; break;
    case 'details': {
      const tab = screen.tab === 'configuration' ? screen.setup ?? 'responsibilities' : screen.reports ? 'reports' : screen.tab;
      const label = { activity: 'Activity', tasks: 'Tasks', library: 'Artifacts', reports: 'Artifacts', responsibilities: 'Setup', harness: 'Harness', files: 'Configuration files', history: 'History' }[tab];
      title = `${name} · ${screen.flow ? 'Flow' : label}`;
      break;
    }
  }
  return `${title} · Swarm`;
}

/** Shared by the visible label and the action, including safe parent fallbacks. */
export function backTarget(trail: string[], fallback: Screen, matches: (screen: Screen) => boolean = () => true) {
  for (let i = trail.length - 1; i >= 0; i--) {
    const screen = parseScreen(trail[i]);
    if (screen && matches(screen)) return { screen, delta: i - trail.length };
  }
  return { screen: fallback, delta: 0 };
}

export interface NavigationEntry { account: string; hash: string; trail: string[]; settingsParent?: boolean }
interface Browser {
  location: Pick<Location, 'pathname' | 'search' | 'hash'>;
  history: Pick<History, 'state' | 'pushState' | 'replaceState' | 'go'>;
}
/** A trail contains only entries created in this app for this account. It survives
 * reload in history.state, so an in-app Back never guesses from history.length. */
export class ScreenHistory {
  private current?: NavigationEntry;
  private undoing = false;
  constructor(private browser: Browser, private account: () => string,
    private apply: (screen: Screen) => void,
    private guard: (screen: Screen, proceed: () => void) => boolean = (_screen, proceed) => { proceed(); return true; }) {}
  private read(): NavigationEntry | undefined {
    const value = this.browser.history.state?.swarmNavigation;
    return value?.account === this.account() && typeof value.hash === 'string' && Array.isArray(value.trail) && value.trail.every((h: unknown) => typeof h === 'string') ? value : undefined;
  }
  private write(entry: NavigationEntry, mode: 'push' | 'replace') {
    const { history, location } = this.browser;
    history[mode === 'push' ? 'pushState' : 'replaceState']({ ...history.state, swarmNavigation: entry }, '', location.pathname + location.search + entry.hash);
    this.current = entry;
  }
  get trail(): string[] {
    const entry = this.read();
    return entry?.hash === this.browser.location.hash ? entry.trail : [];
  }
  get screen(): Screen | null { return parseScreen(this.browser.location.hash); }
  reset() { this.current = undefined; }
  initialize(fallback: Screen) {
    const screen = this.screen ?? fallback;
    const hash = screenHash(screen);
    const entry = this.read();
    const persisted = entry?.hash === this.browser.location.hash ? entry : undefined;
    this.write({ account: this.account(), hash, trail: persisted?.trail ?? [], ...(persisted?.settingsParent ? { settingsParent: true } : {}) }, 'replace');
    this.apply(screen);
  }
  navigate(screen: Screen, mode: 'push' | 'replace' = 'push') {
    this.guard(screen, () => {
      const hash = screenHash(screen);
      let entry = this.read();
      if (!entry || entry.hash !== this.browser.location.hash) {
        entry = { account: this.account(), hash: parseScreen(this.browser.location.hash) ? this.browser.location.hash : '#bots', trail: [] };
        this.write(entry, 'replace');
      }
      // A phone parent visit is a real navigation, so Back restores the section.
      // Choosing the next section consumes that temporary list entry. The first
      // list and every section remain walkable without accumulating list stops.
      const settingsParent = screen.kind === 'settings' && !screen.section && parseScreen(entry.hash)?.kind === 'settings' && entry.hash !== '#settings';
      const nextMode = entry.settingsParent && screen.kind === 'settings' && screen.section ? 'replace' : mode;
      if (hash !== entry.hash) this.write({ account: this.account(), hash, trail: nextMode === 'push' ? [...entry.trail, entry.hash] : entry.trail, ...(settingsParent ? { settingsParent: true } : {}) }, nextMode);
      else this.current = entry;
      this.apply(screen);
    });
  }
  /** Close a whole surface (Settings, Create, details), retaining its Forward entries. */
  back(fallback: Screen, matches: (screen: Screen) => boolean = () => true) {
    const target = backTarget(this.trail, fallback, matches);
    if (target.delta) this.browser.history.go(target.delta);
    else this.navigate(target.screen, 'replace');
  }
  /** Return to the nearest real parent entry without pushing a duplicate or
   * discarding Forward history. A cold entry replaces itself with its parent. */
  backTo(parent: Screen, resolve: (screen: Screen) => Screen | null = screen => screen) {
    // Settings' explicit parent list is a navigable surface: retain its section
    // entry and the existing section/list behavior.
    if (parent.kind === 'settings') {
      const previous = parseScreen(this.trail.at(-1) ?? '');
      const resolved = previous && resolve(previous);
      if (resolved && screenHash(resolved) === screenHash(parent)) this.browser.history.go(-1);
      else this.navigate(parent);
      return;
    }
    const target = backTarget(this.trail, parent, screen => {
      const resolved = resolve(screen);
      return !!resolved && screenHash(resolved) === screenHash(parent);
    });
    if (target.delta) this.browser.history.go(target.delta);
    else this.navigate(parent, 'replace');
  }
  restore = () => {
    if (this.undoing) { this.undoing = false; return; }
    const { location } = this.browser;
    if (this.current?.hash === location.hash && this.read()?.hash === location.hash) return; // popstate also emits hashchange
    // Authentication fragments are consumed by the sign-in flow. Other unknown
    // hashes must not leave the previous page under a URL that names no screen.
    if (/^#(?:access_token|id_token|error|code)=/.test(location.hash)) return;
    const previous = this.current;
    const screen = this.screen ?? (previous?.account === this.account() ? parseScreen(previous.hash) : null) ?? { kind: 'bots' };
    const hash = screenHash(screen);
    let entry = this.read();
    // An anchor/address-bar hash adds a browser entry while copying the old state.
    if (!entry || entry.hash !== location.hash) {
      entry = { account: this.account(), hash, trail: previous?.account === this.account() ? [...previous.trail, previous.hash] : [] };
      this.write(entry, 'replace');
    } else if (entry.hash !== hash) {
      entry = { ...entry, hash };
      this.write(entry, 'replace');
    }
    const destination = entry;
    const delta = previous ? destination.trail.length - previous.trail.length : 0;
    let deferred = false;
    const accepted = this.guard(screen, () => {
      if (deferred && delta) { this.browser.history.go(delta); return; }
      this.current = destination;
      this.apply(screen);
    });
    if (!accepted && previous) {
      deferred = true;
      this.current = previous;
      if (delta) { this.undoing = true; this.browser.history.go(-delta); }
      else this.write(previous, 'replace');
    }
  };
}

// The data store calls this bridge without importing the UI store (no module cycle).
export const navigationActions: {
  chat?: (id: string, replace?: boolean) => void;
  modal?: (kind: 'create' | 'group' | 'search' | 'apps' | 'first-run' | null) => void;
  details?: (open: boolean) => void;
  list?: () => void;
} = {};

/** A stable id or a readable slug ending in that id resolves within the current user's document. */
export function dashboardSlug(dashboard: { id: string; name: string }): string {
  const name = dashboard.name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${name ? `${name}-` : ''}${dashboard.id}`;
}
export function routeDashboard<T extends { id: string; name: string }>(reference: string, dashboards: readonly T[]): T | undefined {
  return dashboards.find(dashboard => reference === dashboard.id || reference === dashboardSlug(dashboard) || reference.endsWith(`-${dashboard.id}`));
}
