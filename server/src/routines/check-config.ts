import { db } from '../db.js';
import { flagMode } from '../lib/flags.js';
import { normalizeSource, parseChecks, setRoutineChecks, MAX_SOURCES, type CheckSource } from './checks.js';

export const checkConfigTestHooks: { attest?: (userId: string, source: Extract<CheckSource, { source: 'app_new' }>) => Promise<boolean> } = {};
function owned(userId: string, routineId: string) {
  const row = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(routineId, userId) as any;
  if (!row) throw new Error('No such routine.');
  return row;
}
export function routineCheckConfiguration(userId: string, routineId: string) {
  const r = owned(userId, routineId);
  const state = db.prepare('SELECT pending_run_id,failures,next_check_at,last_error,last_checked_at FROM routine_check_state WHERE routine_id=? AND user_id=?').get(routineId, userId) as any;
  return { routineId, enabled: flagMode('routine_checks', userId) === 'on', sources: parseChecks(r.checks), maxSources: MAX_SOURCES,
    state: { status: state?.last_error ? 'trouble' : state?.pending_run_id ? 'handling_items' : state?.last_checked_at ? 'checked' : 'not_checked',
      lastCheckedAt: state?.last_checked_at ?? null, nextCheckAt: state?.next_check_at ?? null, error: state?.last_error ?? null },
    connections: parseChecks(r.checks).filter(s => s.source === 'app_new').map(s => ({ source: s.source, connectionId: s.connectionId, toolSlug: s.toolSlug, required: true })) };
}
export async function configureCheckSources(userId: string, routineId: string, raw: unknown) {
  const before = owned(userId, routineId);
  if (flagMode('routine_checks', userId) !== 'on') throw new Error('Routine checks are not enabled.');
  if (!Array.isArray(raw) || raw.length > MAX_SOURCES) throw new Error(`Choose at most ${MAX_SOURCES} check sources.`);
  if (/^(event|limit):/.test(before.schedule)) throw new Error('Check sources need a timed routine.');
  const sources = raw.map(s => normalizeSource(s, userId, routineId));
  for (const source of sources) if (source.source === 'app_new') {
    let attested: boolean;
    if (checkConfigTestHooks.attest) attested = await checkConfigTestHooks.attest(userId, source);
    else {
      const { connectionsDetail, executeComposio } = await import('../composio.js');
      const connection = (await connectionsDetail(userId)).find(c => c.id === source.connectionId && c.status === 'ACTIVE' && !c.isDisabled);
      if (!connection) throw new Error('Connect the selected app account before saving this check.');
      const result = await executeComposio(userId, 'SWARM_APPS_SEARCH', { connectionId: source.connectionId, toolkit: connection.toolkit, query: source.toolSlug }, { readOnly: true });
      const data = result.data as { tools?: { slug: string; readOnly?: boolean }[] } | undefined;
      attested = !!data?.tools?.some(t => t.slug === source.toolSlug && t.readOnly === true);
    }
    if (!attested) throw new Error('Choose a provider-verified read-only tool from your connected account.');
  }
  const current = owned(userId, routineId);
  if (current.revision !== before.revision || current.checks !== before.checks) throw new Error('The routine changed while validating sources. Retry the edit.');
  setRoutineChecks(userId, routineId, sources);
  return routineCheckConfiguration(userId, routineId);
}
