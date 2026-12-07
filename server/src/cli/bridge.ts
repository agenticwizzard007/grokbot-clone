import { validateNativeSearch, type NativeSearch } from './native-search.js';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { authenticateCli, cliRuntime, selectedCli, type CliProvider } from './store.js';
import { hostedCatalog, hostedGenerate, hostedStatus, hostedUsage, hostedNativeWebSearchSupported, refreshHosted, refreshHostedAccount, serverLoginAvailable } from './hosted.js';
import { legacyWorkHeld, withLegacyWork } from '../security/legacy-work.js';
import { clearCliCatalog, invalidateSignedOutCliCatalogs, noteCliRunFinished, noteCliModelFailure } from './catalog.js';
import { hub } from '../lib/hub.js';
import { codexDefaultCatalog } from './codex-default.js';
import { codexModelList, withoutUltra } from './codex-models.js';
import type { NativeToolHandler } from './native-tools.js';
import { hasNativeTools, ToolCallbacks } from './tool-callback.js';
import { withCliDiagnostics } from './diagnostics.js';
import { attribution } from '../usage-context.js';
import { isOn } from '../lib/flags.js';
import { recordCliRun } from './run-diagnostics.js';
import { LEGACY_PROFILE_KEY, PlanAccountBlocked, requirePlanAccount, type PlanAccount } from '../providers/plan-accounts.js';

export interface CliAuthStatus { installed: boolean; authenticated: boolean; subscription: boolean; error?: string }
export type CliProviders = Record<CliProvider, CliAuthStatus>;
interface Pending { finish: (error?: Error, value?: unknown) => void; toolCall: (call: unknown) => void; stream?: CliStreamHandler }
/** Live output of one generation: the reply text so far, or progress from a runner that cannot stream text. */
export type CliStreamEvent = { type: 'delta'; text: string } | { type: 'progress'; status: string } | { type: 'search'; search: NativeSearch };
export type CliStreamHandler = (event: CliStreamEvent) => void;
const PROGRESS_TEXT: Record<string, string> = { reasoning: 'Thinking through the reply', writing: 'Writing the reply', searching: 'Searching the web' };
/** Plain progress (tenant_stream on): every runner status key and its words, in one place. */
const PLAIN_PROGRESS_TEXT: Record<string, string> = {
  reasoning: 'Thinking', writing: 'Writing the reply', command: 'Running a command', editing: 'Editing files',
  reading: 'Reading a file', searching: 'Searching the web', planning: 'Updating the plan',
};
/** A tool name from the runner ("tool:read_app") becomes plain words ("Using read app"); anything else is dropped. */
function toolProgressText(status: string): string | undefined {
  if (status === 'tool') return 'Using a tool';
  const name = /^tool:([A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/.exec(status)?.[1];
  if (!name) return undefined;
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_.-]+/g, ' ').toLowerCase().replace(/\s+/g, ' ').trim();
  return words ? `Using ${words}` : 'Using a tool';
}
/** The fixed product text for a runner progress status, or undefined to show nothing. Plain words need tenant_stream on. */
export function progressText(status: string, plain = false): string | undefined {
  if (!plain) return Object.hasOwn(PROGRESS_TEXT, status) ? PROGRESS_TEXT[status] : undefined;
  return Object.hasOwn(PLAIN_PROGRESS_TEXT, status) ? PLAIN_PROGRESS_TEXT[status] : toolProgressText(status);
}
/** Drops malformed runner values; progress is shown only as fixed product text. */
function validatedStream(onEvent: CliStreamHandler, plain = false): CliStreamHandler {
  return event => {
    if (event.type === 'delta') { if (typeof event.text === 'string' && event.text.length <= 2_000_000) onEvent({ type: 'delta', text: event.text }); }
    else if (event.type === 'search') { const search = validateNativeSearch(event.search); if (search) onEvent({ type: 'search', search }); }
    else if (typeof event.status === 'string' && event.status.length <= 128) {
      const status = progressText(event.status, plain);
      if (status) onEvent({ type: 'progress', status });
    }
  };
}
/**
 * Runner options for a stream handler (the hosted runner). With tenant_stream on for the account, Codex reports
 * plain progress and the isolated tenant runner carries previews across its boundary.
 */
