import { db, now } from '../db.js';
import '../knowledge/schema.js';
import { listSkills } from '../knowledge/skills.js';
import { listMemories } from '../knowledge/memory.js';
import { LEARNING_DEFAULTS, learningSettings } from '../knowledge/settings.js';
import { listMcpServers } from '../mcp/store.js';
import { assertTenant } from '../deployment.js';
import { assertLegacyWorkOpen } from '../security/legacy-work.js';
import { newId } from '../lib/ids.js';
import { afterCommit, transactionWithEffects } from '../lib/commit-effects.js';
import { appName } from '../tool-activity.js';
import { removeSetupFiles } from '../bot-setup.js';
import { botCreatedEffects, cleanBotName, insertBotRows } from '../bots.js';
import { AgentFileError, validateAgentFile } from './archive.js';
import { privacyFilter, publicHost, safeFilters, type Redaction } from './privacy.js';
import { botMcpServers, botToolkits, botUsageContext, toolkitOf } from './usage.js';
import { buildFlowDefinition } from './definition.js';
import type { AgentFile, ImportSummary } from './schema.js';

// Review intents are inert. They cannot grant access, dispatch work, or install integrations.
db.exec(`CREATE TABLE IF NOT EXISTS agent_file_intents (
 bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 content TEXT NOT NULL, created_at INTEGER NOT NULL
)`);
const parse = <T>(raw: string | null | undefined, fallback: T): T => { try { return raw ? JSON.parse(raw) : fallback; } catch { return fallback; } };
const rows = (sql: string, ...params: string[]) => db.prepare(sql).all(...params) as Record<string, any>[];
const hasTable = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const columns = (table: string) => new Set((db.pragma(`table_info(${table})`) as { name: string }[]).map(c => c.name));
export function ownedBot(userId: string, botId: string) {
  assertTenant(userId);
  const row = db.prepare('SELECT id,name,label,description,instructions,avatar_shape,avatar_color,effort,model,mode FROM bots WHERE id=? AND user_id=? AND COALESCE(hidden,0)=0 AND COALESCE(kind,\'agent\')!=\'room\'').get(botId, userId) as Record<string, any> | undefined;
  if (!row) throw new AgentFileError('Agent not found.', 404);
  return row;
}
type PendingEventRoutine = ImportSummary['eventRoutinesToReconnect'][number] & { routine_id?: string };
type Intents = Pick<AgentFile, 'proactive' | 'connectors_needed' | 'mcp_servers_needed' | 'knowledge' | 'handoff_links' | 'event_triggers'> & {
  persona: string; quiet_hours: AgentFile['settings']['quiet_hours']; pending_event_routines?: PendingEventRoutine[];
};
function readIntents(userId: string, botId: string): Partial<Intents> {
  const row = db.prepare('SELECT content FROM agent_file_intents WHERE user_id=? AND bot_id=?').get(userId, botId) as { content: string } | undefined;
  return parse(row?.content, {});
}
const unique = <T>(items: T[]) => [...new Map(items.map(item => [JSON.stringify(item), item])).values()];

/** Account identity and credentials that must never appear in an export, even when pasted into prose. */
function privateValues(userId: string, routineRows: Record<string, any>[]): string[] {
  const values: string[] = [userId, ...rows('SELECT email FROM users WHERE id=?', userId).map(u => u.email)];
  values.push(...routineRows.map(r => r.trigger_id));
  for (const s of listMcpServers(userId)) values.push(s.config.bearerToken ?? '', ...Object.values(s.config.headers ?? {}), ...Object.values(s.config.env ?? {}));
  if (hasTable('messaging_links')) {
    const cols = columns('messaging_links');
    for (const key of ['phone', 'line_number', 'chat_ref'].filter(c => cols.has(c))) values.push(...rows(`SELECT ${key} v FROM messaging_links WHERE user_id=?`, userId).map(r => r.v));
  }
  return values.filter((v): v is string => typeof v === 'string' && !!v);
}

