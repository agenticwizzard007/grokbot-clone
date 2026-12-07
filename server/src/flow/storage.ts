import { db } from '../db.js';

// Optional tables belong to runtime modules loaded at app startup. Only positive answers are cached,
// because a module may create its table after the first flow read.
const present = new Set<string>();
export const hasTable = (name: string) => {
  if (present.has(name)) return true;
  const found = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (found) present.add(name);
  return found;
};
// All callers use static SQL.
const statements = new Map<string, any>();
const prepared = (sql: string): any => { let s = statements.get(sql); if (!s) { s = db.prepare(sql); statements.set(sql, s); } return s; };
export const rows = (table: string, sql: string, ...args: unknown[]): any[] => hasTable(table) ? prepared(sql).all(...args) : [];
export const one = (table: string, sql: string, ...args: unknown[]): any => hasTable(table) ? prepared(sql).get(...args) : undefined;

/** Indexes that keep every flow read bounded by the newest rows of one bot. Created once per table. */
const FLOW_INDEXES: [table: string, sql: string][] = [
  ['rows', 'CREATE INDEX IF NOT EXISTS flow_rows_bot_kind ON rows(bot_id, kind, created_at)'],
  ['tool_dispatches', 'CREATE INDEX IF NOT EXISTS flow_tool_dispatches_bot ON tool_dispatches(bot_id, created_at)'],
  ['memories', 'CREATE INDEX IF NOT EXISTS flow_memories_bot ON memories(bot_id, status, created_at)'],
  ['knowledge_memory_events', 'CREATE INDEX IF NOT EXISTS flow_memory_events_bot ON knowledge_memory_events(bot_id, created_at)'],
  ['knowledge_use_receipts', 'CREATE INDEX IF NOT EXISTS flow_use_receipts_bot ON knowledge_use_receipts(user_id, bot_id, created_at)'],
  ['knowledge_grants', 'CREATE INDEX IF NOT EXISTS flow_grants_source ON knowledge_grants(user_id, source_bot_id)'],
  ['knowledge_grants', 'CREATE INDEX IF NOT EXISTS flow_grants_target ON knowledge_grants(user_id, bot_id)'],
  ['knowledge_skill_revisions', 'CREATE INDEX IF NOT EXISTS flow_skill_revisions_bot ON knowledge_skill_revisions(bot_id, skill_id)'],
  ['tasks', 'CREATE INDEX IF NOT EXISTS flow_tasks_bot ON tasks(bot_id, state, updated_at)'],
  ['artifact_deliveries', 'CREATE INDEX IF NOT EXISTS flow_deliveries_artifact ON artifact_deliveries(artifact_id)'],
  ['coordination_requests', 'CREATE INDEX IF NOT EXISTS flow_coordination_from ON coordination_requests(user_id, from_bot_id, created_at)'],
  ['coordination_requests', 'CREATE INDEX IF NOT EXISTS flow_coordination_to ON coordination_requests(user_id, to_bot_id, created_at)'],
  ['messaging_messages', 'CREATE INDEX IF NOT EXISTS flow_messaging_bot ON messaging_messages(user_id, bot_id, status, channel, created_at)'],
  ['routine_event_receipts', 'CREATE INDEX IF NOT EXISTS flow_event_receipts_routine ON routine_event_receipts(routine_id, received_at)'],
  ['routine_executions', 'CREATE INDEX IF NOT EXISTS flow_routine_runs ON routine_executions(user_id, bot_id, routine_id, created_at)'],
  ['knowledge_learning_reviews', 'CREATE INDEX IF NOT EXISTS flow_learning_reviews_bot ON knowledge_learning_reviews(user_id, bot_id, created_at)'],
  ['knowledge_skill_promotions', 'CREATE INDEX IF NOT EXISTS flow_skill_promotions_bot ON knowledge_skill_promotions(bot_id, created_at)'],
  ['skills', 'CREATE INDEX IF NOT EXISTS flow_skills_bot ON skills(bot_id)'],
  ['agent_jobs', 'CREATE INDEX IF NOT EXISTS agent_jobs_bot_history ON agent_jobs(user_id,bot_id,created_at DESC,id DESC)'],
  ['approvals', 'CREATE INDEX IF NOT EXISTS flow_approvals_pending ON approvals(bot_id, status)'],
];
const indexed = new Set<string>();
/** Runs outside the read transaction. Index creation is idempotent and skipped for absent tables. */
export function ensureFlowIndexes() {
  for (const [table, sql] of FLOW_INDEXES) {
    if (indexed.has(sql) || !hasTable(table)) continue;
    db.exec(sql); indexed.add(sql);
  }
}