export function streamOptions(onEvent?: CliStreamHandler, userId?: string): { onTextDelta?: (text: string) => void; onProgress?: (status: string) => void; onSearch?: (search: NativeSearch) => void; plainProgress?: true; tenantStream?: true } {
  if (!onEvent) return {};
  const plain = isOn('tenant_stream', userId);
  const stream = validatedStream(onEvent, plain);
  return { onTextDelta: text => stream({ type: 'delta', text }), onProgress: status => stream({ type: 'progress', status }), onSearch: search => stream({ type: 'search', search }), ...(plain ? { plainProgress: true as const, tenantStream: true as const } : {}) };
}
interface Connection { ws: WebSocket; device: string; nativeMcp: boolean; nativeWebSearch: boolean; noGenerationDeadline: boolean; codexExecOnly: boolean; codexUltra: boolean; codexUsage: boolean; claudeLivePreview: boolean; planAccounts?: boolean; providers: CliProviders; pending: Map<string, Pending> }
const connections = new Map<string, Connection>();
const LEGACY_GENERATION_TIMEOUT_MS = 360_000;
const missing = (): CliProviders => ({
  codex: { installed: false, authenticated: false, subscription: false },
  claude: { installed: false, authenticated: false, subscription: false },
});
export const CLI_OFFLINE = 'Your subscription CLI bridge is offline. Connect it in Settings → Models & access. No API fallback was used.';

/** Capability only. Billing and approval policy are resolved by nativeWebSearchEnabled. */
export function cliSupportsNativeWebSearch(userId: string, provider: CliProvider): boolean {
  if (cliRuntime(userId) === 'server') return hostedNativeWebSearchSupported(userId, provider);
  const connection = connections.get(userId);
  return connection?.ws.readyState === WebSocket.OPEN && connection.nativeWebSearch
    && (provider !== 'codex' || connection.codexExecOnly);
}

export function cliStatus(userId: string) {
  const runtime = cliRuntime(userId);
  if (runtime === 'server') return { selected: selectedCli(userId), runtime, serverLoginAvailable: serverLoginAvailable(), device: 'Swarm server', ...hostedStatus(userId) };
  const c = connections.get(userId);
  return { selected: selectedCli(userId), runtime, serverLoginAvailable: serverLoginAvailable(), connected: !!c, device: c?.device ?? null, providers: c?.providers ?? missing(),
    // A bridge downloaded before Claude live previews still works, but its Claude replies arrive at the end.
    ...(c && !c.claudeLivePreview ? { bridgeUpdate: true } : {}) };
}

export function disconnectCli(userId: string) {
  clearCliCatalog(userId);
  const c = connections.get(userId);
  if (c) {
    connections.delete(userId);
    for (const p of [...c.pending.values()]) p.finish(new Error(CLI_OFFLINE));
    c.ws.close(4401, 'pairing revoked');
  }
}

export function cliRequest(userId: string, method: 'status' | 'generate' | 'catalog' | 'usage', params: unknown, timeoutMs: number, signal?: AbortSignal, onToolCall?: NativeToolHandler, onEvent?: CliStreamHandler): Promise<any> {
  // Never ask an older computer bridge for a Codex catalog: those versions use
  // authenticated app-server account/model/quota APIs. Only probe official CLI auth.
  if (method === 'catalog' && (params as { provider?: unknown })?.provider === 'codex') {
    if (cliRuntime(userId) === 'bridge' && connections.has(userId) && !connections.get(userId)!.codexExecOnly) return Promise.reject(new Error('Update your computer bridge in Models & access before using Codex.'));
    const status = cliRuntime(userId) === 'server'
      ? refreshHosted(userId, signal, 25_000)
      : cliRequest(userId, 'status', {}, timeoutMs, signal);
    // An older computer bridge cannot pass Codex's ultra level, so it is not offered there.
    const ultra = cliRuntime(userId) !== 'bridge' || connections.get(userId)?.codexUltra === true;
    return Promise.all([status, codexModelList((params as { refreshModels?: boolean }).refreshModels === true)]).then(([providers, bundled]) => codexDefaultCatalog(providers.codex, ultra ? bundled : withoutUltra(bundled)));
  }
  if (method === 'generate') {
    // S22 (multi_plan_accounts on): the run's pinned plan account. A blocked account rejects here, before any CLI starts.
    try { params = withPlanAccount(userId, params); } catch (error) { return Promise.reject(error); }
  }
  const work = () => withLegacyWork(userId, () => admittedRequest(userId, method, params, timeoutMs, signal, onToolCall, method === 'generate' ? onEvent : undefined));
  if (method !== 'generate') return work();
  const result = withCliDiagnostics(params, cliRuntime(userId), work, attribution(), recordCliRun(userId));
  // The plan's usage changed: re-read it in the background (no prompt is sent).
  const provider = (params as { provider?: unknown })?.provider;
  // A Claude turn also reports its plan windows (planUsage, from its rate_limit_event); that reading is kept at once.
  if (provider === 'claude' || provider === 'codex') void result.then(value => finished((value as { planUsage?: unknown } | null)?.planUsage), error => { noteCliModelFailure(userId, provider, error); finished(); }).catch(() => {});
  // S22: a run on another plan account reports that account's windows; they never replace today's profile's reading.
  const ownAccount = typeof (params as { account?: unknown })?.account === 'string';
  function finished(planUsage?: unknown) { noteCliRunFinished(userId, provider as CliProvider, () => hub.emit(userId, { type: 'usage' }), ownAccount ? undefined : planUsage); }
  return result;
}

