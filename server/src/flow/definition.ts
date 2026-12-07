import { db } from '../db.js';
import { assertTenant } from '../deployment.js';
import { listMcpServers } from '../mcp/store.js';
import { appName } from '../tool-activity.js';
import { LEARNING_DEFAULTS } from '../knowledge/settings.js';
import { parse, safeText } from './facts.js';
import { one, rows } from './storage.js';
import { connectedToolkits, definitionToolkits, toolkitOfSlug } from './usage.js';
import { readDefinitionRows } from './read.js';
import { scheduleLabel, timezoneOf } from './build.js';
import { extractSteps } from './extract-steps.js';
import { FlowError } from './cache.js';

/**
 * What a bot is configured to do, without anything it has done. Used by bot export.
 * Contains no ids, no timestamps, no run results, no errors, no connection state and no tool-call history.
 */
export interface FlowDefinition {
  v: 1;
  name: string;
  purpose: string;
  triggers: { kind: 'message' | 'schedule' | 'event' | 'watch'; label: string; detail: string; enabled: boolean }[];
  connections: { kind: 'app' | 'mcp'; name: string }[];
  sources: { label: string; detail: string }[];
  reasoning: {
    model: string; effort: string;
    learning: { enabled: boolean; automaticReview: boolean; memoryReview: boolean; skillReview: boolean; skillApproval: boolean };
    steps: string[]; skills: { name: string; revisions: number }[];
  };
  handoffs: { direction: 'sends to' | 'receives from'; peer: string; mode: string; trigger: string }[];
}

/** Ownership is checked here, so callers may pass request input directly. */
export function getFlowDefinition(userId: string, botId: string): FlowDefinition {
  assertTenant(userId);
  const bot = db.prepare('SELECT * FROM bots WHERE id=? AND user_id=?').get(botId, userId) as Record<string, any> | undefined;
  if (!bot || bot.kind === 'room') throw new FlowError('not_found', 'Agent not found.', 404);
  const { brief, skills, routines, sources } = readDefinitionRows(botId);
  // Connections only validate explicit slugs; their status is runtime and is not exported.
  const connected = connectedToolkits(userId);
  const triggers: FlowDefinition['triggers'] = [{ kind: 'message', label: 'Messages from you', detail: 'Chat', enabled: true }];
  const read: FlowDefinition['sources'] = [];
  for (const r of routines) {
    const event = !!r.trigger_id || String(r.schedule).startsWith('event:');
    triggers.push({ kind: event ? 'event' : 'schedule', label: safeText(r.name, 60), detail: event ? scheduleLabel(r.schedule) : `${scheduleLabel(r.schedule)} · ${timezoneOf(r.timezone)}`, enabled: !!r.enabled });
    const checks = parse<{ source?: string; toolSlug?: string }[]>(r.checks, []);
    if (checks.length) triggers.push({ kind: 'watch', label: safeText(`Watch: ${r.name}`, 60), detail: `${checks.length} source${checks.length === 1 ? '' : 's'} checked before running`, enabled: !!r.enabled });
    for (const c of checks) read.push({ label: c.toolSlug ? appName(toolkitOfSlug(c.toolSlug, { extra: connected }) ?? '') ?? 'App' : c.source === 'page' ? 'Web pages' : c.source === 'feed' ? 'RSS feeds' : 'Routine run history', detail: safeText(r.name, 120) });
  }
  const connections: FlowDefinition['connections'] = [
    ...definitionToolkits(sources, connected).sort().map(id => ({ kind: 'app' as const, name: safeText(appName(id) ?? id, 60) })),
    ...listMcpServers(userId).filter(s => s.config.botIds?.includes(botId)).map(s => ({ kind: 'mcp' as const, name: safeText(s.config.name, 60) })).sort((a, b) => a.name.localeCompare(b.name)),
  ];
  const settings = (owner: string) => parse<Record<string, unknown>>(one('knowledge_learning_settings', 'SELECT settings FROM knowledge_learning_settings WHERE user_id=? AND bot_id=?', userId, owner)?.settings, {});
  const learning = { ...LEARNING_DEFAULTS, ...settings(''), ...settings(botId) } as typeof LEARNING_DEFAULTS;
  const revisions = new Map(rows('knowledge_skill_revisions', 'SELECT skill_id,count(*) n FROM knowledge_skill_revisions WHERE bot_id=? GROUP BY skill_id', botId).map(r => [r.skill_id, r.n]));
  const handoffs = rows('handoff_links', `SELECT l.from_bot_id,l.mode,l.trigger,b.name FROM handoff_links l JOIN bots b ON b.id=CASE WHEN l.from_bot_id=? THEN l.to_bot_id ELSE l.from_bot_id END AND b.user_id=l.user_id
    WHERE l.user_id=? AND (l.from_bot_id=? OR l.to_bot_id=?) AND coalesce(b.hidden,0)=0 AND coalesce(b.kind,'agent')!='room' ORDER BY b.name,l.mode LIMIT 32`, botId, userId, botId, botId)
    .map(l => ({ direction: l.from_bot_id === botId ? 'sends to' as const : 'receives from' as const, peer: safeText(l.name, 60), mode: String(l.mode), trigger: safeText(String(l.trigger ?? ''), 120) }));
  return {
    v: 1, name: safeText(String(bot.name), 60), purpose: typeof brief.purpose === 'string' ? safeText(brief.purpose, 500) : '',
    triggers, connections, sources: read,
    reasoning: {
      model: bot.model ? safeText(String(bot.model), 80) : 'Account default', effort: String(bot.effort ?? 'medium'),
      learning: { enabled: !!learning.enabled, automaticReview: !!learning.automaticReview, memoryReview: !!learning.memoryReview, skillReview: !!learning.skillReview, skillApproval: !!learning.skillApproval },
      steps: extractSteps(String(bot.instructions ?? '')).filter(s => s.kind === 'step').map(s => s.label),
      skills: skills.map(s => ({ name: safeText(s.name, 60), revisions: revisions.get(s.id) || s.revision || 1 })),
    },
    handoffs,
  };
}
