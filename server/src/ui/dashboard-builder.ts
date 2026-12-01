import type Database from 'better-sqlite3';
import { z } from 'zod';
import { redactInternalIds } from '../lib/redact.js';
import {
  dashboardRecommendationSchema,
  type DashboardAgent, type DashboardBuilderContext, type DashboardRecommendation,
  type DashboardRecommendationInput, type DashboardWidgetSuggestion,
} from '../ui-config/dashboard-builder.js';
import type { SourceId } from '../ui-config/registry-sources.js';
import { containsWidgetSecret } from '../ui-config/registry-widgets.js';
import { LIMITS } from '../ui-config/schema.js';

// Project the display fields from BotBrief without loading setup or mutating legacy records.
const briefList = z.array(z.string()).default([]);
const storedBrief = z.object({
  purpose: z.string().trim().min(1),
  responsibilities: briefList,
  success_criteria: briefList,
  workflows: z.array(z.object({ name: z.string(), trigger: z.string(), output: z.string() })).default([]),
  handoff_notes: briefList,
});

type AgentRow = {
  id: string; name: string; label: string; description: string;
  brief: string | null; status: string; setupRevision: number;
  tasks: number; outputs: number; routines: number; workingTasks: number; waitingTasks: number;
};
type AgentRecord = { agent: DashboardAgent; hasBrief: boolean; workingTasks: number; waitingTasks: number };
type Relationship = DashboardBuilderContext['relationships'][number];

const eligibleBots = `
  SELECT id, name, label, description, is_primary, updated_at FROM bots
  WHERE user_id=@userId AND mode IN ('personal','teammate') AND COALESCE(hidden,0)=0
    AND parent_bot_id IS NULL AND COALESCE(kind,'agent')='agent'
`;