/**
 * S22: adds the plan account's profile key to a generation. The legacy account (today's profile) adds nothing, so its
 * requests are byte for byte those of main. A bridge without plan accounts never receives a key it would ignore.
 */
function withPlanAccount(userId: string, params: unknown): unknown {
  const provider = (params as { provider?: unknown })?.provider;
  if (provider !== 'claude' && provider !== 'codex') return params;
  const account = requirePlanAccount(userId, provider);
  if (!account || account.profileKey === LEGACY_PROFILE_KEY) return params;
  const runtime = cliRuntime(userId);
  if (account.location !== runtime) throw new PlanAccountBlocked(`The plan account "${account.label}" signs in on ${account.location === 'server' ? 'the Swarm server' : 'your computer'}. Choose another account to continue. No other account was used.`, 'missing');
  if (runtime === 'bridge' && connections.get(userId) && !connections.get(userId)!.planAccounts) throw new PlanAccountBlocked('Update your computer bridge in Models & access to use more than one plan account. No other account was used.', 'missing');
  return { ...(params as Record<string, unknown>), account: account.profileKey };
}

/**
 * S22: checks one plan account's own sign-in (its own profile on the server, or its own folder on the computer).
 * True when that account is signed in with a subscription. Never reads another account's profile.
 */
export async function checkPlanAccount(userId: string, account: Pick<PlanAccount, 'provider' | 'profileKey' | 'location'>, signal?: AbortSignal): Promise<boolean> {
  let providers: CliProviders;
  if (account.profileKey === LEGACY_PROFILE_KEY) providers = (await refreshCli(userId, signal, 14_000)).providers;
  else if (account.location === 'server') {
    if (cliRuntime(userId) !== 'server') return false;
    providers = await refreshHostedAccount(userId, account.profileKey, signal, 25_000);
  } else {
    const c = connections.get(userId);
    if (cliRuntime(userId) !== 'bridge' || !c) return false;
    if (!c.planAccounts) throw new PlanAccountBlocked('Update your computer bridge in Models & access to use more than one plan account. No other account was used.', 'missing');
    providers = await withLegacyWork(userId, () => admittedRequest(userId, 'status', { account: account.profileKey, provider: account.provider }, 14_000, signal));
  }
  const auth = providers?.[account.provider];
  return !!(auth?.installed && auth.authenticated && auth.subscription);
}

