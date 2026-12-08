import type { AgentInstructionPreview, AgentSetupView, CoworkerSetupView, Bot, ComputerState, LibraryFile, Memory, Routine, Skill, Task, Toolkit } from '@shared/types';
import { ApiError } from './api';
import { readDeadline } from './readDeadline';
import type { McpServerInput, McpServerView } from '@shared/types';
import { parsePhoneStart, PHONE_START_UNAVAILABLE, type PhoneStart } from '../../../server/src/messaging/phone-start';
export type { PhoneStart } from '../../../server/src/messaging/phone-start';

async function phoneStart(path: string, phone: string, inviteCode?: string, options?: { google?: boolean; merge?: boolean }): Promise<PhoneStart> {
  const response = parsePhoneStart(await req<unknown>('POST', path, { phone, ...(inviteCode ? { inviteCode } : {}), ...options }));
  if (!response) throw new ApiError(503, PHONE_START_UNAVAILABLE);
  return response;
}

async function req<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    signal,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return readResponse<T>(res);
}

async function readResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = res.statusText, code: string | undefined;
    try { const body = await res.json(); msg = body.error ?? msg; if (body.platform === true && typeof body.onboarding === 'string') code = `onboarding:${body.onboarding}`; } catch { /* not json */ }
    throw new ApiError(res.status, msg, code);
  }
  return res.json() as Promise<T>;
}

export interface MessageSource { botId: string; generation: number; seq: number; contentHash?: string; kind?: 'tool' }
export interface SourceMessage extends MessageSource { text: string; role: string; from?: { kind: string; id: string; name: string }; createdAt: number; archived: boolean; sourceKey: string }
export interface KnowledgeSkill extends Skill { revision: number; deleted: boolean }
export interface KnowledgeMemory extends Memory { scope?: 'private' | 'project' | 'account'; projectId?: string | null; target?: 'user' | 'environment'; evidenceKind?: 'human' | 'tool' | 'hypothesis'; revision: number; status: string; evidence: MessageSource[]; runId: string | null; supersedes: string | null }
export interface SkillEvaluation {id:string;status:string;reason:string;policyRevision:number;settingsRevision:string;candidateHash:string;sourceHash:string;baseHash:string;evaluator:string;results:{id:string;category:string;expected:string;baselineExpected:string;actual:string;baseline:string;passed:boolean}[]}
export interface SkillPromotion {actor:string;policyRevision:number;evaluationId:string;revision?:number;rollback:{revision:number;hash:string};evaluations?:SkillEvaluation[]}
export interface SkillRevision { resources?: Record<string,string>; locked?: boolean; pinned?: boolean; scope?: string; projectId?: string | null; revision: number; name: string; description: string; body: string; deleted: boolean; action: string; actor: string; evidence: MessageSource[]; runId: string | null; createdAt: number;promotion?:SkillPromotion|null }
export interface SkillProposal { id: string; skillId: string; baseRevision: number; content: Pick<Skill, 'name' | 'description' | 'body'>; reason: string; evidence: MessageSource[]; runId: string | null; status: 'pending' | 'approved' | 'rejected' | 'superseded'; createdAt: number; diff: string;evaluations?:SkillEvaluation[];promotion?:SkillPromotion|null }

export interface BotSettingsBundle {
  routineTestRun?: true;
  memories: KnowledgeMemory[];
  skills: KnowledgeSkill[];
  routines: Routine[];
  tasks: Task[];
  memory: { lastConsolidatedAt: number | null; historyChars: number; compactAtChars: number; lastCompaction: { method: string; created_at: number } | null };
}

/** A background job on a Bot's cloud computer (computer_job_* tools), as Activity shows it. */
export interface ComputerJob {
  job_id: string; name: string; command: string;
  /** timed_out: it reached its time limit (exit code 124 from timeout), shown apart from failures. */
  status: 'starting' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'lost';
  /** The limit it was started with, if any. */
  time_limit_minutes?: number;
  exit_code: number | null; started_at: string | null; finished_at: string | null;
  last_heartbeat_at: string | null; heartbeat_age_seconds: number | null; heartbeat_stale?: boolean;
  output_excerpt: string | null; error: string | null;
}
export interface LibraryListing { status: 'ok' | 'asleep' | 'error'; path: string; files: LibraryFile[]; error?: string }