function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  // Truncate at a word boundary when it preserves most of the available space.
  const prefix = text.slice(0, max - 1);
  const boundary = prefix.lastIndexOf(' ');
  const end = boundary > max * 0.65 ? prefix.slice(0, boundary) : prefix;
  return `${end.replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}

function displayText(value: string, max: number, botName?: (id: string) => string | undefined): string {
  if (/-----BEGIN/i.test(value)) return '';
  const safeLines = value.split(/\r?\n|\\n/).filter(line =>
    !containsWidgetSecret(line) &&
    !/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:github_pat|rk_|xoxa-|xoxr-|ASIA[A-Z0-9]{16})[A-Za-z0-9_-]*|\b(?:token|credential|client[_ -]?secret)\s*[:=]\s*\S+/i.test(line));
  const text = redactInternalIds(safeLines.join(' '), { botName })
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[<>\x00-\x1F\x7F-\x9F]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return shorten(text, max);
}

function readAgent(row: AgentRow, botName: (id: string) => string | undefined): AgentRecord {
  let rawBrief: unknown;
  try { rawBrief = row.brief && JSON.parse(row.brief); }
  catch { /* Invalid saved JSON uses the public description. */ }
  const result = storedBrief.safeParse(rawBrief);
  const brief = result.success ? result.data : undefined;
  const clean = (value: string, max = 240) => displayText(value, max, botName);
  const cleanList = (items: string[] = []) => items.slice(0, 30).map(item => clean(item)).filter(Boolean);
  const mission = clean(brief?.purpose ?? '', 400);
  const agent: DashboardAgent = {
    id: row.id,
    name: botName(row.id) ?? 'Agent',
    label: displayText(row.label, 40),
    mission: mission || clean(row.description, 300),
    responsibilities: cleanList(brief?.responsibilities),
    successCriteria: cleanList(brief?.success_criteria),
    workflows: (brief?.workflows ?? []).slice(0, 20).map(({ name, trigger, output }) => ({
      name: clean(name, 120), trigger: clean(trigger), output: clean(output),
    })).filter(workflow => workflow.name),
    handoffNotes: cleanList(brief?.handoff_notes),
    status: row.status,
    setupRevision: row.setupRevision,
    evidence: { tasks: row.tasks, outputs: row.outputs, routines: row.routines },
  };
  return { agent, hasBrief: !!brief, workingTasks: row.workingTasks, waitingTasks: row.waitingTasks };
}

const quantity = (count: number, singular: string, plural = `${singular}s`) =>
  `${count} ${count === 1 ? singular : plural}`;

function referencesAgent(note: string, agent: DashboardAgent, uniqueName: boolean): boolean {
  const references = uniqueName && agent.name !== 'Agent' ? [agent.name] : [];
  if (/[-_0-9]/.test(agent.id)) references.push(agent.id);
  return references.some(reference => {
    const escaped = reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'iu').test(note);
  });
}

function findCollaborators(agents: DashboardAgent[], selected: DashboardAgent[], relationships: Relationship[]) {
  const selectedIds = new Set(selected.map(agent => agent.id));
  const agentNames = new Map(agents.map(agent => [agent.id, agent.name]));
  const priorHandoffs = new Map<string, { count: number; peers: Set<string> }>();
  for (const { fromBotId, toBotId, count } of relationships) {
    const fromSelected = selectedIds.has(fromBotId);
    if (fromSelected === selectedIds.has(toBotId)) continue;
    const [partner, candidate] = fromSelected ? [fromBotId, toBotId] : [toBotId, fromBotId];
    const prior = priorHandoffs.get(candidate) ?? { count: 0, peers: new Set<string>() };
    prior.count += count;
    prior.peers.add(agentNames.get(partner)!);
    priorHandoffs.set(candidate, prior);
  }
  const nameCounts = new Map<string, number>();
  for (const agent of agents) {
    const name = agent.name.toLowerCase();
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const mentions = (note: string, agent: DashboardAgent) =>
    referencesAgent(note, agent, nameCounts.get(agent.name.toLowerCase()) === 1);
  const candidates = agents.filter(agent => !selectedIds.has(agent.id)).flatMap(agent => {
    const prior = priorHandoffs.get(agent.id);
    if (prior) {
      return [{ botId: agent.id, count: prior.count, reason: `${agent.name} has ${quantity(prior.count, 'recorded handoff')} with ${[...prior.peers].join(', ')}.` }];
    }
    for (const partner of selected) {
      const outgoingNote = partner.handoffNotes.find(note => mentions(note, agent));
      if (outgoingNote) return [{ botId: agent.id, count: 0, reason: `${partner.name} names ${agent.name} in the saved handoff note “${shorten(outgoingNote, 100)}”` }];
      const incomingNote = agent.handoffNotes.find(note => mentions(note, partner));
      if (incomingNote) return [{ botId: agent.id, count: 0, reason: `${agent.name} names ${partner.name} in the saved handoff note “${shorten(incomingNote, 100)}”` }];
    }
    return [];
  });
  return candidates.sort((a, b) => b.count - a.count).slice(0, 6).map(({ botId, reason }) => ({ botId, reason }));
}

const focus = {
  tasks: /\b(?:tasks?|assignments?|tickets?|backlog|progress|workload|throughput|triage|queues?|cases?)\b/i,
  attention: /\b(?:needs? (?:input|attention|review)|approv\w*|block\w*|escalat\w*|triage|decisions?|exceptions?|questions?|incidents?)\b/i,
  outputs: /\b(?:reports?|reporting|writ\w*|publications?|publish\w*|deliverables?|outputs?|digests?|briefings?|findings?|summar\w*|drafts?|assets?|research)\b/i,
  runs: /\b(?:runs?|executions?|retries|fail\w*|incidents?|errors?|jobs?|automat\w*)\b/i,
  routines: /\b(?:routines?|schedules?|scheduled|recurr\w*|cadence|daily|weekly|monthly|every (?:day|week|month)|reminders?|monitor\w*)\b/i,
  handoffs: /\b(?:hand[ -]?offs?|handover|collaborat\w*|dependencies|coordinate|coordination|reviewers?|escalat\w*)\b/i,
  galleries: /\b(?:images?|banners?|galler(?:y|ies)|thumbnails?|artwork|illustrations?|photos?)\b/i,
};

function roleSnippets(agents: DashboardAgent[]) {
  return agents.flatMap(agent => [
    ...agent.responsibilities.map(text => ({ agent, kind: 'responsibility', text })),
    ...agent.workflows.flatMap(workflow => [
      { agent, kind: `workflow trigger for ${shorten(workflow.name, 55)}`, text: workflow.trigger },
      { agent, kind: `workflow output for ${shorten(workflow.name, 55)}`, text: workflow.output },
      { agent, kind: 'workflow', text: workflow.name },
    ]),
    ...agent.successCriteria.map(text => ({ agent, kind: 'success criterion', text })),
    ...agent.handoffNotes.map(text => ({ agent, kind: 'handoff note', text })),
    ...(agent.mission ? [{ agent, kind: 'role description', text: agent.mission }] : []),
    ...(agent.label ? [{ agent, kind: 'role label', text: agent.label }] : []),
  ]).filter(snippet => snippet.text);
}

export class DashboardBuilder {
  constructor(private readonly db: Database.Database) {}

  private hasTable(table: string) {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  }

  private read(userId: string): { records: AgentRecord[]; relationships: Relationship[] } {
    const hasOutputs = this.hasTable('run_outputs');
    const rows = this.db.prepare(`
      WITH eligible AS (${eligibleBots}),
      task_totals AS (
        SELECT t.bot_id, COUNT(*) AS count, SUM(t.state='working') AS working, SUM(t.state='needs_input') AS waiting
        FROM tasks t JOIN eligible e ON e.id=t.bot_id GROUP BY t.bot_id
      ), routine_totals AS (
        SELECT r.bot_id, COUNT(*) AS count FROM routines r JOIN eligible e ON e.id=r.bot_id GROUP BY r.bot_id
      )
      SELECT e.id, e.name, e.label, e.description, s.brief, COALESCE(s.onboarding_status,'active') AS status,
        COALESCE(s.revision,0) AS setupRevision, COALESCE(t.count,0) AS tasks,
        COALESCE(t.working,0) AS workingTasks, COALESCE(t.waiting,0) AS waitingTasks,
        ${hasOutputs ? "(SELECT COUNT(*) FROM run_outputs o WHERE o.user_id=@userId AND o.bot_id=e.id AND o.status='final')" : '0'} AS outputs,
        COALESCE(r.count,0) AS routines
      FROM eligible e LEFT JOIN bot_setups s ON s.bot_id=e.id LEFT JOIN task_totals t ON t.bot_id=e.id
        LEFT JOIN routine_totals r ON r.bot_id=e.id
      ORDER BY e.is_primary DESC, e.updated_at DESC, e.id
    `).all({ userId }) as AgentRow[];
    const names = new Map(rows.map(row => [row.id, displayText(row.name, 60) || 'Agent']));
    const records = rows.map(row => readAgent(row, id => names.get(id)));
    const relationships = hasOutputs && this.hasTable('handoffs') ? this.db.prepare(`
      WITH eligible AS (${eligibleBots})
      SELECT h.from_bot_id AS fromBotId, h.to_bot_id AS toBotId, COUNT(*) AS count
      FROM handoffs h JOIN eligible f ON f.id=h.from_bot_id JOIN eligible t ON t.id=h.to_bot_id
        JOIN run_outputs o ON o.id=h.source_output_id AND o.user_id=h.user_id AND o.bot_id=f.id
      WHERE h.user_id=@userId
      GROUP BY h.from_bot_id, h.to_bot_id ORDER BY count DESC, fromBotId, toBotId
    `).all({ userId }) as Relationship[] : [];
    return { records, relationships };
  }

  context(userId: string): DashboardBuilderContext {
    const { records, relationships } = this.read(userId);
    return { agents: records.map(record => record.agent), relationships };
  }

  recommend(userId: string, input: DashboardRecommendationInput): DashboardRecommendation {
    const parsed = dashboardRecommendationSchema.safeParse(input);
    if (!parsed.success) throw new Error(parsed.error.issues[0].message);
    const { leadBotId, botIds } = parsed.data;
    const goal = displayText(parsed.data.goal, 600);
    const { records, relationships } = this.read(userId);
    const byId = new Map(records.map(record => [record.agent.id, record]));
    const lead = byId.get(leadBotId)?.agent;
    if (!lead) throw new Error('The lead agent is unavailable. Choose a lead from your dashboard builder list.');
    const selected = [leadBotId, ...botIds.filter(id => id !== leadBotId)].map(id => {
      const record = byId.get(id);
      if (!record) throw new Error('A selected agent is unavailable. Choose agents from your dashboard builder list.');
      return record.agent;
    });
    const team = selected.length > 1;
    const scope = team ? 'the selected team' : lead.name;
    const role = lead.label || lead.name;
    const snippets = roleSnippets(selected);
    const imageGoal = focus.galleries.test(goal);
    const total = (key: keyof DashboardAgent['evidence']) =>
      selected.reduce((count, agent) => count + agent.evidence[key], 0);
    const selectedIds = new Set(botIds);
    const handoffs = relationships.filter(edge => selectedIds.has(edge.fromBotId) || selectedIds.has(edge.toBotId))
      .reduce((count, edge) => count + edge.count, 0);
    const taskCount = (key: 'waitingTasks' | 'workingTasks') => botIds.reduce((count, id) => count + byId.get(id)![key], 0);
    const workingTasks = taskCount('workingTasks');
    const waitingTasks = taskCount('waitingTasks');
    const hasRuns = (['agent_jobs', 'routine_executions'] as const).some(table => this.hasTable(table) && !!this.db.prepare(
      `SELECT 1 FROM ${table} WHERE user_id=? AND bot_id IN (${botIds.map(() => '?').join(',')}) LIMIT 1`,
    ).get(userId, ...botIds));

    type Candidate = { score: number; active: boolean; suggestion: DashboardWidgetSuggestion };
    const candidates: Candidate[] = [];
    const add = (id: string, title: string, reason: string, evidence: string, observed: boolean,
      signal: RegExp | undefined, widget: Omit<DashboardWidgetSuggestion['widget'], 'title'>, base = 0) => {
      const goalMatch = signal?.test(goal) ?? false;
      const matches = snippets.filter(snippet => signal?.test(snippet.text) || (id === 'handoffs' && snippet.kind === 'handoff note'));
      const excerpt = matches.find(snippet => snippet.kind === 'success criterion') ?? matches[0];
      const grounding = excerpt ? `${shorten(excerpt.agent.name, 25)}’s ${excerpt.kind} reads “${shorten(excerpt.text, 85)}”`
        : goalMatch ? `Your goal is “${shorten(goal, 85)}”` : '';
      candidates.push({
        score: (goalMatch ? 10 : 0) + (excerpt ? 5 : 0) + (observed ? 3 : 0) + base,
        active: goalMatch || !!excerpt || observed || base > 0,
        suggestion: {
          id, title, reason, evidence: grounding ? [evidence, grounding] : [evidence],
          recommended: false, widget: { ...widget, title },
        },
      });
    };
    const list = (id: SourceId, fields: string[], params?: Record<string, unknown>): Omit<DashboardWidgetSuggestion['widget'], 'title'> => {
      const limit = 4;
      return {
        type: 'list', span: 6, rows: 4, source: { id, params: { botIds, ...(id === 'routines.list' ? {} : { limit }), ...params } },
        options: { fields, limit, onClick: 'open' },
      };
    };
    const activeTaskEvidence = `${quantity(workingTasks, 'task')} in progress out of ${quantity(total('tasks'), 'recorded task')}.`;
    add('working-tasks', 'Work in progress', 'Open tasks currently in progress.',
      activeTaskEvidence, workingTasks > 0, focus.tasks,
      list('tasks.list', ['title', 'botName', 'state', 'updatedAt'], { state: 'working' }), 1);
    add('task-count', 'Active task count', 'See how many tasks are in progress.',
      activeTaskEvidence, workingTasks > 0, focus.tasks,
      { type: 'stat', span: 4, rows: 1, source: { id: 'tasks.counts', params: { botIds } }, options: { field: 'working', format: 'number' } });
    add('needs-attention', 'Decisions and approvals', 'See questions and approvals that need your input.',
      waitingTasks ? `${quantity(waitingTasks, 'recorded task')} awaiting input.` : 'No recorded tasks awaiting input.',
      waitingTasks > 0, focus.attention, list('needsYou.list', ['title', 'botName', 'type']), waitingTasks ? 2 : 0);
    const outputTitle = !team && lead.label.length > 0 && lead.label.length <= 18 && !/\boutputs?\b/i.test(lead.label)
      ? `${lead.label} outputs` : 'Recent outputs';
    add('final-outputs', outputTitle, 'Open the latest finalized work.',
      `${quantity(total('outputs'), 'final output')} saved for this selection.`, total('outputs') > 0, focus.outputs,
      list('outputs.recent', ['title', 'botName', 'kind']));
    add('image-gallery', 'Image gallery', 'Browse images and banners saved by the selected agents.',
      `Gallery scoped to ${quantity(selected.length, 'selected agent')}.`, false, focus.galleries,
      { type: 'gallery', span: 12, rows: 4, options: { botIds, fit: 'contain', columns: 3 } });
    add('recent-runs', 'Recent runs', 'Check run status and timing.',
      hasRuns ? 'Run history is available for this selection.' : 'No run history for this selection yet.', hasRuns, focus.runs,
      list('runs.recent', ['botName', 'kind', 'state', 'startedAt']));
    add('routines', 'Routines', 'Check routine schedules and when they last ran.',
      `${quantity(total('routines'), 'saved routine')} for this selection.`, total('routines') > 0, focus.routines,
      list('routines.list', ['name', 'botName', 'schedule', 'enabled', 'lastRunAt']));
    if (team) {
      add('team-roster', 'Team status', 'See the selected agents’ current state and open tasks.',
        `${quantity(selected.length, 'selected agent')}.`, true, undefined,
        { type: 'botStatus', span: 6, rows: 4, source: { id: 'bots.status', params: { botIds, limit: selected.length } }, options: { limit: selected.length } }, 2);
    }
    add('handoffs', team ? 'Team handoffs' : 'Handoffs', 'Track work passed between agents.',
      `${quantity(handoffs, 'recorded handoff')} involving this selection.`, handoffs > 0, focus.handoffs,
      list('handoffs.list', ['title', 'fromBot', 'toBot', 'state']));

    const ordered = candidates.filter(candidate => candidate.active).sort((a, b) => b.score - a.score);
    const defaults = new Set(ordered.filter(({ suggestion }) =>
      (team && ['team-roster', 'handoffs'].includes(suggestion.id)) || (imageGoal && suggestion.id === 'image-gallery'))
      .map(({ suggestion }) => suggestion.id));
    defaults.add(ordered[0].suggestion.id);
    for (const { suggestion, score } of ordered) {
      if (defaults.size >= (team ? 6 : 4) || score < 3) break;
      defaults.add(suggestion.id);
    }
    const suggestions = ordered.map(({ suggestion }) => ({ ...suggestion, recommended: defaults.has(suggestion.id) }));
    const limitations: string[] = [];
    const pending = selected.filter(agent => agent.status !== 'active');
    if (pending.length) limitations.push(`Setup is pending for ${pending.map(agent => agent.name).join(', ')}. These roles may still change.`);
    const missingBrief = selected.filter(agent => !byId.get(agent.id)?.hasBrief);
    if (missingBrief.length) limitations.push(`No usable setup brief for ${missingBrief.map(agent => agent.name).join(', ')}. Available agent descriptions and work records informed these suggestions.`);
    const missingData = [!total('tasks') && 'tasks', !total('outputs') && 'final outputs', !total('routines') && 'routines',
      !hasRuns && 'runs', !handoffs && 'handoffs'].filter(Boolean);
    if (missingData.length) limitations.push(`No saved ${missingData.join(', ')} for this selection yet.`);
    limitations.push('Widgets track saved work and agent activity. Metrics from external apps or custom success criteria need a separate data source.');
    if (suggestions.some(suggestion => suggestion.id === 'image-gallery')) {
      limitations.push('The gallery shows accessible images. To narrow it to one strategy, use a phrase from the saved image or output metadata in widget settings.');
    }
    const summary = [
      lead.mission ? `${shorten(lead.name, 30)}’s mission is “${shorten(lead.mission, 95).replace(/[.!?]$/, '')}”.`
        : `Follow saved work for ${scope}.`,
      ...(goal ? [`Your goal is “${shorten(goal, 95).replace(/[.!?]$/, '')}”.`] : []),
    ].join(' ');
    const nameSuffix = team ? ' team dashboard' : ' dashboard';
    return {
      name: `${shorten(role, LIMITS.dashboardName - nameSuffix.length)}${nameSuffix}`,
      description: shorten(goal || lead.mission || `Track work for ${scope}.`, 200),
      summary, goal, suggestions, limitations,
      collaborators: findCollaborators(records.map(record => record.agent), selected, relationships),
    };
  }
}