function admittedRequest(userId: string, method: 'status' | 'generate' | 'catalog' | 'usage', params: unknown, timeoutMs: number, signal?: AbortSignal, onToolCall?: NativeToolHandler, onEvent?: CliStreamHandler): Promise<any> {
  if (cliRuntime(userId) === 'server') return method === 'status' ? refreshHosted(userId, signal) : method === 'catalog' ? hostedCatalog(userId, params, signal)
    : method === 'usage' ? hostedUsage(userId, params, signal) : hostedGenerate(userId, params, signal, onToolCall, onEvent);
  const c = connections.get(userId);
  if (!c || c.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(CLI_OFFLINE));
  if (method === 'usage' && !c.codexUsage) return Promise.reject(Object.assign(new Error('Update your computer bridge to show Codex usage.'), { code: 'bridge-outdated' }));
  if (method === 'generate' && (params as { provider?: unknown })?.provider === 'codex' && !c.codexExecOnly) return Promise.reject(new Error('Update your computer bridge in Models & access before using Codex. No API fallback was used.'));
  // Older bridges reject Codex's ultra level. Say so instead of failing inside the bridge.
  if (method === 'generate' && (params as { effort?: unknown })?.effort === 'ultra' && !c.codexUltra) return Promise.reject(new Error('Update your computer bridge in Models & access to use Ultra effort. No API fallback was used.'));
  if (method === 'generate' && timeoutMs === 0 && !c.noGenerationDeadline) {
    // Previously downloaded bridges reject zero. Preserve their original turn
    // deadline and transport grace; only an explicit capability opts out.
    params = { ...(params as Record<string, unknown>), timeoutMs: LEGACY_GENERATION_TIMEOUT_MS };
    timeoutMs = LEGACY_GENERATION_TIMEOUT_MS + 1000;
  }
  if (method === 'generate' && hasNativeTools(params)) {
    if (!c.nativeMcp) return Promise.reject(new Error('Your subscription CLI bridge needs an update for native tools. Reconnect it in Settings → Models & access using a freshly downloaded bridge script.'));
    if (!onToolCall) return Promise.reject(new Error('Native CLI tool callback is unavailable.'));
  }
  if (signal?.aborted) return Promise.reject(new Error('CLI request cancelled.'));
  const id = randomUUID();
  const callbacks = new ToolCallbacks(method === 'generate' ? params : undefined, method === 'generate' ? onToolCall : undefined);
  return new Promise((resolve, reject) => {
    const cancel = () => {
      try { if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify({ method: 'cancel', id })); } catch { /* already disconnected */ }
    };
    const abort = () => { cancel(); finish(new Error('CLI request cancelled.')); };
    const timer = method === 'generate' && timeoutMs === 0 ? undefined
      : setTimeout(() => { cancel(); finish(new Error('CLI request timed out. No API fallback was used.')); }, timeoutMs);
    const finish = (error?: Error, value?: unknown) => {
      if (!c.pending.delete(id)) return;
      callbacks.close();
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const toolCall = (call: unknown) => {
      const fail = (error: unknown) => { cancel(); finish(error instanceof Error ? error : new Error('Invalid native CLI tool call.')); };
      const reply = (value: Record<string, unknown>) => {
        if (!c.pending.has(id) || connections.get(userId) !== c || c.ws.readyState !== WebSocket.OPEN) return;
        try { c.ws.send(JSON.stringify({ id, type: 'tool_result', callId: (call as any).id, ...value }), error => { if (error) fail(new Error(CLI_OFFLINE)); }); }
        catch { fail(new Error('Invalid native CLI tool result.')); }
      };
      try { void callbacks.run(call).then(result => reply({ result }), error => reply({ error: error instanceof Error ? error.message.slice(0, 1000) : 'Native CLI tool call failed.' })); }
      catch (error) { fail(error); }
    };
    // Bridges that stream send the reply text so far ({type:'delta'}) or progress ({type:'progress'}).
    const plain = method === 'generate' && !!onEvent && isOn('tenant_stream', userId);
    c.pending.set(id, { finish, toolCall, ...(onEvent ? { stream: validatedStream(onEvent, plain) } : {}) });
    signal?.addEventListener('abort', abort, { once: true });
    // tenant_stream on: ask the bridge for plain Codex progress. Bridges that predate it ignore the field.
    const progress = plain ? { progress: 'plain' } : {};
    try { c.ws.send(JSON.stringify({ id, method, params, ...progress }), (error) => { if (error) finish(new Error(CLI_OFFLINE)); }); }
    catch { finish(new Error(CLI_OFFLINE)); }
  });
}

export async function refreshCli(userId: string, signal?: AbortSignal, statusTimeoutMs?: number) {
  if (cliRuntime(userId) === 'server') { await refreshHosted(userId, signal, statusTimeoutMs); return cliStatus(userId); }
  const c = connections.get(userId);
  if (!c) return cliStatus(userId);
  const result = await cliRequest(userId, 'status', {}, 14_000, signal);
  const providers = missing();
  for (const p of ['codex', 'claude'] as const) {
    const s = result?.[p];
    if (!s || typeof s.installed !== 'boolean' || typeof s.authenticated !== 'boolean' || typeof s.subscription !== 'boolean') throw new Error('CLI bridge returned an invalid authentication status. Update your bridge.');
    providers[p] = { installed: s.installed, authenticated: s.authenticated, subscription: s.subscription, ...(typeof s.error === 'string' ? { error: s.error.slice(0, 500) } : {}) };
  }
  if (!c.codexExecOnly) providers.codex.error = 'Update your computer bridge in Models & access before using Codex.';
  if (!signal?.aborted && connections.get(userId) === c) {
    c.providers = providers;
    invalidateSignedOutCliCatalogs(userId, 'bridge', providers);
  }
  return cliStatus(userId);
}