export interface ComputerDetails {
  localComputer?: { granted?: boolean; selected?: 'mac' | 'cloud'; enabled: boolean; paired: boolean; connected: boolean; device: { name: string; platform: string } | null; desktop: boolean; browser: boolean; fallback?: 'cloudvm' | 'local' | 'orgo' };
  computer: ComputerState;
  /** closed: the Bot's browser on the cloud computer closed while idle (logins kept; it reopens when the Bot uses it). */
  screens: { botId: string; screenId: string; lastUsedAt: number; closed?: boolean }[];
  hibernation: { idleMinutes: number; viewers: number; dryRun: boolean };
  /** Local computers only: whether a PC has been paired. */
  pairing: { paired: boolean; lastSeenAt: number | null } | null;
  /** Local computers: whether "Use this computer" is offered (you're on the machine the server runs on) and active. */
  thisComputer: { available: boolean; active: boolean } | null;
}

export interface Pairing { token: string; server: string; command: string }

export interface KeyStatus { set: boolean; source: 'app' | 'env' | null; hint: string | null }
export interface KeysResponse {
  isolated?: boolean;
  canEdit: boolean;
  voice: KeyStatus;
  direct: KeyStatus;
  composio: KeyStatus;
  openrouter: KeyStatus;
  model: { value: string; source: 'app' | 'env' | null };
  openrouterModel: { value: string; source: 'app' | 'env' | null };
  provider: { value: 'direct' | 'openrouter'; chosen: 'direct' | 'openrouter' | null; source: 'app' | 'env' | null };
  models?: string[];
  modelOk?: boolean;
}

export interface ModelInfo {
  billing?: 'api' | 'plan'; id: string; name: string; vision: boolean; reasoning: boolean; context: number; price: { input: number; output: number } | null }
export type SettingKey = 'voice' | 'direct' | 'composio' | 'model' | 'openrouter' | 'openrouter_model' | 'provider';

export type MessagingChannel = 'imessage' | 'sms' | 'whatsapp';
export interface MessagingLink {
  channel: MessagingChannel;
  channelName: string;
  status: 'pairing' | 'connected' | 'disconnected' | 'logged_out' | 'error';
  phone: string | null;
  lastInboundAt: number | null;
  error: string | null;
}
export interface MessagingWhatsAppStart { number: string | null; messageText: string; messageLink: string; qr: string }
export interface MessagingLine { number: string; direct?: boolean; connectCommand: string; smsLink: string; whatsapp?: MessagingWhatsAppStart | null }
export type SignupMode = 'invite' | 'open' | 'closed';
export interface PlatformSignupPolicy { mode: SignupMode; signupsPerDay: number; memberInvites: number; revision: string }

async function platformSignup(): Promise<{ admin: boolean; settings?: PlatformSignupPolicy }> {
  const res = await fetch('/api/platform/signup', { method: 'GET', credentials: 'include' });
  // Standalone servers have no platform admin route and may serve the SPA fallback.
  const contentType = res.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (res.status === 404 || (res.ok && contentType === 'text/html')) {
    await res.text();
    return { admin: false };
  }
  return readResponse(res);
}

