import { validateNativeSearch } from '../cli/native-search.js';
import { WebSocket } from 'ws';
import { assertTenant, isTenant } from '../deployment.js';
import type { RunnerOptions, LoginHandle } from '../cli/hosted.js';
import type { CliProvider } from '../cli/store.js';
import { hasNativeTools, ToolCallbacks } from '../cli/tool-callback.js';
import { codexDefaultCatalog } from '../cli/codex-default.js';
import { codexModelList, withoutUltra } from '../cli/codex-models.js';

// A progress status is a short key ("reasoning", "tool:read_app"), never event text or JSON.
const PROGRESS_KEY = /^[a-z]{1,32}(?::[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;

// Capabilities belong to the tenant/provider worker, not to a plan account's credentials.
const nativeSearchCapabilities = new Map<string, boolean>();
export function isolatedNativeWebSearchSupported(userId: string, provider: CliProvider): boolean {
  return nativeSearchCapabilities.get(`${userId}:${provider}`) === true;
}

function connect(options: RunnerOptions, message: Record<string, unknown>) {
  if (!isTenant || !options.tenantUserId || !process.env.SWARM_RUNNER_SOCKET?.startsWith('/run/swarm/')) throw new Error('Isolated subscription runner unavailable.');
  assertTenant(options.tenantUserId);
  if (options.signal?.aborted) throw new Error('Subscription request cancelled.');
  const statusKey = message.operation === 'status' ? `${options.tenantUserId}:${message.provider}` : undefined;
  if (statusKey) nativeSearchCapabilities.delete(statusKey);
  const callbacks = new ToolCallbacks(message.operation === 'generate' ? message.params : undefined, message.operation === 'generate' ? options.onToolCall : undefined);
  // tenant_stream on (resolved by the hosted stream handler): the worker sends the reply text so far ({type:'delta'})
  // and progress ({type:'progress'}) for a generation. Off, nothing is requested and any such message is ignored, exactly as before.
  const live: Pick<RunnerOptions, 'onTextDelta' | 'onProgress'> = message.operation === 'generate' && options.tenantStream === true ? { onTextDelta: options.onTextDelta, onProgress: options.onProgress } : {};
  const onSearch = message.operation === 'generate' && (message.params as any)?.webSearch === true ? options.onSearch : undefined;
  const searchStream = onSearch ? { searchEvents: true } : {};
  const stream = live.onTextDelta || live.onProgress ? { stream: true, ...(options.plainProgress === true ? { plainProgress: true } : {}) } : {};
  // ws derives socketPath from its Unix URL and overwrites a socketPath option.
  const ws = new WebSocket(`ws+unix://${process.env.SWARM_RUNNER_SOCKET}:/cli`, { maxPayload: 8 * 1024 * 1024 });
  let readyResolve: () => void, readyReject: (e: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  // RPC callers await done; login callers await ready. Both rejections are handled immediately.
  void ready.catch(() => {});
  let settled = false;
  const done = new Promise<any>((resolve, reject) => {
    const requestedTimeout = (message.params as any)?.timeoutMs;
    const unboundedGeneration = message.operation === 'generate' && requestedTimeout === 0;
    const timeout = message.operation === 'generate' && Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? Math.min(requestedTimeout, 16 * 60_000) : 16 * 60_000;
    const timer = unboundedGeneration ? undefined : setTimeout(() => fail(new Error('Subscription runner timed out.')), timeout);
    const startTimer = setTimeout(() => fail(new Error('Subscription runner did not start.')), 12_000);
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return; settled = true; clearTimeout(timer); clearTimeout(startTimer);
      callbacks.close();
      options.signal?.removeEventListener('abort', abort);
      if (statusKey) nativeSearchCapabilities.set(statusKey, !error && (value as { nativeWebSearch?: unknown } | undefined)?.nativeWebSearch === true);
      if (error) { readyReject(error); reject(error); } else resolve(value);
      ws.close();
    };
    const fail = (error: Error) => { finish(error); ws.terminate(); };
    const abort = () => fail(new Error('Subscription request cancelled.'));
    options.signal?.addEventListener('abort', abort, { once: true });
    ws.once('open', () => {
      if (options.signal?.aborted) return abort();
      // S22: the plan account's profile key crosses the boundary; absent means today's profile, exactly as before.
      ws.send(JSON.stringify({ ...message, ...stream, ...searchStream, ...(options.planAccount ? { account: options.planAccount } : {}), tenantId: options.tenantUserId, cols: options.cols, rows: options.rows }));
    });
    const toolReply = (id: string, reply: Record<string, unknown>) => {
      if (settled || ws.readyState !== WebSocket.OPEN) return;
      try { ws.send(JSON.stringify({ type: 'tool_result', id, ...reply }), error => { if (error) fail(new Error('Subscription runner disconnected.')); }); }
      catch { fail(new Error('Invalid native CLI tool result.')); }
    };
    ws.on('message', raw => {
      if (settled) return;
      try {
        const value = JSON.parse(raw.toString());
        if (value.type === 'ready') { clearTimeout(startTimer); readyResolve(); }
        else if (value.type === 'data' && typeof value.data === 'string') options.onData?.(value.data);
        // Previews only: the hosted stream handler validates them again and shows progress as fixed text.
        else if (value.type === 'delta') { if (typeof value.text === 'string') live.onTextDelta?.(value.text); }
        else if (value.type === 'progress') { if (typeof value.status === 'string' && PROGRESS_KEY.test(value.status)) live.onProgress?.(value.status); }
        else if (value.type === 'search') { const search = validateNativeSearch(value.search); if (search) onSearch?.(search); }
        else if (value.type === 'tool_call') {
          // Never give status/catalog/login a capability to execute Swarm tools.
          const pending = callbacks.run(value.call);
          void pending.then(result => toolReply(value.call.id, { result }), error => toolReply(value.call.id, { error: error instanceof Error ? error.message.slice(0, 1000) : 'Native CLI tool call failed.' }));
        }
        else if (value.type === 'result') finish(undefined, value.result);
        else if (value.type === 'error') fail(new Error('The isolated subscription runner failed. No API fallback was used.'));
      } catch { fail(new Error('Invalid runner response.')); }
    });
    ws.on('error', () => fail(new Error('Isolated subscription runner unavailable.')));
    ws.on('close', () => { if (!settled) fail(new Error('Subscription runner disconnected.')); });
  });
  void done.catch(() => {});
  return { ready, done, send: (value: unknown) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value)); }, cancel: () => ws.terminate() };
}
export const isolatedRunner = {
  async checkProviders(options: RunnerOptions) {
    const probeOptions = options.statusTimeoutMs ? { ...options, signal: AbortSignal.any([
      ...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.statusTimeoutMs),
    ]) } : options;
    const [codex, claude] = await Promise.all((['codex', 'claude'] as const).map(provider => connect(probeOptions, { operation: 'status', provider }).done));
    if (codex.codexExecOnly !== true) codex.error = 'Update the isolated CLI runner before using Codex.';
    return { codex, claude };
  },
  async readCatalog(params: unknown, options: RunnerOptions) {
    const provider = (params as { provider?: string })?.provider;
    if (provider !== 'codex' && provider !== 'claude') throw new Error('Select a subscription provider.');
    if (provider === 'codex') {
      const [status, bundled] = await Promise.all([requireCodexExecOnly(options), codexModelList()]);
      // A pinned older worker cannot pass Codex's ultra level, so it is not offered there.
      return codexDefaultCatalog(status, status?.codexUltra === true ? bundled : withoutUltra(bundled));
    }
    return connect(options, { operation: 'catalog', provider }).done;
  },
  /** Codex plan usage through the tenant's own signed-in CLI (no prompt). Older workers reject the operation. */
  async readUsage(params: unknown, options: RunnerOptions) {
    if ((params as { provider?: string })?.provider !== 'codex') throw new Error('Usage reads are available for Codex only.');
    await requireCodexExecOnly(options);
    return connect(options, { operation: 'usage', provider: 'codex' }).done;
  },
  async runGeneration(params: unknown, options: RunnerOptions) {
    const provider = (params as { provider?: string })?.provider;
    if (provider !== 'codex' && provider !== 'claude') throw new Error('Select a subscription provider.');
    if (hasNativeTools(params) && !options.onToolCall) throw new Error('Native CLI tool callback is unavailable.');
    if (provider === 'codex') {
      const status = await requireCodexExecOnly(options);
      // A pinned older worker rejects Codex's ultra level: say so before any CLI starts.
      if ((params as { effort?: unknown })?.effort === 'ultra' && status?.codexUltra !== true) throw new Error('Update the isolated CLI runner before using Ultra effort. No API fallback was used.');
    }
    return connect(options, { operation: 'generate', provider, params }).done;
  },
  async startLogin(provider: CliProvider, options: RunnerOptions): Promise<LoginHandle> {
    if (provider === 'codex') await requireCodexExecOnly(options);
    const rpc = connect(options, { operation: 'login', provider });
    await rpc.ready;
    return { write: data => rpc.send({ type: 'input', data }), resize: (cols, rows) => rpc.send({ type: 'resize', cols, rows }), cancel: rpc.cancel, done: rpc.done };
  },
  async deleteProfiles(options: RunnerOptions) {
    for (const provider of ['codex', 'claude']) await connect(options, { operation: 'delete', provider }).done;
  },
  /** S22: one plan account's credentials ('legacy': today's profile without the accounts folder). */
  async deleteAccountProfile(options: RunnerOptions, provider: CliProvider, profileKey: string) {
    await connect({ ...options, planAccount: undefined }, { operation: 'delete', provider, account: profileKey }).done;
  },
};

/** A pinned older worker can still carry the former Codex auth flags. Probe before any login or generation. */
async function requireCodexExecOnly(options: RunnerOptions) {
  const status = await connect(options, { operation: 'status', provider: 'codex', requireCliOnly: true }).done;
  if (status?.codexExecOnly !== true) throw new Error('Update the isolated CLI runner before using Codex. No API fallback was used.');
  return status;
}
