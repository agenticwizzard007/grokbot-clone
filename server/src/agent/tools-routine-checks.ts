import type { ToolDef } from './tools.js';
import { db } from '../db.js';
import { configureCheckSources, routineCheckConfiguration } from '../routines/check-config.js';

export const ROUTINE_CHECK_TOOLS: ToolDef[] = [{
  name: 'routine_checks', effect: 'write_idempotent', activity: 'working', label: 'Configuring routine checks',
  description: 'Inspect or configure sources checked before a timed routine calls its model. Omit sources to inspect source kinds, required app connections and current check state. Supply up to three sources to replace them, or [] to remove them. Page/feed checks use a public URL; routine_runs watches another owned routine; app_new requires a connected account and a provider-verified read-only tool. The first check establishes a baseline. Existing routines are never changed automatically.',
  parameters: { type: 'object', additionalProperties: false, required: ['routine_id'], properties: {
    routine_id: { type: 'string' }, sources: { type: 'array', maxItems: 3, items: { type: 'object', additionalProperties: false, required: ['source'], properties: {
      source: { type: 'string', enum: ['page', 'feed', 'app_new', 'routine_runs'] }, url: { type: 'string' }, routineId: { type: 'string' },
      connectionId: { type: 'string' }, toolSlug: { type: 'string' }, arguments: { type: 'object' }, sinceArg: { type: 'string' }, itemsPath: { type: 'string' }, idField: { type: 'string' },
    } } },
  } },
  impl: async (a, ctx) => {
    if (!db.prepare('SELECT 1 FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND r.bot_id=? AND b.user_id=?').get(a.routine_id, ctx.botId, ctx.userId)) return { output: 'No such routine.', isError: true };
    try { return { output: JSON.stringify(a.sources === undefined ? routineCheckConfiguration(ctx.userId, a.routine_id) : await configureCheckSources(ctx.userId, a.routine_id, a.sources)) }; }
    catch (e) { return { output: (e as Error).message, isError: true }; }
  },
}];
