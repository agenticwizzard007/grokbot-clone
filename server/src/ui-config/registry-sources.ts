import { z } from 'zod';
export const SOURCE_IDS = ['tasks.counts', 'tasks.list', 'tasks.series', 'bots.list', 'bots.status', 'needsYou.list', 'usage.summary', 'usage.series', 'usage.windows', 'routines.list', 'routines.upcoming', 'runs.recent', 'runs.counts', 'runs.series', 'handoffs.list', 'loops.list', 'outputs.recent', 'connectors.status', 'email.recent', 'calendar.upcoming', 'crm.deals'] as const;
export type SourceId = typeof SOURCE_IDS[number];
export const botIdSchema = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/);
const botScope = z.object({
  botId: botIdSchema.optional(),
  botIds: z.array(botIdSchema).min(1).max(12).refine(ids => new Set(ids).size === ids.length, 'Choose unique Bot IDs.').optional(),
}).strict()
  .refine(params => params.botId === undefined || params.botIds === undefined, { path: ['botIds'], message: 'Choose either botId or botIds.' });
const limit = z.number().int().min(1).max(25).optional();
const range = z.enum(['today', '7d', '30d', 'month']);
const smallLimit = z.number().int().min(1).max(10).optional();
export const SOURCE_PARAMS = {
  'handoffs.list': botScope.safeExtend({ limit: smallLimit }),
  'loops.list': botScope.safeExtend({ limit: smallLimit }),
  'outputs.recent': botScope.safeExtend({ limit: smallLimit }),
  'connectors.status': z.object({ limit: smallLimit }).strict(),
  'email.recent': z.object({ limit: smallLimit }).strict(),
  'calendar.upcoming': z.object({ limit: smallLimit }).strict(),
  'crm.deals': z.object({ limit: smallLimit }).strict(),
  'tasks.counts': botScope,
  'tasks.list': botScope.safeExtend({ state: z.enum(['working', 'needs_input', 'done']).optional(), limit }),
  'tasks.series': botScope.safeExtend({ range }),
  'bots.list': botScope.safeExtend({ limit }), 'bots.status': botScope.safeExtend({ limit }), 'needsYou.list': botScope.safeExtend({ limit }),
  'usage.summary': z.object({ range }).strict(), 'usage.series': z.object({ range, metric: z.enum(['cost', 'requests', 'tokens']) }).strict(),
  'usage.windows': z.object({}).strict(), 'routines.list': botScope,
  'routines.upcoming': botScope.safeExtend({ days: z.number().int().min(1).max(14).optional() }),
  'runs.recent': botScope.safeExtend({ limit }), 'runs.counts': botScope.safeExtend({ range }),
  'runs.series': botScope.safeExtend({ range, group: z.enum(['day', 'state']) }),
};
const fields: Record<SourceId, string[]> = {
  'handoffs.list': ['id', 'title', 'fromBot', 'toBot', 'state', 'updatedAt'],
  'loops.list': ['id', 'name', 'state', 'round', 'updatedAt'],
  'outputs.recent': ['id', 'title', 'botName', 'kind', 'createdAt'],
  'connectors.status': ['id', 'label', 'connected'],
  'email.recent': ['id', 'subject', 'from', 'receivedAt'],
  'calendar.upcoming': ['id', 'title', 'startsAt', 'endsAt'],
  'crm.deals': ['id', 'title', 'stage', 'value', 'updatedAt'],
  'tasks.counts': ['working', 'needs_input', 'done', 'total'], 'tasks.list': ['id', 'title', 'state', 'botName', 'botId', 'createdAt', 'updatedAt'], 'tasks.series': ['day', 'created', 'done'],
  'bots.list': ['id', 'name', 'avatarShape', 'avatarColor', 'lastActiveAt'], 'bots.status': ['id', 'name', 'status', 'openTasks'], 'needsYou.list': ['id', 'type', 'botName', 'title', 'createdAt'],
  'usage.summary': ['costUsd', 'requests', 'tokens', 'computerHours'], 'usage.series': ['day', 'value'], 'usage.windows': ['label', 'usedPercent', 'resetsAt', 'available', 'plan', 'ownKeys'],
  'routines.list': ['id', 'name', 'schedule', 'enabled', 'lastRunAt', 'botName'], 'routines.upcoming': ['routineId', 'name', 'at', 'botName'],
  'runs.recent': ['id', 'botName', 'kind', 'state', 'startedAt', 'durationMs'], 'runs.counts': ['completed', 'failed', 'running', 'queued'], 'runs.series': ['day', 'state', 'value'],
};
const labels = ['Task counts', 'Tasks', 'Task history', 'Bots', 'Bot status', 'Needs you', 'Usage summary', 'Usage history', 'Usage windows', 'Routines', 'Upcoming routines', 'Recent runs', 'Run counts', 'Run history', 'Handoffs', 'Loops', 'Outputs', 'Connections', 'Recent email', 'Upcoming events', 'Deals'];
export const SOURCES = SOURCE_IDS.map((id, i) => ({ id, label: labels[i], paramsSchema: SOURCE_PARAMS[id], fields: [...fields[id], 'count'], maxRows: ['handoffs.list', 'loops.list', 'outputs.recent', 'connectors.status', 'email.recent', 'calendar.upcoming', 'crm.deals'].includes(id) ? 10 : 25, maxPoints: 31 }));
