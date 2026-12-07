import { z } from 'zod';
const text = (max = 8000) => z.string().max(max);
const name = text(200).regex(/\S/);
const list = (max = 2000) => z.array(text(max).regex(/\S/)).max(100);
const object = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
// Only documented, noncredential filter fields cross the portability boundary.
export const filterSchema = object({
  query: text(2000).optional(), label: text(2000).optional(), labels: list().optional(), folder: text(2000).optional(),
  repository: text(2000).optional(), owner: text(2000).optional(), branch: text(2000).optional(), status: text(2000).optional(),
  event: text(2000).optional(), events: list().optional(), include_spam_trash: z.boolean().optional(), include_body: z.boolean().optional(),
  max_results: z.number().int().min(0).max(1000000).optional(), polling_interval: z.number().min(0).max(1000000).optional(), interval: z.number().min(0).max(1000000).optional(),
});
export const triggerSchema = object({ toolkit: name, trigger_slug: name, config: filterSchema });
const learningSchema = object({
  enabled: z.boolean(), automaticReview: z.boolean(), memoryReview: z.boolean(), skillReview: z.boolean(),
  memoryTurnInterval: z.number().int().min(0).max(100000), skillIterationInterval: z.number().int().min(0).max(100000),
  skillApproval: z.boolean(), maxIterations: z.number().int().min(1).max(128),
  maxInputTokens: z.number().int().min(-10000000).max(10000000).nullable(),
  auxiliaryModel: text(200).nullable(), auxiliaryProvider: text(200).nullable(), curatorEnabled: z.boolean(),
  curatorIntervalHours: z.number().int().min(0).max(100000), curatorMinIdleHours: z.number().min(0).max(100000),
  curatorStaleDays: z.number().int().min(0).max(100000), curatorArchiveDays: z.number().int().min(0).max(100000), curatorConsolidate: z.boolean(),
});
const check = object({
  source: z.enum(['page', 'feed', 'app_new', 'routine_runs']), url: text(2000).optional(), toolkit: name.optional(),
  tool: name.optional(), arguments: filterSchema.optional(), sinceArg: name.optional(), itemsPath: name.optional(), idField: name.optional(),
  bot_name: name.optional(), routine_name: name.optional(),
});
/** Definition only: what the agent is wired to do. No runtime output, ids, timestamps, errors or artifact names. */
export const flowDefinitionSchema = object({
  kind: z.literal('definition'), version: z.literal(1),
  triggers: z.array(object({ kind: z.enum(['chat', 'schedule', 'event', 'watch']), name: text(200), schedule: text(200).optional(), timezone: text(200).optional(),
    toolkit: text(200).optional(), trigger_slug: text(200).optional(), sources: z.array(z.enum(['page', 'feed', 'app_new', 'routine_runs'])).max(3).optional() })).max(301),
  connectors: z.array(name).max(100), mcp_servers: z.array(name).max(20), skills: z.array(text(80)).max(100), workflows: z.array(text(120)).max(20),
  reasoning: object({ effort: text(40), model_preference: text(120).nullable(), mode: z.enum(['personal', 'teammate']) }),
  learning: object({ enabled: z.boolean(), automaticReview: z.boolean(), memoryReview: z.boolean(), skillReview: z.boolean(), skillApproval: z.boolean(), curatorEnabled: z.boolean() }),
  knowledge_sharing: z.array(object({ kind: z.enum(['skills', 'memories']), scope: z.enum(['account', 'project']), grant_to_bot_names: list(60) })).max(1100),
  handoffs: z.array(object({ direction: z.enum(['to', 'from']), bot_name: name, mode: z.enum(['off', 'suggest', 'auto']), trigger: text(2000) })).max(200),
  outputs: z.array(z.enum(['chat', 'handoff', 'app_action', 'mcp_tool', 'workflow_output', 'memory', 'skill'])).max(7),
});
export const agentFileSchema = object({
  format: z.literal('swarm-agent-file'), version: z.literal(1), exportedAt: z.string().datetime(),
  agent: object({ name: text(60).min(1), label: text(40), description: text(300),
    avatar: object({ shape: name, color: name }), persona: text(), instructions: text(), communication_style: text(2000),
    effort: z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode']),
    model_preference: text(120).nullable(), mode: z.enum(['personal', 'teammate']),
  }),
  setup: object({ purpose: text(4000).regex(/\S/), responsibilities: list().min(1).max(30), success_criteria: list().min(1).max(30), working_principles: list().max(30), out_of_scope: list().max(30),
    context_summary: text(12000).regex(/\S/), shared_resources: list().max(30), handoff_notes: list().max(30), action_boundaries: text(4000), open_questions: list().max(30),
    workflows: z.array(object({ name: text(120).regex(/\S/), trigger: text(2000).regex(/\S/), steps: list().min(1).max(30), output: text(2000).regex(/\S/) })).max(20),
  }),
  skills: z.array(object({ name: text(80).min(1), description: text(300), body: text(20000).min(1), revision: z.number().int().min(1) })).max(100),
  routines: z.array(object({ name, prompt: text(), schedule: text(200), timezone: name, enabled: z.boolean(),
    kind: z.enum(['schedule', 'event']), event_trigger: triggerSchema.nullable(),
  })).max(100),
  event_triggers: z.array(triggerSchema).max(100),
  proactive: object({ checkins: object({ enabled: z.boolean(), times: list(5), timezone: name }).nullable(),
    watches: z.array(object({ routine_name: name, sources: z.array(check).max(3) })).max(100),
  }),
  connectors_needed: z.array(object({ toolkit: name, display_name: name, permissions: list() })).max(100),
  mcp_servers_needed: z.array(object({ name, host: text(253).nullable(), transport: z.enum(['http', 'sse', 'stdio']) })).max(20),
  memories: z.array(object({ text: text(1000).min(1), kind: z.enum(['chat', 'learned']), created_at: z.number().int().min(0) })).max(1000),
  knowledge: z.array(object({ kind: z.enum(['skills', 'memories']), item: text(10000), scope: z.enum(['account', 'project']), grant_to_bot_names: list(60) })).max(1100),
  handoff_links: z.array(object({ from_bot_name: name, to_bot_name: name, mode: z.enum(['off', 'suggest', 'auto']), trigger: text(2000), template: text(), auto_approve_loops: z.boolean() })).max(200),
  settings: object({ approvals: z.null(), notifications: z.null(), quiet_hours: z.array(object({ start: text(5), end: text(5) })).max(6), learning: learningSchema }),
  // Derived from the fields above on export and ignored on import. Never executable input or authorization.
  flow: flowDefinitionSchema,
});
export type AgentFile = z.infer<typeof agentFileSchema>;
export type ImportSummary = {
  botId?: string; name: string; created: { skills: number; routines: number; memories: number; eventTriggers: number };
  connectorsToConnect: AgentFile['connectors_needed']; mcpServersToConnect: AgentFile['mcp_servers_needed'];
  pausedRoutines: string[]; skipped: { section: string; reason: string }[];
  /** Event routines saved without a provider subscription. They need the app connected and the trigger recreated. */
  eventRoutinesToReconnect: { routine: string; toolkit: string; trigger_slug: string; note: string }[];
};
export type FlowDefinition = z.infer<typeof flowDefinitionSchema>;
