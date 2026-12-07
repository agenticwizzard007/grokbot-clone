/** Trusted in-process activation service. Only the local operator socket calls this. */
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { deploymentRole, assertTenant } from '../deployment.js';
import { ACTIVATION_FLAG_NAMES, FLAG_METADATA } from '../lib/flag-metadata.js';
import { flagState, flagMode, setOverride, SYSTEM_USER_ID, type FlagMode } from '../lib/flags.js';
import { activePushSender } from '../push/sender.js';
import { uiEnabled, uiAdaptEnabled, uiAgentWidgetsEnabled, uiAgentApplyMode } from '../ui/flags.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const startedAt = new Date().toISOString();
const instance = randomUUID();
const known = new Set(ACTIVATION_FLAG_NAMES);
const schedulerFeatures = new Set(['bot_waits', 'routine_occurrences', 'routine_overlap', 'routine_recovery', 'limit_schedules', 'routine_checks', 'routine_followups', 'job_notify', 'remote_push']);
const productEnv = ['UI_CUSTOMIZATION', 'UI_ADAPT', 'UI_AGENT_WIDGETS', 'HANDOFFS_DISABLED', 'SWARM_NO_SCHEDULER'] as const;
let schedulerStarted = false;
export function setActivationRuntimeReady(scheduler: boolean) { schedulerStarted = scheduler; }