const LIMITS: [RegExp, number][] = [[/^agent\.name$/, 60], [/^agent\.label$/, 40], [/^agent\.description$/, 300], [/^skills\[\d+\]\.name$/, 80], [/^skills\[\d+\]\.description$/, 300], [/^memories\[\d+\]\.text$/, 1000], [/^routines\[\d+\]\.name$/, 200]];
/** Redaction can lengthen a very short value. Keep the schema limits instead of failing the export. */
function clamp(value: unknown, path = ''): unknown {
  if (typeof value === 'string') { const max = LIMITS.find(([p]) => p.test(path))?.[1]; return max ? value.slice(0, max) : value; }
  if (Array.isArray(value)) return value.map((v, i) => clamp(v, `${path}[${i}]`));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clamp(v, path ? `${path}.${k}` : k)]));
  return value;
}
function fieldLabel(path: string, agent: AgentFile): string {
  const field = (rest: string) => rest.replace(/^\./, '').replace(/\[\d+\]/g, '').replace(/[._]/g, ' ').trim();
  const at = (re: RegExp) => path.match(re);
  let m;
  if ((m = at(/^skills\[(\d+)\](.*)$/))) return `Skill "${agent.skills[+m[1]]?.name}" ${field(m[2])}`.trim();
  if ((m = at(/^routines\[(\d+)\](.*)$/))) return `Routine "${agent.routines[+m[1]]?.name}" ${field(m[2])}`.trim();
  if ((m = at(/^memories\[(\d+)\]/))) return `Memory ${+m[1] + 1}`;
  if ((m = at(/^agent\.(.*)$/))) return `Agent ${field(m[1])}`;
  if ((m = at(/^setup\.(.*)$/))) return `Setup ${field(m[1])}`;
  return field(path) || path;
}
export interface ExportReport { agent: AgentFile; redactions: (Redaction & { label: string })[] }

