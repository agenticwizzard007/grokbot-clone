import { db, now } from '../db.js';
import '../knowledge/schema.js';
import { listSkills } from '../knowledge/skills.js';
import { listMemories } from '../knowledge/memory.js';
import { LEARNING_DEFAULTS, learningSettings } from '../knowledge/settings.js';
import { listMcpServers } from '../mcp/store.js';
import { getFlow, hasTable, FlowError } from '../flow/cache.js';
import { assertTenant } from '../deployment.js';
import { assertLegacyWorkOpen } from '../security/legacy-work.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { transactionWithEffects } from '../lib/commit-effects.js';
import { AgentFileError, validateAgentFile } from './archive.js';
import { privacyFilter, publicHost, safeFilters, hasPrivateKeys } from './privacy.js';
import type { AgentFile, ImportSummary } from './schema.js';

// Review intents are inert. They cannot grant access, dispatch work, or install integrations.
db.exec(`CREATE TABLE IF NOT EXISTS agent_file_intents (
 bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 content TEXT NOT NULL, created_at INTEGER NOT NULL
)`);
const parse = <T>(raw: string | null | undefined, fallback: T): T => { try { return raw ? JSON.parse(raw) : fallback; } catch { return fallback; } };
const rows = (sql: string, ...params: string[]) => db.prepare(sql).all(...params) as Record<string, any>[];
const toolkit = (slug: string) => slug.split('_')[0].toLowerCase();
function ownedBot(userId: string, botId: string) {
  assertTenant(userId);
  const row = db.prepare('SELECT id,name,label,description,instructions,avatar_shape,avatar_color,effort,model,mode FROM bots WHERE id=? AND user_id=? AND COALESCE(hidden,0)=0 AND COALESCE(kind,\'agent\')!=\'room\'').get(botId, userId) as Record<string, any> | undefined;
  if (!row) throw new AgentFileError('Agent not found.', 404);
  return row;
}
type Intents = Pick<AgentFile, 'proactive' | 'connectors_needed' | 'mcp_servers_needed' | 'knowledge' | 'handoff_links' | 'event_triggers'> & { persona: string; quiet_hours: AgentFile['settings']['quiet_hours'] };
function readIntents(userId: string, botId: string): Partial<Intents> {
  const row = db.prepare('SELECT content FROM agent_file_intents WHERE user_id=? AND bot_id=?').get(userId, botId) as { content: string } | undefined;
  return parse(row?.content, {});
}
const unique = <T>(items: T[]) => [...new Map(items.map(item => [JSON.stringify(item), item])).values()];