export interface PlatformWaitlistEntry extends WaitlistEntry { revision: string }
export interface InkboxWhatsAppStatus { enabled: boolean; number: string | null; status: string }
export interface InkboxWhatsAppOnboarding { agentIdentityId: string; number: string | null; messageText: string; messageLink: string | null; messageQrPngDataUrl: string | null; ready: boolean }
export interface InkboxWhatsAppInfo { status: InkboxWhatsAppStatus | null; onboarding: InkboxWhatsAppOnboarding | null }
export interface MessagingOwner {
  inkbox: { adminKeySet: boolean; configured: boolean; handle: string; identityId: string | null; sms: boolean; whatsapp: InkboxWhatsAppStatus | null; webhookUrl: string; inbox: { status: string; n: number }[] };
  signup: { mode: SignupMode; signupsPerDay: number; dailyTurns: number; memberInvites: number };
}
export type VoiceReplies = 'voice-in' | 'always' | 'off';
export interface InkboxProfile { displayName: string | null; description: string | null; hasAvatar: boolean }
export interface MessagingStatus {
  account: { phone: string | null; email: string | null; signupSource: 'web' | 'text' };
  links: MessagingLink[];
  prefs: { forward: 'all' | 'engaged'; activeBot: { id: string; name: string } | null; voiceReplies: VoiceReplies; ttsVoice: string | null };
  /** Who transcribes voice notes and speaks voice replies on this server (null = not available). */
  speech: { transcription: 'xai' | 'openrouter' | 'direct' | null; speech: 'xai' | 'openrouter' | 'direct' | null; voices: string[] };
  /** null = texting isn't set up on this server. */
  line: MessagingLine | null;
  mergeAvailable?: boolean;
  reconnectAfterMerge?: string[];
  mergeNotices?: string[];
  invites: { allowance: number };
  /** Present only for the server owner. */
  owner?: MessagingOwner;
}
export interface MessagingCode { code: string; direct?: boolean; expiresAt: number; number: string; connectCommand: string; smsLink: string; qr: string; whatsapp?: MessagingWhatsAppStart | null }
export interface InkboxSetupResult { step: 'identity' | 'key' | 'signing' | 'webhook' | 'done'; handle: string; identityId: string | null; error?: string }
export interface MessagingInvite { code: string; createdBy: string | null; createdByName: string | null; maxUses: number; uses: number; expiresAt: number | null; note: string | null; revoked: boolean; createdAt: number; url: string; qr?: string }
export interface WaitlistEntry { phone: string; channel: MessagingChannel | string; name: string | null; firstMessage: string | null; status: 'pending' | 'approved' | 'declined' | 'deleted'; createdAt: number; decidedAt: number | null }
export interface JoinInfo { valid: boolean; inviter: string | null; line: (MessagingLine & { qr: string }) | null; reason: string | null }

/** Inkbox line setup answers 400 with a full body (setup.error) when a step fails, so read the body either way. */
async function inkboxSetup(p: { handle?: string; withPhone?: boolean; rotateSigningKey?: boolean }): Promise<{ setup: InkboxSetupResult } & MessagingStatus> {
  const res = await fetch('/api/messaging/inkbox/setup', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
  let body: ({ setup?: InkboxSetupResult; error?: string } & Partial<MessagingStatus>) | null = null;
  try { body = await res.json(); } catch { /* not json */ }
  if (body?.setup) return body as { setup: InkboxSetupResult } & MessagingStatus;
  throw new ApiError(res.status, body?.error ?? res.statusText);
}

export type BotPatch = Partial<Pick<Bot, 'name' | 'label' | 'description' | 'instructions' | 'avatarShape' | 'avatarColor' | 'effort' | 'mode' | 'model' | 'fast'>> & { expectedInstructions?: string };

export type UsageRange = 'today' | '7d' | '30d' | 'month';
export interface UsageCoverage { partialUsageRequests?: number; unavailableUsageRequests?: number; knownTokenRequests?: number; knownInputRequests?: number; knownOutputRequests?: number }
export interface UsageRow extends UsageCoverage { key: string; label: string; costUsd: number; tokens: number; requests: number; unpriced: number; minutes: number; recordings: number; characters: number; computerUsd?: number; computerHours?: number }
export interface UsageReport {
  timezone: string;
  billing: { sources: import('@shared/usage-summary').BillingSource[]; note: string };
  range: { key: UsageRange; from: number; to: number };
  scope: 'me' | 'all';
  canSeeAll: boolean;
  canSeeProvider?: boolean;
  provider: string;
  totals: { costUsd: number; estimatedUsd: number; unpricedRequests: number; unpricedVoice: number; inputTokens: number; cachedTokens: number; outputTokens: number; reasoningTokens: number; requests: number; toolCalls: number; voiceMinutes: number } & UsageCoverage;
  accounting?: { unavailableUsage: 'counted'; tokenTotals: 'observed' };
  days: ({ day: string; costUsd: number; computerUsd: number; tokens: number; requests: number } & UsageCoverage)[];
  computer: {
    costUsd: number; runningHours: number; asleepHours: number; archivedHours: number;
    now: { provider: string; state: 'running' | 'asleep' | 'archived'; cpus: number | null; memoryMb: number | null; diskGb: number | null; perHourUsd: number } | null;
  };
  computerProvider: string;
  computerRates: { hoursPerMonth: number; fly: { cpuMonth: number; ramGbMonth: number; rootfsGbMonth: number; rootfsGb: number; volumeGbMonth: number }; orgo: { runningHour: number; stoppedHour: number } };
  byBot: UsageRow[];
  byModel: UsageRow[];
  byKind: UsageRow[];
  byUser?: UsageRow[];
  limits: { dailyMessages: { used: number; limit: number; resetsAt: number } | null };
}
export interface ProviderUsage {
  provider: string;
  openrouter: {
    label: string | null;
    usage: { today: number | null; week: number | null; month: number | null; allTime: number | null };
    byokUsage: { today: number | null; month: number | null };
    limit: number | null;
    limitRemaining: number | null;
    limitReset: string | null;
    budgets: { scope: string; limitUsd: number | null; spendUsd: number | null; remainingUsd: number | null; resetInterval: string | null; resetsAt: string | null }[];
    freeTier: boolean;
  } | null;
  note: string;
}

/** Usage reports follow the account time zone; without one the server uses this browser's zone. */
export function usageQuery(range: UsageRange, scope: 'me' | 'all'): string {
  let zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* The server falls back to UTC. */ }
  return `range=${range}&scope=${scope}${zone && zone !== 'Etc/Unknown' ? `&tz=${encodeURIComponent(zone)}` : ''}`;
}