export function exportAgentReport(userId: string, botId: string): ExportReport {
  return db.transaction((): ExportReport => {
    const bot = ownedBot(userId, botId), intents = readIntents(userId, botId), usage = botUsageContext(userId, botId);
    // Requirements explicitly imported with this Bot remain known even before reconnection.
    for (const requirement of intents.connectors_needed ?? []) usage.extra.add(requirement.toolkit);
    for (const trigger of intents.event_triggers ?? []) usage.extra.add(trigger.toolkit);
    const brief = parse<Record<string, any>>((db.prepare('SELECT brief FROM bot_setups WHERE bot_id=?').get(botId) as { brief: string } | undefined)?.brief, {});
    if ((db.prepare("SELECT count(*) n FROM memories WHERE bot_id=? AND status='active'").get(botId) as { n: number }).n > 1000) throw new AgentFileError('This agent exceeds the portable memory limit.', 413);
    const skills = listSkills(userId, botId), memories = listMemories(userId, botId);
    const routineRows = rows('SELECT id,name,prompt,schedule,timezone,enabled,trigger_id,trigger_config FROM routines WHERE bot_id=? ORDER BY created_at,id', botId);
    const secrets = [...privateValues(userId, routineRows), botId, ...skills.map(s => s.id), ...memories.map(m => m.id), ...routineRows.map(r => r.id)];
    const routines: AgentFile['routines'] = routineRows.map(r => ({ name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone, enabled: !!r.enabled,
      kind: r.schedule.startsWith('event:') ? 'event' : 'schedule', event_trigger: r.schedule.startsWith('event:') ? { toolkit: toolkitOf(r.schedule.slice(6), usage.extra), trigger_slug: r.schedule.slice(6), config: safeFilters(parse(r.trigger_config, {})) } : null,
    }));
    const events = unique([...routines.flatMap(r => r.event_trigger ? [r.event_trigger] : []), ...(intents.event_triggers ?? [])]);
    const knowledge: AgentFile['knowledge'] = [...(intents.knowledge ?? [])];
    for (const [kind, items] of [['skills', skills], ['memories', memories]] as const) for (const item of items) {
      if (item.scope === 'private') continue;
      const grants = rows('SELECT b.name FROM knowledge_grants g JOIN bots b ON b.id=g.bot_id AND b.user_id=g.user_id WHERE g.user_id=? AND g.source_bot_id=? AND g.kind=? AND g.source_id=? ORDER BY b.name', userId, botId, kind, item.id);
      knowledge.push({ kind, item: 'name' in item ? item.name : item.text, scope: item.scope, grant_to_bot_names: grants.map(g => g.name) });
    }
    const links: AgentFile['handoff_links'] = hasTable('handoff_links') ? rows('SELECT f.name from_name,t.name to_name,l.mode,l.trigger,l.template,l.auto_approve_loops FROM handoff_links l JOIN bots f ON f.id=l.from_bot_id AND f.user_id=l.user_id JOIN bots t ON t.id=l.to_bot_id AND t.user_id=l.user_id WHERE l.user_id=? AND (l.from_bot_id=? OR l.to_bot_id=?) ORDER BY f.name,t.name', userId, botId, botId).map(l => ({ from_bot_name: l.from_name, to_bot_name: l.to_name, mode: l.mode, trigger: l.trigger, template: l.template, auto_approve_loops: !!l.auto_approve_loops })) : [];
    const watches: AgentFile['proactive']['watches'] = [...(intents.proactive?.watches ?? [])];
    const checkSlugs: string[] = [];
    if (columns('routines').has('checks')) {
      for (const r of rows('SELECT name,checks FROM routines WHERE bot_id=? AND checks IS NOT NULL ORDER BY created_at,id', botId)) {
        const sources: AgentFile['proactive']['watches'][number]['sources'] = [];
        for (const c of parse<any[]>(r.checks, [])) {
          if (typeof c?.connectionId === 'string') secrets.push(c.connectionId);
          if (c.source === 'page' || c.source === 'feed') sources.push({ source: c.source, url: c.url });
          if (c.source === 'app_new' && typeof c.toolSlug === 'string') {
            checkSlugs.push(c.toolSlug);
            sources.push({ source: 'app_new', toolkit: toolkitOf(c.toolSlug, usage.extra), tool: c.toolSlug, arguments: safeFilters(c.arguments), ...(c.sinceArg ? { sinceArg: c.sinceArg } : {}), ...(c.itemsPath ? { itemsPath: c.itemsPath } : {}), ...(c.idField ? { idField: c.idField } : {}) });
          }
          if (c.source === 'routine_runs') {
            const target = rows('SELECT b.name bot_name,r.name routine_name FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?', c.routineId, userId)[0];
            if (target) sources.push({ source: 'routine_runs', bot_name: target.bot_name, routine_name: target.routine_name });
          }
        }
        watches.push({ routine_name: r.name, sources });
      }
    }
    // Only this Bot's own usage: never the account's connected apps or MCP servers shared with every Bot.
    const toolkits = botToolkits(usage, {
      texts: [bot.instructions, ...skills.flatMap(s => [s.description, s.body]), ...routines.map(r => r.prompt), ...(brief.workflows ?? []).flatMap((w: any) => [w.trigger, ...(w.steps ?? []), w.output].filter((t: unknown) => typeof t === 'string'))],
      checkToolSlugs: checkSlugs, eventToolkits: events.map(e => e.toolkit),
    });
    const connectors = new Map((intents.connectors_needed ?? []).map(c => [c.toolkit, c]));
    for (const id of toolkits) if (!connectors.has(id)) connectors.set(id, { toolkit: id, display_name: appName(id) ?? id, permissions: [] });
    const servers = botMcpServers(userId, botId, usage);
    const learning = learningSettings(userId, botId).settings;
    const draft: Omit<AgentFile, 'flow'> = {
      format: 'swarm-agent-file', version: 1, exportedAt: new Date().toISOString(),
      agent: { name: bot.name, label: bot.label, description: bot.description, avatar: { shape: bot.avatar_shape, color: bot.avatar_color }, persona: intents.persona ?? '', instructions: bot.instructions,
        communication_style: brief.communication_style ?? '', effort: bot.effort, model_preference: bot.model, mode: bot.mode },
      setup: { purpose: brief.purpose ?? '', responsibilities: brief.responsibilities ?? [], success_criteria: brief.success_criteria ?? [], working_principles: brief.working_principles ?? [], out_of_scope: brief.out_of_scope ?? [],
        context_summary: brief.context_summary ?? '', shared_resources: brief.shared_resources ?? [], handoff_notes: brief.handoff_notes ?? [], action_boundaries: brief.action_boundaries ?? '', open_questions: brief.open_questions ?? [],
        workflows: (brief.workflows ?? []).map((w: any) => ({ name: w.name, trigger: w.trigger, steps: w.steps, output: w.output })) },
      skills: skills.map(s => ({ name: s.name, description: s.description, body: s.body, revision: s.revision })), routines, event_triggers: events,
      // Check-ins and quiet hours are account settings, so they only travel when this Bot was imported with them.
      proactive: { checkins: intents.proactive?.checkins ?? null, watches: unique(watches) },
      connectors_needed: [...connectors.values()], mcp_servers_needed: unique([...(intents.mcp_servers_needed ?? []), ...servers.map(s => ({ name: s.config.name, host: publicHost(s.config.url ?? ''), transport: s.config.transport }))]),
      memories: memories.map(m => ({ text: m.text, kind: m.source, created_at: m.createdAt })), knowledge: unique(knowledge), handoff_links: unique([...links, ...(intents.handoff_links ?? [])]),
      settings: { approvals: null, notifications: null, quiet_hours: intents.quiet_hours ?? [], learning: Object.fromEntries(Object.keys(LEARNING_DEFAULTS).map(key => [key, learning[key as keyof typeof learning]])) as typeof learning },
    };
    const filter = privacyFilter(secrets);
    const sortKey = (value: unknown) => JSON.stringify(value, (_key, item) => typeof item === 'string' ? filter.clean(item) : item);
    for (const key of ['skills', 'routines', 'memories', 'event_triggers', 'connectors_needed', 'mcp_servers_needed', 'knowledge', 'handoff_links'] as const) (draft[key] as unknown[]).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    // Redact, never refuse: every changed field is reported for review before download.
    const clean = clamp(filter.walk(draft)) as Omit<AgentFile, 'flow'>;
    const agent = validateAgentFile({ ...clean, flow: buildFlowDefinition(clean) });
    return { agent, redactions: filter.redactions().map(r => ({ ...r, label: fieldLabel(r.field, agent) })) };
  })();
}
export const exportAgent = (userId: string, botId: string): AgentFile => exportAgentReport(userId, botId).agent;