export function exportAgent(userId: string, botId: string): AgentFile {
  return transactionWithEffects(() => {
    const bot = ownedBot(userId, botId), intents = readIntents(userId, botId);
    const brief = parse<Record<string, any>>((db.prepare('SELECT brief FROM bot_setups WHERE bot_id=?').get(botId) as { brief: string } | undefined)?.brief, {});
    if ((db.prepare("SELECT count(*) n FROM memories WHERE bot_id=? AND status='active'").get(botId) as { n: number }).n > 1000) throw new AgentFileError('This agent exceeds the portable memory limit.', 413);
    const skills = listSkills(userId, botId), memories = listMemories(userId, botId);
    const routineRows = rows('SELECT id,name,prompt,schedule,timezone,enabled,trigger_id,trigger_config FROM routines WHERE bot_id=? ORDER BY created_at,id', botId);
    const servers = listMcpServers(userId).filter(s => s.config.botIds === null || s.config.botIds.includes(botId));
    const privateValues = [userId, ...rows('SELECT email FROM users WHERE id=?', userId).map(u => u.email), ...routineRows.map(r => r.trigger_id).filter(Boolean)];
    for (const s of servers) privateValues.push(s.config.bearerToken, ...Object.values(s.config.headers), ...Object.values(s.config.env));
    const routines: AgentFile['routines'] = routineRows.map(r => ({ name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone, enabled: !!r.enabled,
      kind: r.schedule.startsWith('event:') ? 'event' : 'schedule', event_trigger: r.schedule.startsWith('event:') ? { toolkit: toolkit(r.schedule.slice(6)), trigger_slug: r.schedule.slice(6), config: safeFilters(parse(r.trigger_config, {})) } : null,
    }));
    const events = unique([...routines.flatMap(r => r.event_trigger ? [r.event_trigger] : []), ...(intents.event_triggers ?? [])]);
    const connections = hasTable('flow_connection_snapshots') ? parse<{ id: string; name: string }[]>((db.prepare('SELECT snapshot FROM flow_connection_snapshots WHERE user_id=?').get(userId) as { snapshot: string } | undefined)?.snapshot, []) : [];
    // Flow snapshots store toolkit slugs, not provider account identifiers.
    const connectors = new Map((intents.connectors_needed ?? []).map(c => [c.toolkit, c]));
    for (const app of connections) if (/^[a-z][a-z0-9_-]{0,79}$/.test(app.id)) connectors.set(app.id, { toolkit: app.id, display_name: app.name, permissions: connectors.get(app.id)?.permissions ?? [] });
    for (const event of events) if (!connectors.has(event.toolkit)) connectors.set(event.toolkit, { toolkit: event.toolkit, display_name: event.toolkit, permissions: [] });
    const knowledge: AgentFile['knowledge'] = [...(intents.knowledge ?? [])];
    for (const [kind, items] of [['skills', skills], ['memories', memories]] as const) for (const item of items) {
      if (item.scope === 'private') continue;
      const grants = rows('SELECT b.name FROM knowledge_grants g JOIN bots b ON b.id=g.bot_id AND b.user_id=g.user_id WHERE g.user_id=? AND g.source_bot_id=? AND g.kind=? AND g.source_id=? ORDER BY b.name', userId, botId, kind, item.id);
      knowledge.push({ kind, item: 'name' in item ? item.name : item.text, scope: item.scope, grant_to_bot_names: grants.map(g => g.name) });
    }
    const links: AgentFile['handoff_links'] = hasTable('handoff_links') ? rows('SELECT f.name from_name,t.name to_name,l.mode,l.trigger,l.template,l.auto_approve_loops FROM handoff_links l JOIN bots f ON f.id=l.from_bot_id AND f.user_id=l.user_id JOIN bots t ON t.id=l.to_bot_id AND t.user_id=l.user_id WHERE l.user_id=? AND (l.from_bot_id=? OR l.to_bot_id=?) ORDER BY f.name,t.name', userId, botId, botId).map(l => ({ from_bot_name: l.from_name, to_bot_name: l.to_name, mode: l.mode, trigger: l.trigger, template: l.template, auto_approve_loops: !!l.auto_approve_loops })) : [];
    const checkins = hasTable('proactivity') ? rows('SELECT enabled,times,timezone,quiet_hours FROM proactivity WHERE user_id=?', userId)[0] : undefined;
    const watches: AgentFile['proactive']['watches'] = [...(intents.proactive?.watches ?? [])];
    if ((db.pragma('table_info(routines)') as { name: string }[]).some(c => c.name === 'checks')) {
      for (const r of rows('SELECT name,checks FROM routines WHERE bot_id=? AND checks IS NOT NULL ORDER BY created_at,id', botId)) {
        const checks = parse<any[]>(r.checks, []);
        const sources: AgentFile['proactive']['watches'][number]['sources'] = [];
        for (const c of checks) {
          if (c.connectionId) privateValues.push(c.connectionId);
          if (c.source === 'page' || c.source === 'feed') sources.push({ source: c.source, url: c.url });
          if (c.source === 'app_new') {
            sources.push({ source: 'app_new', toolkit: toolkit(c.toolSlug), tool: c.toolSlug, arguments: safeFilters(c.arguments), ...(c.sinceArg ? { sinceArg: c.sinceArg } : {}), ...(c.itemsPath ? { itemsPath: c.itemsPath } : {}), ...(c.idField ? { idField: c.idField } : {}) });
            const slug = toolkit(c.toolSlug); if (!connectors.has(slug)) connectors.set(slug, { toolkit: slug, display_name: slug, permissions: [] });
          }
          if (c.source === 'routine_runs') {
            const target = rows('SELECT b.name bot_name,r.name routine_name FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?', c.routineId, userId)[0];
            if (target) sources.push({ source: 'routine_runs', bot_name: target.bot_name, routine_name: target.routine_name });
          }
        }
        watches.push({ routine_name: r.name, sources });
      }
    }
    const learning = learningSettings(userId, botId).settings;
    let flow: AgentFile['flow'];
    try { flow = JSON.parse(JSON.stringify(getFlow(userId, botId))); }
    catch (error) { if (error instanceof FlowError) throw new AgentFileError('Agent flow is unavailable. Enable agent flow before exporting.', 422); throw error; }
    // Keep getFlow JSON intact. Refuse unsafe snapshots instead of leaking or rewriting them.
    const finalScrub = privacyFilter(privateValues);
    if (hasPrivateKeys(flow) || JSON.stringify(finalScrub.walk(flow)) !== JSON.stringify(flow)) throw new AgentFileError('The flow contains private data. Remove private values from agent names, labels, and flow text before exporting.', 422);
    const agent: AgentFile = {
      format: 'swarm-agent-file', version: 1, exportedAt: new Date().toISOString(),
      agent: { name: bot.name, label: bot.label, description: bot.description, avatar: { shape: bot.avatar_shape, color: bot.avatar_color }, persona: intents.persona ?? '', instructions: bot.instructions,
        communication_style: brief.communication_style ?? '', effort: bot.effort, model_preference: bot.model, mode: bot.mode },
      setup: { purpose: brief.purpose ?? '', responsibilities: brief.responsibilities ?? [], success_criteria: brief.success_criteria ?? [], working_principles: brief.working_principles ?? [], out_of_scope: brief.out_of_scope ?? [],
        context_summary: brief.context_summary ?? '', shared_resources: brief.shared_resources ?? [], handoff_notes: brief.handoff_notes ?? [], action_boundaries: brief.action_boundaries ?? '', open_questions: brief.open_questions ?? [],
        workflows: (brief.workflows ?? []).map((w: any) => ({ name: w.name, trigger: w.trigger, steps: w.steps, output: w.output })) },
      skills: skills.map(s => ({ name: s.name, description: s.description, body: s.body, revision: s.revision })), routines, event_triggers: events,
      proactive: { checkins: intents.proactive?.checkins ?? (checkins ? { enabled: !!checkins.enabled, times: parse(checkins.times, []), timezone: checkins.timezone } : null), watches: unique(watches) },
      connectors_needed: [...connectors.values()], mcp_servers_needed: unique([...(intents.mcp_servers_needed ?? []), ...servers.map(s => ({ name: s.config.name, host: publicHost(s.config.url), transport: s.config.transport }))]),
      memories: memories.map(m => ({ text: m.text, kind: m.source, created_at: m.createdAt })), knowledge: unique(knowledge), handoff_links: unique([...links, ...(intents.handoff_links ?? [])]),
      settings: { approvals: null, notifications: null, quiet_hours: intents.quiet_hours ?? parse(checkins?.quiet_hours, []), learning: Object.fromEntries(Object.keys(LEARNING_DEFAULTS).map(key => [key, learning[key as keyof typeof learning]])) as typeof learning }, flow,
    };
    for (const key of ['skills', 'routines', 'memories', 'event_triggers', 'connectors_needed', 'mcp_servers_needed', 'knowledge', 'handoff_links'] as const) agent[key].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const result = { ...finalScrub.walk({ ...agent, flow: null }) as AgentFile, flow };
    return validateAgentFile(result);
  });
}