export const configApi = {
  mcpServers: () => req<{ servers: McpServerView[]; canManage: boolean; stdioAvailable?: boolean }>('GET', '/mcp/servers'),
  mcpFolders: (path = '', after = '') => req<{ folders: { path: string; name: string }[]; next: string | null }>('GET', `/mcp/servers/folders?path=${encodeURIComponent(path)}&after=${encodeURIComponent(after)}`),
  createMcpServer: (input: McpServerInput) => req<{ server: McpServerView }>('POST', '/mcp/servers', input),
  updateMcpServer: (id: string, input: Partial<McpServerInput>) => req<{ server: McpServerView }>('PATCH', `/mcp/servers/${id}`, input),
  testMcpServer: (id: string) => req<{ server: McpServerView }>('POST', `/mcp/servers/${id}/test`),
  authorizeMcpServer: (id: string) => req<{ redirectUrl: string }>('POST', `/mcp/servers/${id}/oauth`),
  deleteMcpServer: (id: string) => req<{ ok: true }>('DELETE', `/mcp/servers/${id}`),
  agentSetup: (botId: string, signal?: AbortSignal) => req<AgentSetupView>('GET', `/bots/${botId}/setup`, undefined, signal),
  coworkerSetups: (coordinatorId: string) => req<{ setups: CoworkerSetupView[] }>('GET', `/bots/${coordinatorId}/coworker-setups`),
  agentInstructions: (botId: string) => req<AgentInstructionPreview>('GET', `/bots/${botId}/instructions`),
  startSetupInterview: (botId: string) => req<AgentSetupView>('POST', `/bots/${botId}/setup/interview`),
  activateSetup: (botId: string, revision: number, coordinatorId?: string) => req<AgentSetupView>('POST', `/bots/${botId}/setup/activate`, { revision, ...(coordinatorId ? { coordinatorId } : {}) }),
  settings: (botId: string) => req<BotSettingsBundle>('GET', `/bots/${botId}/settings`),
  modelDefault: (botId?: string, signal?: AbortSignal, model?: string | null) => req<{ provider: string; id: string; name: string }>('GET', (botId ? `/bots/${botId}/model-default` : '/models/default') + (model === undefined ? '' : `?model=${encodeURIComponent(model ?? '')}`), undefined, signal),
  modelBilling: (botId: string, signal?: AbortSignal) => req<{ enabled: false } | { enabled: true; billing: 'plan_claude' | 'plan_codex' | 'api' | null }>('GET', `/bots/${encodeURIComponent(botId)}/binding`, undefined, signal),
  updateBot: (botId: string, p: BotPatch) => req<{ bot: Bot }>('PATCH', `/bots/${botId}`, p),
  botAnalytics: (botId: string, range: '7d' | '30d' | '90d') => req<BotAnalytics>('GET', `/bots/${botId}/analytics?range=${range}`),
  deleteBot: (botId: string) => req<{ ok: true }>('DELETE', `/bots/${botId}`),
  makePrimary: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/primary`),
  fresh: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/fresh`),

  deleteMemory: (id: string, revision?: number) => req<{ ok: true }>('DELETE', `/memories/${id}${revision === undefined ? '' : `?expectedRevision=${revision}`}`),

  createSkill: (botId: string, s: Pick<Skill, 'name' | 'description' | 'body'>) => req<{ skill: KnowledgeSkill }>('POST', `/bots/${botId}/skills`, s),
  updateSkill: (id: string, s: Partial<Pick<Skill, 'name' | 'description' | 'body'>> & { expectedRevision: number }) => req<{ skill: KnowledgeSkill }>('PATCH', `/skills/${id}`, s),
  deleteSkill: (id: string, revision: number) => req<{ ok: true }>('DELETE', `/skills/${id}?expectedRevision=${revision}`),
  skillProposals: (botId: string) => req<{ proposals: SkillProposal[] }>('GET', `/bots/${botId}/skill-proposals`),
  skillArchive: (botId: string) => req<{ skills: KnowledgeSkill[] }>('GET', `/bots/${botId}/skill-archive`),
  skillHistory: (id: string) => req<{ revisions: SkillRevision[] }>('GET', `/skills/${id}/history`),
  reviewSkill: (id: string, decision: 'approve' | 'reject', expectedBaseRevision: number) => req<{ status: string; skill?: KnowledgeSkill }>('POST', `/skill-proposals/${id}/review`, { decision, expectedBaseRevision }),
  rollbackSkill: (id: string, targetRevision: number, expectedRevision: number) => req<{ skill: KnowledgeSkill }>('POST', `/skills/${id}/rollback`, { targetRevision, expectedRevision }),
  knowledgeMemories: (botId: string, history = false) => req<{ memories: KnowledgeMemory[] }>('GET', `/bots/${botId}/memories${history ? '?history=1' : ''}`),
  correctMemory: (id: string, text: string, expectedRevision: number) => req<{ memory: KnowledgeMemory }>('PATCH', `/memories/${id}`, { text, expectedRevision }),
  memoryHistory: (id: string) => req<{ events: { action: string; actor: string; memory: KnowledgeMemory; createdAt: number }[] }>('GET', `/memories/${id}/history`),
  sourceMessages: (ref: MessageSource) => req<{ messages: SourceMessage[] }>('GET', `/bots/${ref.botId}/messages/${ref.generation}/${ref.seq}?${new URLSearchParams({ ...(ref.contentHash ? { contentHash: ref.contentHash } : {}), ...(ref.kind ? { kind: ref.kind } : {}) })}`),
  searchConversations: (botId: string, query: string, offset = 0) => req<{ messages: SourceMessage[]; nextOffset: number | null }>('GET', `/bots/${botId}/conversation-search?q=${encodeURIComponent(query)}&offset=${offset}`),

  setRoutine: (id: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${id}`, { enabled }),
  runRoutine: (id: string) => req<{ ok: true }>('POST', `/routines/${id}/run`),
  testRunRoutine: (id: string) => req<{ ok: true; runId: string }>('POST', `/routines/${encodeURIComponent(id)}/test-run`),
  deleteRoutine: (id: string) => req<{ ok: true }>('DELETE', `/routines/${id}`),

  tasks: () => readDeadline(signal => req<{ tasks: Task[] }>('GET', '/tasks', undefined, signal)),
  botTasks: (botId: string) => readDeadline(signal => req<{ tasks: Task[] }>('GET', `/bots/${botId}/tasks`, undefined, signal)),

  files: (botId: string, path = '', wake = false) => req<LibraryListing>('GET', `/bots/${botId}/files?path=${encodeURIComponent(path)}${wake ? '&wake=1' : ''}`),
  downloadFile: (botId: string, path: string) => req<{ url: string }>('POST', `/bots/${botId}/files/download`, { path }),

  computerDetails: () => req<ComputerDetails>('GET', '/computer/details'),
  computerJobs: (botId: string) => req<{ jobs: ComputerJob[] }>('GET', `/bots/${botId}/computer-jobs`),
  sleep: () => req<{ computer: ComputerState }>('POST', '/computer/suspend'),
  resetScreen: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/screen/reset`),
  pairPc: () => req<Pairing>('POST', '/computer/pair'),
  usage: (range: UsageRange, scope: 'me' | 'all') => req<UsageReport>('GET', `/usage?${usageQuery(range, scope)}`),
  usageProvider: () => req<ProviderUsage>('GET', '/usage/provider'),
  useThisComputer: () => req<{ ok: true }>('POST', '/computer/this-computer'),
  stopThisComputer: () => req<{ ok: true }>('DELETE', '/computer/this-computer'),
  keys: () => req<KeysResponse>('GET', '/settings/keys'),
  saveKey: (name: SettingKey, value: string) => req<KeysResponse>('PUT', `/settings/keys/${name}`, { value }),
  clearKey: (name: SettingKey) => req<KeysResponse>('DELETE', `/settings/keys/${name}`),
  models: (provider?: 'direct' | 'openrouter') => req<{ provider: 'direct' | 'openrouter' | 'codex-cli' | 'claude-cli'; models: ModelInfo[]; error?: string }>('GET', `/settings/models${provider ? `?provider=${provider}` : ''}`),
  unpairPc: () => req<{ ok: true; revoked: number }>('DELETE', '/computer/pair'),
  /** Stop using the Mac: Bots go back to the account's default (cloud) computer. Same as Disconnect in the Mac app. */
  useCloudComputer: () => req<{ ok: true; revoked: number }>('DELETE', '/computer/local'),

  policies: () => req<{ policies: { tool: string; mode: string }[] }>('GET', '/policies'),
  deletePolicy: (tool: string) => req<{ ok: true }>('DELETE', `/policies/${encodeURIComponent(tool)}`),

  connectedApps: (signal?: AbortSignal) => req<{ connectedApps?: Toolkit[]; connected: string[]; notConfigured?: boolean }>('GET', '/apps?limit=1', undefined, signal),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),

  messaging: () => req<MessagingStatus>('GET', '/messaging'),
  messagingPrefs: (p: { forward?: 'all' | 'engaged'; activeBotId?: string | null; voiceReplies?: VoiceReplies; ttsVoice?: string | null }) => req<MessagingStatus>('PATCH', '/messaging/prefs', p),
  /** An mp3 sample of a voice-reply voice. */
  voiceSample: async (voice: string): Promise<Blob | null> => {
    const res = await fetch('/api/voice/preview', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ voice, codec: 'mp3', text: "Hi, it's your Bot. This is how my voice replies will sound." }) });
    if (!res.ok) throw new Error('Preview unavailable');
    if (res.headers.get('content-type')?.includes('application/json') && (await res.json()).available === false) return null;
    return res.blob();
  },
  messagingCode: () => req<MessagingCode>('POST', '/messaging/code'),
  messagingUnlink: (channel: MessagingChannel) => req<MessagingStatus>('DELETE', `/messaging/links/${channel}`),
  messagingTest: () => req<{ ok: true }>('POST', '/messaging/test'),
  messagingMyInvite: () => req<{ url: string; remaining: number }>('POST', '/messaging/my-invite'),
  inkboxSaveKey: (adminKey: string) => req<MessagingStatus>('PUT', '/messaging/inkbox', { adminKey }),
  inkboxSetup,
  inkboxForget: () => req<MessagingStatus>('DELETE', '/messaging/inkbox'),
  inkboxWhatsApp: () => req<InkboxWhatsAppInfo>('GET', '/messaging/inkbox/whatsapp'),
  messagingSignup: (p: Partial<MessagingOwner['signup']>) => req<MessagingStatus>('PUT', '/messaging/signup', p),
  invites: () => req<{ invites: MessagingInvite[] }>('GET', '/messaging/invites'),
  platformSignup,
  savePlatformSignup: (settings: PlatformSignupPolicy) => req<{ admin: boolean; settings: PlatformSignupPolicy }>('PUT', '/platform/signup', settings),
  platformInvites: (cursor = '') => req<{ invites: MessagingInvite[]; next: string | null }>('GET', `/messaging/invites?cursor=${encodeURIComponent(cursor)}`),
  platformWaitlist: (cursor = '') => req<{ waitlist: PlatformWaitlistEntry[]; next: string | null }>('GET', `/messaging/waitlist?cursor=${encodeURIComponent(cursor)}`),
  decidePlatformWaitlist: (phone: string, revision: string, decision: 'approve' | 'decline') => req<{ ok: true }>('POST', `/messaging/waitlist/${encodeURIComponent(phone)}/${decision}`, { revision }),
  createInvite: (p: { maxUses?: number; expiresInDays?: number | null; note?: string }) => req<{ invite: MessagingInvite & { qr: string } }>('POST', '/messaging/invites', p),
  revokeInvite: (code: string) => req<{ ok: true }>('DELETE', `/messaging/invites/${encodeURIComponent(code)}`),
  waitlist: () => req<{ waitlist: WaitlistEntry[] }>('GET', '/messaging/waitlist'),
  approveWaitlist: (phone: string) => req<{ ok: true }>('POST', `/messaging/waitlist/${encodeURIComponent(phone)}/approve`),
  declineWaitlist: (phone: string) => req<{ ok: true }>('POST', `/messaging/waitlist/${encodeURIComponent(phone)}/decline`),

  // Public (no session): the join page and sign-in by text.
  joinInfo: (code: string) => req<JoinInfo>('GET', `/join/${encodeURIComponent(code)}`),
  claimInvite: (code: string, phone: string) => req<{ ok: true }>('POST', `/join/${encodeURIComponent(code)}/claim`, { phone }),
  textSignIn: (phone: string) => req<{ ok: true }>('POST', '/auth/text/request', { phone }),
  /** Continue with your phone number (signed out): a code reaches the phone; verifying signs in or creates the account. */
  inkboxProfile: () => req<InkboxProfile>('GET', '/messaging/inkbox/profile'),
  inkboxSaveProfile: (p: { displayName: string; description: string }) => req<InkboxProfile>('PUT', '/messaging/inkbox/profile', p),
  inkboxUploadAvatar: async (file: File): Promise<InkboxProfile> => {
    const fd = new FormData();
    fd.append('file', file, file.name);
    const res = await fetch('/api/messaging/inkbox/avatar', { method: 'PUT', credentials: 'include', body: fd });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((j as { error?: string }).error ?? 'Upload failed');
    return j as InkboxProfile;
  },
  inkboxDeleteAvatar: () => req<InkboxProfile>('DELETE', '/messaging/inkbox/avatar'),
  phoneStart: (phone: string, inviteCode?: string, google = false) => phoneStart('/auth/phone/start', phone, inviteCode, google ? { google } : undefined),
  googleSeparateAccount: () => req<{ redirect: string }>('POST', '/auth/google/phone-choice', { action: 'create' }),
  phoneVerify: (id: string, code: string, inviteCode?: string, google = false) => req<{ ok: true; created: boolean; redirect?: string }>('POST', '/auth/phone/verify', { id, code, inviteCode, ...(google ? { google } : {}) }),
  /** Connect your phone (signed in): the same code flow, attaching the number to this account. */
  phoneAttachStart: (phone: string, merge = false) => phoneStart('/messaging/phone/start', phone, undefined, merge ? { merge } : undefined),
  phoneAttachVerify: async (id: string, code: string, merge = false) => {
    const result = await req<MessagingStatus | {ok:true;phone:string}>('POST', '/messaging/phone/verify', { id, code, ...(merge ? { merge } : {}) });
    if ('account' in result) return result;
    let status = await req<MessagingStatus>('GET','/messaging');
    for (let attempt=0; attempt<6 && status.account.phone!==result.phone; attempt++) {
      await new Promise(resolve=>setTimeout(resolve,1000));
      status=await req<MessagingStatus>('GET','/messaging');
    }
    return status;
  },
};

export interface BotAnalytics {
  range: '7d' | '30d' | '90d';
  /** Zone the server bucketed days in (account time zone, else UTC). Older servers omit it. */
  timezone?: string;
  days: { day: string; messages: number; minutesSaved: number }[];
  totals: { messages: number; minutesSaved: number };
  breakdown: { key: string; label: string; minutes: number }[];
  rates: { pageRead: number; webSearch: number; appAction: number; command: number; computerStep: number; organise: number; wordsPerMinute: number };
}
