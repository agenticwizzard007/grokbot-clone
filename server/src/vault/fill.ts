import crypto from 'node:crypto';
import { db } from '../db.js';
import { computers } from '../computers/index.js';
import type { BotScreen } from '../computers/types.js';
import { appendRow } from '../store.js';
import type { ToolCtx, ToolDef, ToolResult } from '../agent/tools.js';
import { audit, FILL_FIELDS, fillItem, fillSecret, grantSession, hasSessionGrant, listItems, touchItem, type FillItem } from './store.js';
import { displayOrigin, normalizeSite, originMatches } from './origin.js';
import { registerVaultSecret, scrubVault, scrubVaultDeep, GLOBAL_MIN_LENGTH } from './redact.js';
import { totpCode, VaultUnavailable, vaultConfigured } from './crypto.js';
import { vaultRateLimit } from './rate-limit.js';

/**
 * Agent use of the vault is by reference only. The model passes vault_<id>_<field>; the server resolves it while
 * executing the tool, types it into the Bot's browser or computer, and returns only "filled" plus the reference.
 */
const FIELDS = 'username|password|totp|name|number|expiry|exp_month|exp_year|cvc';
export const VAULT_REF = new RegExp(`^vault_([a-f0-9]{24})_(${FIELDS})$`);
const VAULT_REF_ANY = new RegExp(`vault_[a-f0-9]{24}_(?:${FIELDS})(?![A-Za-z0-9_])`);

export interface VaultRefUse { ref: string; itemId: string; field: string; target?: string; element?: string }
/** Tools that resolve references, and how the page origin is known for each. */
export const VAULT_FILL_TOOLS = new Set(['browser_type', 'browser_fill_form', 'computer_type', 'vault_fill']);
const APPROVAL_PREFIX = 'vault:';
const EVALUATE_COOLDOWN_MS = 10 * 60_000;
const recentFills = new Map<string, number>();
/** Short values (CVC, expiry, one-time codes) are too short to scrub globally; they are scrubbed from that Bot's results. */
const SHORT_TTL_MS = 30 * 60_000;
const recentShort = new Map<string, { value: string; replacement: string; expiresAt: number }[]>();
function rememberShort(botId: string, value: string, replacement: string) {
  const at = Date.now();
  const list = (recentShort.get(botId) ?? []).filter(entry => entry.expiresAt > at && entry.value !== value);
  list.push({ value, replacement, expiresAt: at + SHORT_TTL_MS });
  recentShort.set(botId, list.slice(-50));
}
function shortFor(botId: string | undefined) {
  if (!botId) return [];
  const at = Date.now();
  return (recentShort.get(botId) ?? []).filter(entry => entry.expiresAt > at);
}

const parseRef = (value: unknown): VaultRefUse | null => {
  if (typeof value !== 'string') return null;
  const match = VAULT_REF.exec(value.trim());
  return match ? { ref: value.trim(), itemId: match[1], field: match[2] } : null;
};
const containsRef = (value: unknown) => typeof value === 'string' && VAULT_REF_ANY.test(value);

/**
 * Vault references in a tool call. `mixed` is set when a reference is embedded in other text, which is refused:
 * a reference must be the whole value of a field.
 */
export function vaultRefsIn(toolName: string, args: any): { uses: VaultRefUse[]; mixed: boolean; browser: boolean } {
  const uses: VaultRefUse[] = [];
  let mixed = false;
  const take = (value: unknown, extra: Partial<VaultRefUse> = {}) => {
    const use = parseRef(value);
    if (use) uses.push({ ...use, ...extra });
    else if (containsRef(value)) mixed = true;
  };
  if (toolName === 'browser_type') take(args?.text, { target: args?.target, element: args?.element });
  else if (toolName === 'computer_type') take(args?.text);
  else if (toolName === 'browser_fill_form') for (const field of Array.isArray(args?.fields) ? args.fields : []) take(field?.value, { target: field?.target, element: field?.element });
  else if (toolName === 'vault_fill') {
    take(args?.reference, { target: typeof args?.target === 'string' && args.target ? args.target : undefined, element: args?.element });
    if (!uses.length && !mixed) mixed = true;
  }
  const browser = toolName === 'browser_type' || toolName === 'browser_fill_form' || (toolName === 'vault_fill' && !!uses[0]?.target);
  return { uses, mixed, browser };
}