export function previewAgent(userId: string, input: AgentFile): ImportSummary {
  assertTenant(userId);
  const agent = validateAgentFile(input);
  let name = agent.agent.name;
  const exists = (value: string) => db.prepare('SELECT 1 FROM bots WHERE user_id=? AND lower(trim(name))=lower(trim(?))').get(userId, value);
  for (let n = 1; exists(name); n++) { const suffix = n === 1 ? ' (imported)' : ` (imported ${n})`; name = agent.agent.name.slice(0, 60 - suffix.length) + suffix; }
  const skipped: ImportSummary['skipped'] = [{ section: 'flow', reason: 'Kept in the source file as a display snapshot. The new agent generates its own flow.' }];
  if (agent.knowledge.length) skipped.push({ section: 'knowledge grants', reason: 'Sharing intents are retained by bot name. Review and grant access explicitly in the destination account.' });
  if (agent.handoff_links.length) skipped.push({ section: 'handoffs', reason: 'Links are retained by bot name for review. No handoffs or automatic approvals are activated.' });
  if (agent.proactive.checkins || agent.settings.quiet_hours.length) skipped.push({ section: 'account settings', reason: 'Check-ins and quiet hours are retained as reference. Destination account settings stay in effect.' });
  if (agent.proactive.watches.length) skipped.push({ section: 'watches', reason: 'Watch definitions are retained for review. Reconnect and recreate checks before enabling their routines.' });
  if (agent.event_triggers.length) skipped.push({ section: 'event triggers', reason: 'Pending connection. Connect the app and recreate its subscription from the saved trigger definition before enabling.' });
  return { name, created: { skills: agent.skills.length, routines: agent.routines.length, memories: agent.memories.length, eventTriggers: agent.event_triggers.length }, connectorsToConnect: agent.connectors_needed, mcpServersToConnect: agent.mcp_servers_needed, pausedRoutines: agent.routines.map(r => r.name), skipped };
}

