import type { AgentFile, FlowDefinition } from './schema.js';

type Definition = Omit<AgentFile, 'flow' | 'exportedAt'>;
const byText = (a: string, b: string) => a.localeCompare(b);
const sorted = <T>(items: T[]) => items.map(item => [JSON.stringify(item), item] as const).sort(([a], [b]) => a.localeCompare(b)).map(([, item]) => item);

/**
 * The flow section of an agent file: a pure function of the portable definition, so a round trip
 * reproduces it exactly. It never reads runtime state (runs, outputs, artifacts, errors) or ids.
 */
export function buildFlowDefinition(agent: Definition): FlowDefinition {
  const self = agent.agent.name;
  const watches = new Map(agent.proactive.watches.map(w => [w.routine_name, [...new Set(w.sources.map(s => s.source))].sort()]));
  const triggers: FlowDefinition['triggers'] = [{ kind: 'chat', name: 'Chat' }];
  for (const routine of agent.routines) {
    if (routine.kind === 'event' && routine.event_trigger) triggers.push({ kind: 'event', name: routine.name, toolkit: routine.event_trigger.toolkit, trigger_slug: routine.event_trigger.trigger_slug });
    else triggers.push({ kind: 'schedule', name: routine.name, schedule: routine.schedule, timezone: routine.timezone });
    const sources = watches.get(routine.name);
    if (sources?.length) triggers.push({ kind: 'watch', name: routine.name, sources });
  }
  const handoffs = agent.handoff_links.map(link => link.from_bot_name === self
    ? { direction: 'to' as const, bot_name: link.to_bot_name, mode: link.mode, trigger: link.trigger }
    : { direction: 'from' as const, bot_name: link.from_bot_name, mode: link.mode, trigger: link.trigger });
  const learning = agent.settings.learning;
  const outputs = new Set<FlowDefinition['outputs'][number]>(['chat']);
  if (handoffs.some(h => h.direction === 'to' && h.mode !== 'off')) outputs.add('handoff');
  if (agent.connectors_needed.length) outputs.add('app_action');
  if (agent.mcp_servers_needed.length) outputs.add('mcp_tool');
  if (agent.setup.workflows.length) outputs.add('workflow_output');
  if (learning.enabled && learning.memoryReview) outputs.add('memory');
  if (learning.enabled && learning.skillReview) outputs.add('skill');
  return {
    kind: 'definition', version: 1,
    triggers: [triggers[0], ...sorted(triggers.slice(1))],
    connectors: [...new Set(agent.connectors_needed.map(c => c.toolkit))].sort(byText),
    mcp_servers: [...new Set(agent.mcp_servers_needed.map(m => m.name))].sort(byText),
    skills: agent.skills.map(s => s.name).sort(byText),
    workflows: agent.setup.workflows.map(w => w.name),
    reasoning: { effort: agent.agent.effort, model_preference: agent.agent.model_preference, mode: agent.agent.mode },
    learning: { enabled: learning.enabled, automaticReview: learning.automaticReview, memoryReview: learning.memoryReview, skillReview: learning.skillReview, skillApproval: learning.skillApproval, curatorEnabled: learning.curatorEnabled },
    knowledge_sharing: sorted(agent.knowledge.map(k => ({ kind: k.kind, scope: k.scope, grant_to_bot_names: [...k.grant_to_bot_names].sort(byText) }))),
    handoffs: sorted(handoffs),
    outputs: (['chat', 'handoff', 'app_action', 'mcp_tool', 'workflow_output', 'memory', 'skill'] as const).filter(kind => outputs.has(kind)),
  };
}
