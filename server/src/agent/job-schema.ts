// Schema has no runtime imports, so fresh databases initialize in any module order.
import { db } from '../db.js';

db.exec(`CREATE TABLE IF NOT EXISTS agent_jobs (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, trigger TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','running','completed','uncertain','cancelled')),
  created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER);
CREATE INDEX IF NOT EXISTS agent_jobs_pending ON agent_jobs(state,created_at);
CREATE INDEX IF NOT EXISTS agent_jobs_parent ON agent_jobs(json_extract(trigger,'$.parentJobId'));
CREATE INDEX IF NOT EXISTS agent_jobs_owner_type_state ON agent_jobs(user_id,json_extract(trigger,'$.type'),state,finished_at);
CREATE TABLE IF NOT EXISTS tool_dispatches (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, call_id TEXT NOT NULL,
  tool TEXT NOT NULL, arguments_hash TEXT NOT NULL, state TEXT NOT NULL,
  created_at INTEGER NOT NULL, finished_at INTEGER, PRIMARY KEY(bot_id,call_id));`);

// Preserve dispatch ownership across retries with fresh provider call IDs. Legacy rows are reconciled conservatively.
if (!(db.prepare('PRAGMA table_info(tool_dispatches)').all() as { name: string }[]).some(column => column.name === 'job_id')) {
  db.exec('ALTER TABLE tool_dispatches ADD COLUMN job_id TEXT');
}