export function importAgent(userId: string, input: AgentFile): ImportSummary & { botId: string } {
  assertTenant(userId); assertLegacyWorkOpen(userId);
  const agent = validateAgentFile(input);
  const result = db.transaction(() => {
    const summary = previewAgent(userId, agent), botId = newId('bot'), time = now(), a = agent.agent;
    db.prepare('INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,effort,model,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(botId, userId, summary.name, a.label, a.description, a.instructions, a.avatar.shape, a.avatar.color, a.mode, a.effort, a.model_preference, time, time);
    db.prepare("INSERT INTO bot_setups(bot_id,brief,source,onboarding_status,updated_at) VALUES(?,?,?,'active',?)").run(botId, JSON.stringify({ ...agent.setup, communication_style: a.communication_style }), JSON.stringify({ messages: [] }), time);
    for (const skill of agent.skills) {
      const id = newId('skl');
      db.prepare('INSERT INTO skills(id,bot_id,name,description,body,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(id, botId, skill.name, skill.description, skill.body, skill.revision, time, time);
      db.prepare('INSERT INTO knowledge_skill_revisions(skill_id,bot_id,revision,snapshot,action,actor,created_at) VALUES(?,?,?,?,?,?,?)').run(id, botId, skill.revision, JSON.stringify({ name: skill.name, description: skill.description, body: skill.body, deleted: false }), 'import', userId, time);
    }
    for (const routine of agent.routines) db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,trigger_config,activation_target,activation_error) VALUES(?,?,?,?,?,?,0,?,?,?,?)')
      .run(newId('rt'), botId, routine.name, routine.prompt, routine.schedule, routine.timezone, time, routine.event_trigger ? JSON.stringify(routine.event_trigger.config) : null, routine.kind === 'event' ? 0 : null, routine.kind === 'event' ? 'Imported paused. Connect the app and recreate the subscription before enabling.' : null);
    for (const memory of agent.memories) {
      const id = newId('mem');
      db.prepare('INSERT INTO memories(id,bot_id,text,source,created_at) VALUES(?,?,?,?,?)').run(id, botId, memory.text, memory.kind, memory.created_at);
      db.prepare('INSERT INTO knowledge_memory_events(memory_id,bot_id,action,snapshot,actor,created_at) VALUES(?,?,?,?,?,?)').run(id, botId, 'import', JSON.stringify({ text: memory.text, source: memory.kind }), userId, time);
    }
    db.prepare('INSERT INTO knowledge_learning_settings(user_id,bot_id,revision,settings,updated_at) VALUES(?,?,1,?,?)').run(userId, botId, JSON.stringify(agent.settings.learning), time);
    const renamed = (name: string) => name === a.name ? summary.name : name;
    const intents: Intents = { persona: a.persona, proactive: agent.proactive, connectors_needed: agent.connectors_needed, mcp_servers_needed: agent.mcp_servers_needed,
      knowledge: agent.knowledge.map(k => ({ ...k, grant_to_bot_names: k.grant_to_bot_names.map(renamed) })),
      handoff_links: agent.handoff_links.map(l => ({ ...l, from_bot_name: renamed(l.from_bot_name), to_bot_name: renamed(l.to_bot_name) })),
      event_triggers: agent.event_triggers, quiet_hours: agent.settings.quiet_hours };
    db.prepare('INSERT INTO agent_file_intents(bot_id,user_id,content,created_at) VALUES(?,?,?,?)').run(botId, userId, JSON.stringify(intents), time);
    return { ...summary, botId };
  })();
  hub.emit(userId, { type: 'roster' });
  return result;
}