/** The top-level origin of the Bot's browser page, or null when it cannot be determined. */
export async function browserOrigin(screen: BotScreen | null): Promise<string | null> {
  if (!screen?.browser) return null;
  try {
    const result = await screen.browser('browser_evaluate', { function: '() => window.location.origin' });
    if (result.isError) return null;
    const text = result.content.filter(part => part.type === 'text').map(part => (part as { text: string }).text).join('\n');
    const match = /"(https?:\/\/[^"\s]+)"/.exec(text);
    return match ? normalizeSite(match[1]) : null;
  } catch { return null; }
}

/** Overridable for tests. */
export const vaultRuntime = {
  screen: (ctx: Pick<ToolCtx, 'userId' | 'botId'>) => computers.screen(ctx.userId, ctx.botId),
  origin: browserOrigin,
};

function requiresApproval(item: FillItem, origin: string | null, userId: string, botId: string): string | null {
  if (item.type === 'card') return 'cards always ask';
  if (item.type !== 'login') return 'not fillable';
  if (!originMatches(item.site, origin)) return 'origin';
  if (item.approval === 'always') return 'always ask';
  if (item.approval === 'session' && !hasSessionGrant(userId, item.id, botId, origin)) return 'once per session';
  return null;
}

const fieldLabel = (field: string) => ({ username: 'username', password: 'password', totp: 'one-time code', name: 'cardholder name', number: 'card number', expiry: 'card expiry', exp_month: 'expiry month', exp_year: 'expiry year', cvc: 'security code' } as Record<string, string>)[field] ?? field;

/**
 * Approval policy for a tool call that carries vault references. Returns null when there are none (normal policy
 * applies), 'allow' when the vault itself needs no approval (normal policy still applies afterwards), or an ask.
 */
export async function vaultPolicy(userId: string, botId: string, toolName: string, args: any): Promise<null | { decision: 'allow' | 'ask'; key: string; title: string }> {
  if (!VAULT_FILL_TOOLS.has(toolName)) return null;
  const { uses, mixed, browser } = vaultRefsIn(toolName, args);
  if (!uses.length || mixed) return null;
  const items = new Map<string, FillItem>();
  for (const use of uses) {
    const item = fillItem(userId, use.itemId);
    if (!item) return null; // The tool refuses unknown references without revealing whether they exist.
    items.set(item.id, item);
  }
  let origin: string | null = null;
  if (browser) { try { origin = await vaultRuntime.origin(await vaultRuntime.screen({ userId, botId })); } catch { origin = null; } }
  for (const item of items.values()) {
    const reason = requiresApproval(item, origin, userId, botId);
    if (!reason) continue;
    const fields = uses.filter(use => use.itemId === item.id).map(use => fieldLabel(use.field));
    const where = browser ? (reason === 'origin' ? `${displayOrigin(origin)}, which is not the saved site ${displayOrigin(item.site)}` : displayOrigin(origin)) : 'its computer screen (the page cannot be verified)';
    return { decision: 'ask', key: `${APPROVAL_PREFIX}${item.id}@${origin ?? 'unknown'}`, title: `fill your ${item.label} ${[...new Set(fields)].join(' and ')} on ${where}` };
  }
  return { decision: 'allow', key: toolName, title: toolName };
}

export const isVaultApprovalKey = (key: string | undefined | null) => typeof key === 'string' && key.startsWith(APPROVAL_PREFIX);

/** The approved origin for this exact tool call, or undefined when the user did not approve it. */
function approvedOrigin(botId: string, callId: string | undefined): string | null | undefined {
  if (!callId) return undefined;
  const row = db.prepare("SELECT tool FROM approvals WHERE bot_id=? AND call_id=? AND status IN ('allowed','always') AND tool LIKE 'vault:%' ORDER BY created_at DESC LIMIT 1").get(botId, callId) as { tool: string } | undefined;
  if (!row) return undefined;
  const origin = row.tool.slice(row.tool.indexOf('@') + 1);
  return origin === 'unknown' ? null : origin;
}

