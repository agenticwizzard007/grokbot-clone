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

// A separate parked marker preserves the legacy state CHECK and all foreign keys.
for (const [name, type] of Object.entries({ parked_at: 'INTEGER', resume_count: 'INTEGER NOT NULL DEFAULT 0', resume_mode: 'TEXT' })) {
  if (!(db.prepare('PRAGMA table_info(agent_jobs)').all() as { name: string }[]).some(c => c.name === name)) db.exec(`ALTER TABLE agent_jobs ADD COLUMN ${name} ${type}`);
}
db.exec(`CREATE TABLE IF NOT EXISTS job_checkpoints (
  job_id TEXT PRIMARY KEY REFERENCES agent_jobs(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL, remaining TEXT NOT NULL, messages TEXT NOT NULL,
  updated_at INTEGER NOT NULL, report_seq INTEGER, observation TEXT);
CREATE TABLE IF NOT EXISTS job_checkpoint_steps (
  job_id TEXT NOT NULL REFERENCES agent_jobs(id) ON DELETE CASCADE,
  call_id TEXT NOT NULL, ordinal INTEGER NOT NULL, tool TEXT NOT NULL,
  args_summary TEXT NOT NULL, args_hash TEXT NOT NULL, status TEXT NOT NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER, result_summary TEXT, output TEXT, evidence TEXT,
  PRIMARY KEY(job_id,call_id));`);
// Steps at or before this ordinal ran before the latest pause (repeat-write fence on resume).
if (!(db.prepare('PRAGMA table_info(job_checkpoints)').all() as { name: string }[]).some(c => c.name === 'resume_ordinal')) {
  db.exec('ALTER TABLE job_checkpoints ADD COLUMN resume_ordinal INTEGER');
}