export function previewAgent(userId: string, input: AgentFile): ImportSummary {
  assertTenant(userId);
  const agent = validateAgentFile(input);
  const base = cleanBotName(agent.agent.name) || 'New Bot';
  let name = base;
  const exists = (value: string) => db.prepare('SELECT 1 FROM bots WHERE user_id=? AND lower(trim(name))=lower(trim(?))').get(userId, value);
  for (let n = 1; exists(name); n++) { const suffix = n === 1 ? ' (imported)' : ` (imported ${n})`; name = base.slice(0, 60 - suffix.length).trimEnd() + suffix; }
  const skipped: ImportSummary['skipped'] = [{ section: 'flow', reason: 'The flow definition is rebuilt from this file. Runtime history is never imported.' }];
  if (agent.knowledge.length) skipped.push({ section: 'knowledge grants', reason: 'Sharing intents are retained by bot name. Review and grant access explicitly in the destination account.' });
  if (agent.handoff_links.length) skipped.push({ section: 'handoffs', reason: 'Links are retained by bot name for review. No handoffs or automatic approvals are activated.' });
  if (agent.proactive.checkins || agent.settings.quiet_hours.length) skipped.push({ section: 'account settings', reason: 'Check-ins and quiet hours are retained as reference. Destination account settings stay in effect.' });
  if (agent.proactive.watches.length) skipped.push({ section: 'watches', reason: 'Watch definitions are retained for review. Reconnect and recreate checks before enabling their routines.' });
  if (agent.event_triggers.length) skipped.push({ section: 'event triggers', reason: 'Pending connection. Connect the app and recreate its subscription from the saved trigger definition before enabling.' });
  const eventRoutinesToReconnect = agent.routines.flatMap(r => r.kind === 'event' && r.event_trigger ? [{ routine: r.name, toolkit: r.event_trigger.toolkit, trigger_slug: r.event_trigger.trigger_slug,
    note: `Connect ${appName(r.event_trigger.toolkit) ?? r.event_trigger.toolkit}, then recreate this event trigger before enabling the routine.` }] : []);
  return { name, created: { skills: agent.skills.length, routines: agent.routines.length, memories: agent.memories.length, eventTriggers: agent.event_triggers.length }, connectorsToConnect: agent.connectors_needed, mcpServersToConnect: agent.mcp_servers_needed, pausedRoutines: agent.routines.map(r => r.name), skipped, eventRoutinesToReconnect };
}