const refused = (message: string): ToolResult => ({ output: message, summary: 'Vault fill refused', isError: true });

/**
 * Execute a fill. Enforces ownership, fillable fields, origin and approval again at execution time (a policy
 * decision is never trusted on its own), types the value, and returns only the references.
 */
export async function performVaultFill(toolName: string, args: any, ctx: ToolCtx): Promise<ToolResult> {
  if (!vaultConfigured()) return refused(new VaultUnavailable().message);
  const { uses, mixed, browser } = vaultRefsIn(toolName, args);
  if (mixed || !uses.length) return refused('A vault reference must be the entire text of the field, for example vault_<id>_password. Use vault_list to find references.');
  const wait = vaultRateLimit('fill', ctx.userId, `bot:${ctx.botId}`);
  if (wait) return refused(`Too many vault fills. Try again in ${wait} seconds.`);
  const items = new Map<string, FillItem>();
  for (const use of uses) {
    const item = fillItem(ctx.userId, use.itemId);
    if (!item || !FILL_FIELDS[item.type].includes(use.field)) return refused(`No vault item matches ${use.ref}. Use vault_list to find references.`);
    items.set(item.id, item);
  }
  // Every outcome after this point is audited with item, Bot and origin; never the value.
  const record = (action: 'fill' | 'fill_failed' | 'fill_blocked', origin: string | null) => {
    for (const item of items.values()) audit(ctx.userId, item.id, item.label, action, origin ?? (browser ? null : 'computer'), ctx.botId);
  };
  let screen: BotScreen;
  try { screen = await vaultRuntime.screen(ctx); }
  catch (error) {
    record('fill_failed', null);
    return refused(`Fill failed for ${[...new Set(uses.map(use => use.ref))].join(', ')}: ${scrubVault(error instanceof Error ? error.message : String(error)).slice(0, 400)}`);
  }
  if (browser && !screen.browser) { record('fill_failed', null); return refused('Browser tools are not available on this computer.'); }
  const origin = browser ? await vaultRuntime.origin(screen) : null;
  const approval = approvedOrigin(ctx.botId, ctx.toolCallId);
  for (const item of items.values()) {
    const reason = requiresApproval(item, origin, ctx.userId, ctx.botId);
    if (!reason) continue;
    if (approval === undefined) {
      audit(ctx.userId, item.id, item.label, 'fill_blocked', origin, ctx.botId);
      return refused(reason === 'origin'
        ? `Not filled: this page (${displayOrigin(origin)}) is not the saved site for ${item.label}. The user must approve filling it here.`
        : `Not filled: the user has not approved using ${item.label}.`);
    }
    if (approval !== origin) {
      audit(ctx.userId, item.id, item.label, 'fill_blocked', origin, ctx.botId);
      return refused(`Not filled: the page changed after the user approved this fill (approved for ${displayOrigin(approval)}, now ${displayOrigin(origin)}).`);
    }
    if (item.type === 'login' && item.approval === 'session' && origin && originMatches(item.site, origin)) grantSession(ctx.userId, item.id, ctx.botId, origin);
  }

  // Resolve every value first so a failure cannot leave a half-filled form with no audit row.
  const values: { use: VaultRefUse; value: string }[] = [];
  for (const use of uses) {
    const secret = fillSecret(ctx.userId, use.itemId, use.field);
    if (!secret) { record('fill_failed', origin); return refused(`${use.ref} has no saved value.`); }
    let value = secret;
    if (use.field === 'totp') {
      try { value = totpCode(secret); } catch { record('fill_failed', origin); return refused(`${use.ref} could not produce a code.`); }
    }
    if (value.length >= GLOBAL_MIN_LENGTH && use.field !== 'totp') registerVaultSecret(value, use.ref);
    else rememberShort(ctx.botId, value, use.ref);
    values.push({ use, value });
  }
  const extra = values.map(({ use, value }) => ({ value, replacement: use.ref }));
  const refs = [...new Set(uses.map(use => use.ref))];
  let failure: string | null = null;
  try {
    if (toolName === 'browser_fill_form') {
      const fields = (args.fields as any[]).map(field => {
        const match = values.find(({ use }) => use.ref === String(field?.value ?? '').trim());
        return match ? { ...field, value: match.value } : field;
      });
      const result = await screen.browser!('browser_fill_form', { fields });
      if (result.isError) failure = result.content.filter(part => part.type === 'text').map(part => (part as { text: string }).text).join('\n');
    } else if (browser) {
      const { use, value } = values[0];
      const forwarded: Record<string, unknown> = { target: use.target, text: value };
      if (typeof use.element === 'string') forwarded.element = use.element;
      if (args.submit === true) forwarded.submit = true;
      if (toolName === 'browser_type' && args.slowly === true) forwarded.slowly = true;
      const result = await screen.browser!('browser_type', forwarded);
      if (result.isError) failure = result.content.filter(part => part.type === 'text').map(part => (part as { text: string }).text).join('\n');
    } else {
      await screen.type(values[0].value);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  if (failure !== null) {
    record('fill_failed', origin);
    // Typing/filling can submit or partially change a form before its acknowledgement is lost.
    return { ...refused(`Fill failed for ${refs.join(', ')}: ${scrubVault(failure, extra).slice(0, 400)}`), outcomeUnknown: true };
  }
  recentFills.set(ctx.botId, Date.now());
  for (const item of items.values()) touchItem(ctx.userId, item.id);
  record('fill', origin);
  return { output: `filled ${refs.join(', ')}`, summary: `Filled ${refs.length === 1 ? 'a saved' : `${refs.length} saved`} ${refs.length === 1 ? 'value' : 'values'} from the vault` };
}

/** Called before running browser_type, browser_fill_form and computer_type: routes vault references to the fill. */
export async function maybeVaultFill(toolName: string, args: any, ctx: ToolCtx): Promise<ToolResult | null> {
  if (toolName === 'browser_evaluate' && Date.now() - (recentFills.get(ctx.botId) ?? 0) < EVALUATE_COOLDOWN_MS) {
    return refused('browser_evaluate is unavailable for 10 minutes after a vault fill so page scripts cannot read filled secrets. Use browser_snapshot instead.');
  }
  if (!VAULT_FILL_TOOLS.has(toolName) || toolName === 'vault_fill') return null;
  const { uses, mixed } = vaultRefsIn(toolName, args);
  if (!uses.length && !mixed) return null;
  return performVaultFill(toolName, args, ctx);
}

/** Scrub a tool result before it reaches history, transcripts, SSE or the model. */
export function scrubToolResult(result: ToolResult, botId?: string): ToolResult {
  const extra = shortFor(botId).map(({ value, replacement }) => ({ value, replacement }));
  const output = scrubVaultDeep(result.output, extra), summary = result.summary === undefined ? undefined : scrubVault(result.summary, extra);
  return output === result.output && summary === result.summary ? result : { ...result, output, summary };
}

// ---------- agent tools ----------

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

function referencesFor(item: { id: string; type: string; hasTotp: boolean; usernameHint: string | null; hasPassword: boolean }) {
  if (item.type === 'login') return [...(item.usernameHint ? [`vault_${item.id}_username`] : []), ...(item.hasPassword ? [`vault_${item.id}_password`] : []), ...(item.hasTotp ? [`vault_${item.id}_totp`] : [])];
  if (item.type === 'card') return FILL_FIELDS.card.map(field => `vault_${item.id}_${field}`);
  return [];
}

export const VAULT_TOOLS: ToolDef[] = [
  {
    name: 'vault_list',
    description: 'List the user\'s saved vault items (logins, cards, secure notes): labels, sites, masked usernames and the references you can fill. Never returns passwords or card numbers. To enter a saved value, pass a reference such as vault_<id>_password as the text of browser_type or browser_fill_form, or use vault_fill. Never ask the user to type a password or card number in chat.',
    parameters: obj({ site: { type: 'string', description: 'Optional site to filter by, e.g. example.com' } }),
    activity: 'working', label: 'Checking saved logins',
    impl: async (args, ctx) => {
      if (!vaultConfigured()) return { output: 'The password vault is not configured on this server.', summary: 'Vault not configured' };
      if (vaultRateLimit('list', ctx.userId, `bot:${ctx.botId}`)) return refused('Too many vault requests. Try again shortly.');
      const site = typeof args?.site === 'string' && args.site.trim() ? normalizeSite(args.site) : null;
      const items = listItems(ctx.userId).filter(item => !site || originMatches(item.site, site) || originMatches(site, item.site));
      return {
        output: JSON.stringify({ items: items.map(item => ({ id: item.id, type: item.type, label: item.label, site: item.site, username: item.usernameHint, fillable: referencesFor(item), approval: item.type === 'card' ? 'always ask' : item.approval === 'session' ? 'ask once per session' : item.approval === 'never' ? 'no approval on the saved site' : 'always ask' })),
          note: items.length ? 'Fill with a reference only. Logins fill only on their saved site unless the user approves.' : 'No matching items. Use vault_request_login to ask the user to save a login securely.' }),
        summary: `${items.length} vault ${items.length === 1 ? 'item' : 'items'}`,
      };
    },
  },
  {
    name: 'vault_fill',
    description: 'Type a saved vault value into the page by reference. reference is vault_<id>_<field> from vault_list (fields: username, password, totp for the current one-time code, or card name, number, expiry, exp_month, exp_year, cvc). target is the element reference from browser_snapshot; without target the value is typed into the focused element on the computer screen. The result is only "filled" and the reference; you never see the value. Logins only fill on their saved site unless the user approves; cards always ask the user.',
    parameters: obj({
      reference: { type: 'string', description: 'vault_<id>_<field>' },
      target: { type: 'string', description: 'Element reference from browser_snapshot' },
      element: { type: 'string', description: 'Human readable element description' },
      submit: { type: 'boolean', description: 'Press Enter after typing' },
    }, ['reference']),
    activity: 'browsing_web', label: 'Filling a saved login',
    impl: async (args, ctx) => performVaultFill('vault_fill', args, ctx),
  },
  {
    name: 'vault_request_login',
    description: 'Show the user a secure form in chat to save a login for a site into their vault. The user types the username and password into the form, which goes straight to the vault; you never see it. Ends your turn; you receive the vault references when they save. Use this whenever you need credentials instead of asking for them in chat.',
    parameters: obj({
      site: { type: 'string', description: 'The site the login is for, e.g. https://example.com' },
      label: { type: 'string', description: 'Short name, e.g. "Example account"' },
      reason: { type: 'string', description: 'One sentence on why you need it' },
    }, ['site']),
    activity: 'waiting_for_you', label: 'Asking you to save a login',
    impl: async (args, ctx) => {
      if (!vaultConfigured()) return { output: 'The password vault is not configured on this server. Ask the user to sign in on the computer screen themselves.', summary: 'Vault not configured' };
      const site = typeof args?.site === 'string' ? normalizeSite(args.site) : null;
      if (!site) return refused('site must be a website such as https://example.com.');
      const label = (typeof args?.label === 'string' && args.label.trim() ? args.label.trim() : displayOrigin(site)).slice(0, 120);
      const reason = typeof args?.reason === 'string' ? args.reason.trim().slice(0, 300) : undefined;
      appendRow(ctx.botId, 'card', { type: 'card', card: 'vault', requestId: crypto.randomBytes(16).toString('hex'), jobId: ctx.jobId, site, label, ...(reason ? { reason } : {}), status: 'pending' });
      return { output: 'A secure form is shown to the user. Stop here and wait; when they save it you will get the vault references. Never ask for the password in chat.', endTurn: true, summary: 'Asked you to save a login' };
    },
  },
];

/** For tests: forget recent fills (the browser_evaluate cooldown). */
export function resetVaultFillState() { recentFills.clear(); recentShort.clear(); }
export { GLOBAL_MIN_LENGTH };