export function attachCliSocket(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://localhost').pathname !== '/api/cli-bridge') return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      let userId: string | null = null;
      let connection: Connection | undefined;
      let alive = true;
      const handshake = setTimeout(() => ws.close(4400, 'expected hello'), 5_000);
      const heartbeat = setInterval(() => { if (!alive) return ws.terminate(); alive = false; ws.ping(); }, 25_000);
      ws.on('pong', () => { alive = true; });
      ws.on('error', () => { ws.terminate(); });
      ws.on('message', (raw, binary) => {
        if (binary) return ws.close(4400, 'JSON required');
        let msg: any;
        try { msg = JSON.parse(raw.toString()); } catch { return ws.close(4400, 'invalid JSON'); }
        if (!connection) {
          if (msg?.type !== 'hello' || msg.version !== 1 || typeof msg.token !== 'string') return ws.close(4400, 'update bridge');
          userId = authenticateCli(msg.token);
          if (!userId || legacyWorkHeld(userId)) return ws.close(4401, 'invalid or expired pairing token');
          clearTimeout(handshake);
          disconnectCli(userId);
          connection = { ws, device: String(msg.device ?? 'My computer').slice(0, 100), nativeMcp: msg.nativeMcp === true, nativeWebSearch: msg.nativeWebSearch === true, noGenerationDeadline: msg.noGenerationDeadline === true, codexExecOnly: msg.codexExecOnly === true, codexUltra: msg.codexUltra === true, claudeLivePreview: msg.claudeLivePreview === true, codexUsage: msg.codexUsage === true, planAccounts: msg.planAccounts === true, providers: missing(), pending: new Map() };
          connections.set(userId, connection);
          ws.send(JSON.stringify({ type: 'welcome' }));
          void refreshCli(userId).catch(() => {});
          return;
        }
        if (!msg || typeof msg.id !== 'string') return;
        const pending = connection.pending.get(msg.id);
        if (!pending) return;
        if (msg.type === 'tool_call') { pending.toolCall(msg.call); return; }
        if (msg.type === 'delta') { if (typeof msg.text === 'string') pending.stream?.({ type: 'delta', text: msg.text }); return; }
        if (msg.type === 'search') { pending.stream?.({ type: 'search', search: msg.search }); return; }
        if (msg.type === 'progress') { if (typeof msg.status === 'string') pending.stream?.({ type: 'progress', status: msg.status }); return; }
        if (msg.type !== undefined && msg.type !== 'result' && msg.type !== 'error') return;
        pending.finish(typeof msg.error === 'string' ? bridgeError(msg.error, msg.limit, msg.contextOverflow === true) : undefined, msg.result);
      });
      ws.on('close', () => {
        clearTimeout(handshake);
        clearInterval(heartbeat);
        if (userId && connections.get(userId) === connection) { connections.delete(userId); clearCliCatalog(userId, { keepUsage: true }); }
        if (connection) for (const p of [...connection.pending.values()]) p.finish(new Error(CLI_OFFLINE));
      });
    });
  });
  server.on('close', () => { for (const c of connections.values()) c.ws.terminate(); wss.close(); });
}

/**
 * A bridge error. A newer bridge's rate_limit reply carries the limit's structured window and reset, and
 * a CLI that rejected the prompt as too long is marked contextOverflow (overflow_recovery). The message is unchanged.
 */
export function bridgeError(message: string, limit?: unknown, contextOverflow = false): Error {
  const error = new Error(message.slice(0, 1000));
  if (contextOverflow) Object.assign(error, { contextOverflow: true });
  if (!limit || typeof limit !== 'object') return error;
  const l = limit as { window?: unknown; resetsAt?: unknown; resetApprox?: unknown; limitKind?: unknown };
  return Object.assign(error,
    typeof l.window === 'string' && ['5h', 'weekly', 'daily', 'unknown'].includes(l.window) ? { window: l.window } : {},
    typeof l.resetsAt === 'number' && Number.isFinite(l.resetsAt) && l.resetsAt > 0 ? { resetsAt: l.resetsAt, resetApprox: l.resetApprox === true } : {},
    l.limitKind === 'usage' || l.limitKind === 'rate' ? { limitKind: l.limitKind } : {});
}