export function importAgent(userId: string, input: AgentFile): ImportSummary & { botId: string } {
  assertTenant(userId); assertLegacyWorkOpen(userId);
  const agent = validateAgentFile(input), botId = newId('bot');
  try {
    return transactionWithEffects(() => {
      const summary = previewAgent(userId, agent), time = now(), a = agent.agent;
      // The same validated rows as createBot: name cleanup, avatar and effort checks, setup save and post-commit VM resize.
      insertBotRows(userId, botId, { name: summary.name, label: a.label, description: a.description, instructions: a.instructions, avatarShape: a.avatar.shape, avatarColor: a.avatar.color,
        mode: a.mode, effort: a.effort, model: a.model_preference, brief: { ...agent.setup, communication_style: a.communication_style }, source: { messages: [] }, onboardingStatus: 'active' });
      afterCommit(() => botCreatedEffects(userId, { isPrimary: false }));
      for (const skill of agent.skills) {
        const id = newId('skl');
        db.prepare('INSERT INTO skills(id,bot_id,name,description,body,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(id, botId, skill.name, skill.description, skill.body, skill.revision, time, time);
        db.prepare('INSERT INTO knowledge_skill_revisions(skill_id,bot_id,revision,snapshot,action,actor,created_at) VALUES(?,?,?,?,?,?,?)').run(id, botId, skill.revision, JSON.stringify({ name: skill.name, description: skill.description, body: skill.body, deleted: false }), 'import', userId, time);
      }
      // Paused with no activation target: no provider trigger exists, so nothing reconciles or retries these rows.
      const pendingEvents: PendingEventRoutine[] = [];
      for (const routine of agent.routines) {
        const id = newId('rt');
        db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,trigger_config,activation_target,activation_error) VALUES(?,?,?,?,?,?,0,?,?,NULL,NULL)')
          .run(id, botId, routine.name, routine.prompt, routine.schedule, routine.timezone, time, routine.event_trigger ? JSON.stringify(routine.event_trigger.config) : null);
        const pending = summary.eventRoutinesToReconnect.find(event => event.routine === routine.name && event.trigger_slug === routine.event_trigger?.trigger_slug);
        if (pending) pendingEvents.push({ ...pending, routine_id: id });
      }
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
        event_triggers: agent.event_triggers, quiet_hours: agent.settings.quiet_hours, pending_event_routines: pendingEvents };
      db.prepare('INSERT INTO agent_file_intents(bot_id,user_id,content,created_at) VALUES(?,?,?,?)').run(botId, userId, JSON.stringify(intents), time);
      return { ...summary, botId };
    });
  } catch (error) { removeSetupFiles(botId); throw error; }
}