export function initializeActivationLedger() {
  db.exec(`CREATE TABLE IF NOT EXISTS feature_activation_operations (
    id TEXT PRIMARY KEY, plan TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL,
    created_at TEXT NOT NULL, applied_at TEXT, reverted_at TEXT, applied_state TEXT);
    CREATE TABLE IF NOT EXISTS feature_activation_events (
    id INTEGER PRIMARY KEY, operation_id TEXT NOT NULL, action TEXT NOT NULL, at TEXT NOT NULL, reason TEXT NOT NULL);`);
}
function runtime() {
  let release: Record<string, unknown> = {};
  try { release = JSON.parse(fs.readFileSync(new URL('../release-manifest.json', import.meta.url), 'utf8')); } catch { /* missing identity fails verify */ }
  return { instance, startedAt, role: deploymentRole, revision: typeof release.revision === 'string' ? release.revision : null,
    frontendSha256: typeof release.frontendSha256 === 'string' ? release.frontendSha256 : null,
    serverSha256: typeof release.serverSha256 === 'string' ? release.serverSha256 : null,
    image: process.env.SWARM_APP_IMAGE ?? process.env.FLY_IMAGE_REF ?? null,
    generation: process.env.SWARM_RUNTIME_GENERATION ?? 'standalone' };
}
function accounts(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length || input.length > 100 || input.some(x => typeof x !== 'string' || !x || x.length > 160)) throw new Error('Select 1 to 100 explicit accounts');
  const ids = [...new Set(input as string[])].sort();
  if (ids.length !== input.length) throw new Error('Duplicate accounts');
  for (const id of ids) { assertTenant(id); if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(id)) throw new Error('Unknown account'); }
  return ids;
}
function tableExists(table: string) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table); }
function count(table: string, userId: string, where = '1'): number | null {
  if (!tableExists(table)) return null;
  return (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id=? AND (${where})`).get(userId) as {n: number}).n;
}
/** Admission is permanent history. Only a matching settled run/job proves its work is finished. */
function pendingOccurrences(userId: string): number | null {
  if (!['routine_occurrences', 'routine_executions', 'routine_execution_jobs', 'agent_jobs'].every(tableExists)) return null;
  return count('routine_occurrences', userId, `status='pending' OR (status='admitted' AND NOT EXISTS (
    SELECT 1 FROM routine_executions e
    JOIN routines r ON r.id=e.routine_id AND r.bot_id=e.bot_id
    JOIN bots b ON b.id=e.bot_id AND b.user_id=e.user_id
    JOIN routine_execution_jobs binding ON binding.run_id=e.id AND binding.job_id=e.job_id
    JOIN agent_jobs j ON j.id=binding.job_id AND j.user_id=e.user_id AND j.bot_id=e.bot_id
    WHERE e.id=routine_occurrences.run_id AND e.user_id=routine_occurrences.user_id
      AND e.routine_id=routine_occurrences.routine_id AND e.occurrence_key=routine_occurrences.occurrence_key
      AND e.definition_rev=routine_occurrences.definition_rev
      AND e.status IN ('completed','failed','cancelled') AND e.finished_at IS NOT NULL
      AND j.state IN ('completed','cancelled') AND j.finished_at IS NOT NULL
  ))`);
}
/** Read-only counterpart of reset admission. Never calls runHoldRef, which can migrate profiles. */
function pendingLimitResets(userId: string): number | null {
  if (!tableExists('routine_limit_resets') || !(db.prepare('PRAGMA table_info(routines)').all() as {name:string}[]).some(c => c.name === 'limit_cleared_through')) return null;
  const hasRef = (db.prepare('PRAGMA table_info(bots)').all() as {name:string}[]).some(c => c.name === 'plan_account_ref');
  const rows = db.prepare(`SELECT r.schedule,r.created_at,r.limit_cleared_through,${hasRef ? 'b.plan_account_ref' : 'NULL AS plan_account_ref'} FROM routines r JOIN bots b ON b.id=r.bot_id WHERE b.user_id=? AND r.enabled=1 AND r.schedule LIKE 'limit:%'`).all(userId) as {schedule:string;created_at:number;limit_cleared_through:number|null;plan_account_ref:string|null}[];
  let pending = 0;
  for (const row of rows) {
    const parsed = /^limit:(claude|codex):(once|every)$/.exec(row.schedule.trim());
    if (!parsed) return null;
    let accountRef = 'default';
    if (flagMode('multi_plan_accounts', userId) === 'on') {
      if (!tableExists('cli_accounts') || !hasRef) return null;
      type Account = {id:string;provider:string;profile_key:string;status:string};
      const selected = row.plan_account_ref ? db.prepare('SELECT id,provider,profile_key,status FROM cli_accounts WHERE user_id=? AND id=?').get(userId,row.plan_account_ref) as Account|undefined : undefined;
      const account = selected?.provider === parsed[1] ? selected : db.prepare("SELECT id,provider,profile_key,status FROM cli_accounts WHERE user_id=? AND provider=? AND is_default=1 AND status!='removed'").get(userId,parsed[1]) as Account|undefined;
      if (account) {
        if (account.status !== 'connected' && account.profile_key !== 'legacy') return null;
        accountRef = account.profile_key === 'legacy' ? 'default' : account.id;
      } else if (row.plan_account_ref || db.prepare('SELECT 1 FROM cli_accounts WHERE user_id=? AND provider=? LIMIT 1').get(userId,parsed[1])) return null;
    }
    const n = (db.prepare('SELECT count(*) AS n FROM routine_limit_resets WHERE user_id=? AND provider=? AND account_ref=? AND cleared_at>? AND cleared_at<=?').get(userId,parsed[1],accountRef,row.limit_cleared_through ?? row.created_at,Date.now()) as {n:number}).n;
    pending += parsed[2] === 'once' ? Math.min(n,1) : n;
  }
  return pending;
}
function pending(userId: string) {
  return {
    waits: count('bot_waits', userId, "status='waiting'"),
    followups: count('routine_followups', userId, "status IN ('waiting','queued')"),
    occurrences: pendingOccurrences(userId),
    checkCursors: count('routine_check_state', userId, 'pending_cursor IS NOT NULL OR pending_run_id IS NOT NULL'),
    jobs: count('agent_jobs', userId, "state IN ('queued','running','uncertain')"),
    approvals: (db.prepare("SELECT count(*) AS n FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE b.user_id=? AND a.status='pending'").get(userId) as {n:number}).n,
    jobWakes: count('computer_job_notify', userId, "wake_state='due' OR (wake_on_exit=1 AND wake_state IS NULL AND EXISTS (SELECT 1 FROM computer_jobs j WHERE j.id=computer_job_notify.job_id AND j.status IN ('starting','running')))"),
    jobNotes: count('job_note_events', userId, "turn_state='pending'"),
    routineExecutions: count('routine_executions', userId, "status IN ('queued','running','waiting','unknown')"),
    undeliveredReports: count('artifact_deliveries', userId, "status IN ('pending','sending','unknown')"),
    limitResetIntents: pendingLimitResets(userId),
    planHolds: count('plan_limit_holds', userId, 'cleared_at IS NULL'),
  };
}
function nonRegistry(userId: string) {
  const handoffs = tableExists('handoff_user_settings') ? db.prepare('SELECT enabled FROM handoff_user_settings WHERE user_id=?').get(userId) as {enabled:number} | undefined : undefined;
  return {
    environment: Object.fromEntries(productEnv.map(name => [name, process.env[name] === undefined ? 'unset' : ['on','off','0','1','10','100','staff'].includes(process.env[name]!) ? process.env[name] : 'invalid'])),
    uiCustomization: uiEnabled(db, userId), uiAdapt: uiAdaptEnabled(db, userId), uiAgentWidgets: uiAgentWidgetsEnabled(db, userId),
    uiAgentApply: uiAgentApplyMode(db, userId),
    handoffs: process.env.HANDOFFS_DISABLED !== '1' && handoffs?.enabled !== 0,
    schedulerStarted: schedulerStarted && process.env.SWARM_NO_SCHEDULER !== '1',
  };
}
function dependencies(feature: string, userId: string) {
  const row = FLAG_METADATA.productFlags.find(row => row.feature === feature);
  const checks = (row?.dependencies ?? []).map(name => ({ name, ready: flagMode(name, userId) === 'on' }));
  if (schedulerFeatures.has(feature)) checks.push({name:'scheduler_started', ready: schedulerStarted && process.env.SWARM_NO_SCHEDULER !== '1'});
  if (feature === 'limit_schedules') checks.push({name:'limit_reset_ledger', ready: tableExists('routine_limit_resets') && (db.prepare('PRAGMA table_info(routines)').all() as {name:string}[]).some(c => c.name === 'limit_cleared_through')});
  if (feature === 'remote_push') {
    checks.push({name:'apns_sender', ready: activePushSender()?.name === 'apns'});
    checks.push({name:'registered_device', ready: (count('push_devices', userId) ?? 0) > 0});
  }
  return checks;
}
export function inspectActivation(input: unknown) {
  const ids = accounts(input);
  return { runtime: runtime(), accounts: ids.map(account => ({ account,
    flags: ACTIVATION_FLAG_NAMES.map(name => ({ ...flagState(name, name === 'boot' ? SYSTEM_USER_ID : account), dependencies: dependencies(name, account) })),
    nonRegistry: nonRegistry(account), pending: pending(account),
  })) };
}
type Snapshot = ReturnType<typeof inspectActivation>;
type Changes = Record<string, FlagMode>;
type Plan = { version: 1; id: string; createdAt: string; reason: string; before: Snapshot; changes: Changes; sourceHash: string; digest: string };
function changes(input: unknown): Changes {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Explicit feature changes required');
  const entries = Object.entries(input);
  if (!entries.length || entries.some(([name, mode]) => !known.has(name) || !['on','off','log'].includes(mode))) throw new Error('Only registered technical feature modes may be changed');
  return Object.fromEntries(entries.sort(([a],[b]) => a.localeCompare(b))) as Changes;
}
function reason(input: unknown): string {
  if (typeof input !== 'string' || !input.trim() || input.length > 500 || /[\r\n]/.test(input)) throw new Error('A short non-secret operator reason is required');
  return input;
}
// Read rows including updated_at: an intervening write must invalidate the plan even if the mode was restored.
function sourceState(ids: string[], snapshot: Snapshot) {
  return { runtime: snapshot.runtime, environmentHash: hash([...ACTIVATION_FLAG_NAMES.map(name => `SWARM_FLAG_${name.toUpperCase()}`), ...productEnv].map(name => [name,process.env[name] ?? null])), settings: snapshot.accounts.map(row => ({account:row.account, flags:row.flags, nonRegistry:row.nonRegistry})),
    overrides: ids.map(id => db.prepare('SELECT flag,mode,updated_at FROM feature_overrides WHERE user_id=? ORDER BY flag').all(id)) };
}
function validateTransition(snapshot: Snapshot, desired: Changes) {
  if (desired.boot && flagMode('boot', SYSTEM_USER_ID) !== desired.boot) throw new Error('Boot is process-scoped: reconcile deployment environment before planning');
  for (const row of snapshot.accounts) {
    for (const meta of FLAG_METADATA.productFlags) {
      const effective = desired[meta.feature] ?? row.flags.find(f => f.name === meta.feature)!.effective;
      if (effective === 'on') for (const dep of meta.dependencies) {
        if ((desired[dep] ?? row.flags.find(f => f.name === dep)!.effective) !== 'on') throw new Error(`Dependency ${dep} is required by ${meta.feature}`);
      }
    }
    // Conservative safe rollback: no operator override bypasses unsettled accepted work.
    if (Object.values(desired).some(value => value !== 'on') && Object.values(row.pending).some(n => n === null || n > 0)) {
      throw new Error('Rollback requires settled pending work and complete counts; preserve ledgers and coordinate a drain before replanning');
    }
  }
}
export function planActivation(input: {accounts: unknown; changes: unknown; reason: unknown}) {
  initializeActivationLedger();
  return db.transaction(() => {
    const ids = accounts(input.accounts), desired = changes(input.changes), before = inspectActivation(ids);
    validateTransition(before, desired);
    const body = {version:1 as const, id:randomUUID(), createdAt:new Date().toISOString(), reason:reason(input.reason), before, changes:desired, sourceHash:hash(sourceState(ids, before))};
    const plan: Plan = {...body, digest:hash(body)};
    db.prepare("INSERT INTO feature_activation_operations(id,plan,digest,status,created_at) VALUES (?,?,?,'planned',?)").run(plan.id, JSON.stringify(plan), plan.digest, plan.createdAt);
    db.prepare('INSERT INTO feature_activation_events(operation_id,action,at,reason) VALUES (?,?,?,?)').run(plan.id,'plan',plan.createdAt,plan.reason);
    return plan;
  }).immediate();
}
function storedPlan(input: Plan) {
  if (!input || typeof input.id !== 'string') throw new Error('Invalid plan');
  const row = db.prepare('SELECT * FROM feature_activation_operations WHERE id=?').get(input.id) as {plan:string;digest:string;status:string;applied_state:string|null} | undefined;
  const {digest, ...body} = input;
  if (!row || row.digest !== digest || hash(body) !== digest || JSON.stringify(JSON.parse(row.plan)) !== JSON.stringify(input)) throw new Error('Unknown or modified immutable plan');
  return row;
}
export function applyActivation(plan: Plan) {
  initializeActivationLedger();
  return db.transaction(() => {
    const row = storedPlan(plan), ids = accounts(plan.before.accounts.map(row => row.account));
    if (row.status === 'applied') return {id:plan.id, status:row.status, replay:true, state:inspectActivation(ids)};
    if (row.status !== 'planned') throw new Error('Operation has already been reverted');
    const before = inspectActivation(ids);
    if (hash(sourceState(ids, before)) !== plan.sourceHash) throw new Error('Stale plan: running process identity or source settings changed');
    validateTransition(before, plan.changes);
    for (const id of ids) for (const [flag, mode] of Object.entries(plan.changes)) { if (flag !== 'boot') setOverride(id, flag, mode); }
    const state = inspectActivation(ids), at = new Date().toISOString();
    db.prepare("UPDATE feature_activation_operations SET status='applied',applied_at=?,applied_state=? WHERE id=?").run(at,hash(sourceState(ids,state)),plan.id);
    db.prepare('INSERT INTO feature_activation_events(operation_id,action,at,reason) VALUES (?,?,?,?)').run(plan.id,'apply',at,plan.reason);
    return {id:plan.id, status:'applied', replay:false, state};
  }).immediate();
}
export function revertActivation(input: {id:string; reason:unknown}) {
  initializeActivationLedger();
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM feature_activation_operations WHERE id=?').get(input.id) as {plan:string;status:string;applied_state:string} | undefined;
    if (!row) throw new Error('Unknown operation');
    if (row.status === 'reverted') return {id:input.id,status:'reverted',replay:true};
    if (row.status !== 'applied') throw new Error('Operation was not applied');
    const plan: Plan = JSON.parse(row.plan), ids = accounts(plan.before.accounts.map(row => row.account)), state = inspectActivation(ids);
    if (hash(sourceState(ids,state)) !== row.applied_state) throw new Error('Stale revert: process or settings changed; inspect and create a new plan');
    for (const account of plan.before.accounts) {
      const modes = Object.fromEntries(Object.keys(plan.changes).map(name => [name, account.flags.find(f => f.name === name)!.effective]));
      validateTransition({runtime:state.runtime,accounts:state.accounts.filter(row => row.account === account.account)}, modes);
      for (const name of Object.keys(plan.changes)) if (name !== 'boot') setOverride(account.account, name, account.flags.find(f => f.name === name)!.account);
    }
    const at = new Date().toISOString(), why = reason(input.reason);
    db.prepare("UPDATE feature_activation_operations SET status='reverted',reverted_at=? WHERE id=?").run(at,input.id);
    db.prepare('INSERT INTO feature_activation_events(operation_id,action,at,reason) VALUES (?,?,?,?)').run(input.id,'revert',at,why);
    return {id:input.id,status:'reverted',replay:false,state:inspectActivation(ids)};
  }).immediate();
}

type Receipt = {account:string; feature:string; status:string; evidence:string; verifiedAt:string; runtime:Snapshot['runtime']; source:'live'; dependenciesVerified:boolean};
export function verifyActivation(input: {accounts:unknown; manifest:{productFlags:{feature:string;desired:string}[];stopGateKinds:{feature:string;desired:string}[];boot:{desired:string}; additionalCapabilities?:{feature:string;activationRequired?:boolean}[]}; expected:Snapshot['runtime']; requiredAccounts:string[]; receipts:Receipt[]}) {
  return verifyActivationState(inspectActivation(input.accounts), input);
}
/** Pure verifier for qualification tests; production always supplies a fresh in-process snapshot. */
export function verifyActivationState(state: Snapshot, input: Parameters<typeof verifyActivation>[0]) {
  const failures:string[] = [];
  const declared = [...input.manifest.productFlags, ...input.manifest.stopGateKinds, {feature:'boot',desired:input.manifest.boot.desired}];
  if (declared.length !== known.size || new Set(declared.map(row => row.feature)).size !== known.size || declared.some(row => !known.has(row.feature) || row.desired !== 'on')) failures.push('Manifest must cover every registry flag and stop kind exactly once, all on');
  if (!input.expected || !/^[a-f0-9]{40}$/.test(input.expected.revision ?? '') || !/^[^\s]+@sha256:[a-f0-9]{64}$/.test(input.expected.image ?? '') || !/^[a-f0-9]{64}$/.test(input.expected.frontendSha256 ?? '') || !/^[a-f0-9]{64}$/.test(input.expected.serverSha256 ?? '')) failures.push('Expected immutable release identity is incomplete');
  for (const key of ['revision','image','generation','frontendSha256','serverSha256'] as const) if (!state.runtime[key] || state.runtime[key] !== input.expected?.[key]) failures.push(`Runtime ${key} is missing or differs from qualified release`);
  const capabilities = FLAG_METADATA.additionalCapabilities.filter(row => row.activationRequired !== false).map(row => row.feature);
  const declaredCapabilities = input.manifest.additionalCapabilities?.filter(row => row.activationRequired !== false).map(row => row.feature) ?? [];
  if (declaredCapabilities.length !== capabilities.length || new Set(declaredCapabilities).size !== capabilities.length || capabilities.some(name => !declaredCapabilities.includes(name))) failures.push('Manifest additional capabilities are missing, unknown or incomplete');
  const selected = state.accounts.map(row => row.account);
  if (!Array.isArray(input.requiredAccounts) || !input.requiredAccounts.length || input.requiredAccounts.some(id => !selected.includes(id)) || selected.some(id => !input.requiredAccounts.includes(id))) failures.push('Pending or mismatched required rollout targets');
  for (const row of state.accounts) {
    for (const flag of row.flags) {
      if (flag.effective !== 'on' || flag.environmentInvalid) failures.push(`${row.account}/${flag.name}: effective mode is not on or environment is invalid`);
      for (const dep of flag.dependencies) if (!dep.ready) failures.push(`${row.account}/${flag.name}: dependency ${dep.name} unavailable`);
    }
    if (!row.nonRegistry.schedulerStarted || row.nonRegistry.environment.HANDOFFS_DISABLED === '1' || ['UI_CUSTOMIZATION','UI_ADAPT','UI_AGENT_WIDGETS'].some(key => row.nonRegistry.environment[key] !== 'on')) failures.push(`${row.account}: required deployment capabilities unavailable`);
    for (const feature of [...ACTIVATION_FLAG_NAMES, ...capabilities]) {
      const matches = (input.receipts ?? []).filter(r => r.account === row.account && r.feature === feature);
      const r = matches[0];
      const choice = ({ui_customization:row.nonRegistry.uiCustomization, ui_adaptation:row.nonRegistry.uiAdapt, ui_agent_widgets:row.nonRegistry.uiAgentWidgets, handoffs:row.nonRegistry.handoffs} as Record<string, boolean>)[feature];
      const acceptedStatus = r?.status === 'verified' || (r?.status === 'user_opt_out' && choice === false);
      if (matches.length !== 1 || !acceptedStatus || r.source !== 'live' || !r.dependenciesVerified || !r.evidence?.trim() || !Number.isFinite(Date.parse(r.verifiedAt)) || Date.parse(r.verifiedAt) < Date.parse(state.runtime.startedAt) || Date.parse(r.verifiedAt) > Date.now() || hash(r.runtime) !== hash(state.runtime)) failures.push(`${row.account}/${feature}: current live behavior/dependency receipt incomplete`);
    }
  }
  return {ok:failures.length === 0, failures, state};
}
