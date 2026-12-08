-- AF-C production evidence, SQLite /data/swarm.db, read-only SELECTs only.
-- Bind :user_id to the test account. Do not select payloads, prompts, credentials,
-- connection identifiers, delivery targets, or raw tool arguments/results.
-- An empty result means no retained evidence, not successful execution.

-- 0. Account overrides. Environment overrides cannot be determined from SQLite.
SELECT flag, mode, updated_at FROM feature_overrides
WHERE user_id=:user_id ORDER BY flag;

-- (a) Configuration is intent, not execution proof.
SELECT r.id, r.bot_id, r.schedule, r.timezone, r.enabled,
       r.activation_target, r.activation_error IS NOT NULL AS activation_failed,
       r.activation_attempts, r.activation_retry_at,
       r.last_run_at, r.revision, r.discovered_through
FROM routines r JOIN bots b ON b.id=r.bot_id
WHERE b.user_id=:user_id ORDER BY r.id;

-- (a,b) Durable schedule/event admissions and actual job settlement.
SELECT e.id AS run_id, e.bot_id, e.routine_id, e.kind, e.status,
       e.occurrence_key, e.definition_rev, e.retry_of, e.hold_reason,
       e.created_at, e.started_at, e.finished_at, j.id AS job_id, j.state AS job_state
FROM routine_executions e LEFT JOIN agent_jobs j
  ON j.id=e.job_id AND j.user_id=e.user_id AND j.bot_id=e.bot_id
WHERE e.user_id=:user_id ORDER BY e.created_at DESC LIMIT 100;

SELECT routine_id, occurrence_key, scheduled_at, definition_rev, status, run_id, coalesced
FROM routine_occurrences WHERE user_id=:user_id ORDER BY scheduled_at DESC LIMIT 100;

-- Event receipt row numbers deliberately omit external delivery/subscription IDs.
SELECT e.rowid AS receipt_row, e.routine_id, e.received_at, e.job_id, j.state
FROM routine_event_receipts e JOIN routines r ON r.id=e.routine_id
JOIN bots b ON b.id=r.bot_id
LEFT JOIN agent_jobs j ON j.id=e.job_id AND j.user_id=b.user_id AND j.bot_id=b.id
WHERE b.user_id=:user_id ORDER BY e.received_at DESC LIMIT 100;

-- Scheduled check-ins create reports directly, so a missing job_id is normal.
SELECT p.enabled, p.times, p.timezone, p.last_fired, p.discovered_local,
       d.slot_key, d.slot_count, d.status, d.report_id, d.admitted_at
FROM proactivity p LEFT JOIN proactive_due_slots d ON d.user_id=p.user_id
WHERE p.user_id=:user_id ORDER BY d.created_at DESC LIMIT 100;

-- (b) Independent artifact and delivery evidence. Completed jobs are not delivery proof.
SELECT s.id AS report_id, s.bot_id, s.slot_key, s.status, s.source_count,
       s.changed_count, s.observed_at, s.artifact_id, s.delivery_id, s.delivered_at,
       d.channel, d.status AS delivery_status,
       s.last_error IS NOT NULL AS has_error
FROM coordination_synopses s LEFT JOIN artifact_deliveries d
  ON d.id=s.delivery_id AND d.user_id=s.user_id
WHERE s.user_id=:user_id ORDER BY s.seq DESC LIMIT 100;

SELECT a.id AS artifact_id, a.bot_id, a.run_id, a.job_id, a.size, a.sha256,
       d.id AS delivery_id, d.channel, d.status, d.updated_at
FROM output_artifacts a LEFT JOIN artifact_deliveries d
  ON d.artifact_id=a.id AND d.user_id=a.user_id
WHERE a.user_id=:user_id ORDER BY a.created_at DESC LIMIT 100;

SELECT r.bot_id, r.generation, r.seq, json_extract(r.body,'$.card') AS card,
       json_extract(r.body,'$.status') AS status, r.created_at
FROM rows r JOIN bots b ON b.id=r.bot_id AND b.generation=r.generation
WHERE b.user_id=:user_id AND r.kind='card'
  AND json_extract(r.body,'$.card') IN ('question','approval','connect')
  AND json_extract(r.body,'$.status')='pending'
ORDER BY r.created_at DESC LIMIT 100;

SELECT id, bot_id, cause, run_id, created_at, cleared_at FROM owner_notices
WHERE user_id=:user_id ORDER BY created_at DESC LIMIT 100;

SELECT seq, bot_id, kind, source_type, source_id, source_revision, job_id, created_at
FROM native_events WHERE user_id=:user_id ORDER BY seq DESC LIMIT 100;

SELECT id, bot_id, generation, seq, json_extract(data,'$.runId') AS job_id,
       json_extract(data,'$.tool') AS tool, json_extract(data,'$.status') AS status,
       created_at FROM activity_events
WHERE user_id=:user_id ORDER BY id DESC LIMIT 100;

-- (c) Upload sent to a conversation, followed by memory grounded in that message.
-- A sent upload alone proves storage/attachment, not extraction or learning.
SELECT u.id AS upload_id, u.bot_id, u.kind, u.status, u.size, u.sha256,
       u.message_seq, u.sent_at, m.id AS memory_id, m.status AS memory_status,
       m.target, m.evidence_kind, m.run_id, m.revision
FROM chat_uploads u
LEFT JOIN memories m ON m.bot_id=u.bot_id AND EXISTS (
  SELECT 1 FROM json_each(m.evidence) ev JOIN rows r
    ON r.bot_id=u.bot_id AND r.generation=json_extract(ev.value,'$.generation')
    AND r.seq=json_extract(ev.value,'$.seq') AND r.seq=u.message_seq
  WHERE json_extract(ev.value,'$.botId')=u.bot_id AND EXISTS (
    SELECT 1 FROM json_each(r.body,'$.attachments') a
    WHERE json_extract(a.value,'$.id')=u.id))
WHERE u.user_id=:user_id ORDER BY u.created_at DESC LIMIT 100;

-- Connected-app reads must be completed tool calls, not merely connected accounts.
SELECT r.bot_id, r.generation, r.seq, json_extract(r.body,'$.jobId') AS job_id,
       json_extract(r.body,'$.name') AS tool, json_extract(r.body,'$.status') AS status,
       r.created_at
FROM rows r JOIN bots b ON b.id=r.bot_id
WHERE b.user_id=:user_id AND r.kind='tool-call'
  AND (json_extract(r.body,'$.name') LIKE 'SWARM_APPS_%'
       OR json_extract(r.body,'$.name') LIKE 'COMPOSIO_%')
ORDER BY r.created_at DESC LIMIT 100;

SELECT m.id, m.bot_id, m.status, m.target, m.evidence_kind, m.source,
       m.revision, m.run_id, json_array_length(m.evidence) AS source_count,
       m.created_at FROM memories m JOIN bots b ON b.id=m.bot_id
WHERE b.user_id=:user_id ORDER BY m.created_at DESC LIMIT 100;

-- (d) Repeated ticks, advancing timestamps and successful subsequent runs prove watching.
SELECT routine_id, bot_id, checked_at, outcome, items, run_id
FROM routine_check_ticks WHERE user_id=:user_id ORDER BY checked_at DESC LIMIT 100;

SELECT routine_id, last_checked_at, failures, next_check_at, pending_run_id,
       cursor IS NOT NULL AS has_committed_cursor,
       pending_cursor IS NOT NULL AS has_pending_cursor
FROM routine_check_state WHERE user_id=:user_id ORDER BY last_checked_at DESC;

SELECT s.enabled, s.primary_bot_id, s.last_tick_at, s.last_review_at,
       s.last_error IS NOT NULL AS polling_failed, s.source_cursor,
       (SELECT w.status FROM coordination_wakes w WHERE w.user_id=s.user_id
        AND w.status IN ('completed','failed') ORDER BY w.updated_at DESC,w.rowid DESC LIMIT 1) AS latest_review_status
FROM coordination_supervision s WHERE s.user_id=:user_id;

SELECT id, status, job_id, source_cursor, created_at, updated_at
FROM coordination_wakes WHERE user_id=:user_id ORDER BY created_at DESC LIMIT 100;

-- Global process heartbeat, returned only for an existing selected account.
SELECT revision, started_at, heartbeat_at, stopped_at FROM boot_heartbeats
WHERE EXISTS (SELECT 1 FROM users WHERE id=:user_id);

-- (e) Explicit grant plus same-account consumer receipt for the exact source revision.
SELECT g.source_bot_id, g.bot_id AS consumer_bot_id, g.kind, g.source_id,
       u.id AS receipt_id, u.job_id, u.revision, u.actor, u.created_at
FROM knowledge_grants g LEFT JOIN knowledge_use_receipts u
  ON u.user_id=g.user_id AND u.bot_id=g.bot_id AND u.source_id=g.source_id
  AND ((g.kind='memories' AND u.kind='memory') OR (g.kind='skills' AND u.kind='skill'))
WHERE g.user_id=:user_id ORDER BY u.created_at DESC LIMIT 100;

SELECT id, from_bot_id, to_bot_id, kind, status, job_id, revision, created_at, updated_at
FROM coordination_requests WHERE user_id=:user_id ORDER BY seq DESC LIMIT 100;

SELECT id, period, source_id, source_revision, report_job_id, delivery_id, covered_at
FROM coordination_reports WHERE user_id=:user_id ORDER BY covered_at DESC LIMIT 100;

SELECT id, from_bot_id, to_bot_id, status, source_output_id, result_output_id,
       request_id, job_id, created_at, updated_at
FROM handoffs WHERE user_id=:user_id ORDER BY created_at DESC LIMIT 100;

-- (f) Effective learning switches are account defaults plus bot overrides.
SELECT b.id AS bot_id,
       COALESCE(json_extract(o.settings,'$.enabled'),json_extract(a.settings,'$.enabled'),1) AS enabled,
       COALESCE(json_extract(o.settings,'$.automaticReview'),json_extract(a.settings,'$.automaticReview'),1) AS automatic_review,
       COALESCE(json_extract(o.settings,'$.skillApproval'),json_extract(a.settings,'$.skillApproval'),0) AS skill_approval,
       COALESCE(json_extract(o.settings,'$.memoryTurnInterval'),json_extract(a.settings,'$.memoryTurnInterval'),10) AS memory_turn_interval,
       COALESCE(json_extract(o.settings,'$.skillIterationInterval'),json_extract(a.settings,'$.skillIterationInterval'),10) AS skill_iteration_interval
FROM bots b LEFT JOIN knowledge_learning_settings a ON a.user_id=b.user_id AND a.bot_id=''
LEFT JOIN knowledge_learning_settings o ON o.user_id=b.user_id AND o.bot_id=b.id
WHERE b.user_id=:user_id ORDER BY b.id;

SELECT job_id, bot_id, created_at FROM knowledge_learning_turns
WHERE user_id=:user_id ORDER BY created_at DESC LIMIT 100;

SELECT id, bot_id, job_id, parent_job_id, reason, status, review_memory, review_skills,
       iterations, usage_status, created_at, started_at, finished_at,
       error IS NOT NULL AS has_error
FROM knowledge_learning_reviews WHERE user_id=:user_id ORDER BY created_at DESC LIMIT 100;

SELECT e.id, e.bot_id, e.memory_id, e.action, e.created_at
FROM knowledge_memory_events e JOIN bots b ON b.id=e.bot_id
WHERE b.user_id=:user_id ORDER BY e.id DESC LIMIT 100;

SELECT p.id AS proposal_id, p.bot_id, p.skill_id, p.base_revision, p.status,
       p.run_id AS review_job_id, e.id AS evaluation_id, e.status AS evaluation_status,
       json_array_length(e.results) AS evaluated_cases,
       m.revision AS promoted_revision, m.actor AS promotion_actor,
       r.action AS revision_action, m.created_at AS promoted_at
FROM knowledge_skill_proposals p JOIN bots b ON b.id=p.bot_id
LEFT JOIN knowledge_skill_evaluations e ON e.proposal_id=p.id AND e.bot_id=p.bot_id
LEFT JOIN knowledge_skill_promotions m ON m.proposal_id=p.id AND m.evaluation_id=e.id
LEFT JOIN knowledge_skill_revisions r ON r.skill_id=m.skill_id AND r.revision=m.revision
WHERE b.user_id=:user_id ORDER BY p.created_at DESC LIMIT 100;

SELECT g.id, g.bot_id, g.skill_id, g.revision, g.action, g.rollback_revision, g.created_at
FROM knowledge_skill_regressions g JOIN bots b ON b.id=g.bot_id
WHERE b.user_id=:user_id ORDER BY g.created_at DESC LIMIT 100;

SELECT bot_id, version, kind, source_id, source_revision, action, run_id, occurred_at
FROM agent_evolution WHERE user_id=:user_id ORDER BY recorded_at DESC LIMIT 100;

-- (f) Completion-to-learning wiring. A newer foreground admission intentionally
-- invalidates an older epoch. A completed eligible current turn should be counted.
SELECT c.job_id, c.bot_id, c.learning_done, c.learning_failures,
       json_extract(c.payload,'$.trigger.type') AS trigger_type,
       json_extract(c.payload,'$.completion.status') AS completion_status,
       json_extract(c.payload,'$.completion.foregroundEpoch') AS completion_epoch,
       s.foreground_epoch AS current_epoch,
       t.job_id IS NOT NULL AS counted_learning_turn
FROM native_job_completions c
LEFT JOIN knowledge_learning_state s ON s.user_id=c.user_id AND s.bot_id=c.bot_id
LEFT JOIN knowledge_learning_turns t ON t.user_id=c.user_id AND t.job_id=c.job_id
WHERE c.user_id=:user_id ORDER BY c.created_at DESC LIMIT 100;

-- (b) Job outcomes and sanitized failure codes, never provider error text.
-- 'unclassified' includes pre-AF-C completions; it is not a successful result.
SELECT j.bot_id, json_extract(j.trigger,'$.type') AS trigger_type,
       json_extract(j.trigger,'$.coordinationWakeId') IS NOT NULL AS coordination_review,
       j.state, o.status AS outcome_status,
       COALESCE(json_extract(c.payload,'$.completion.failureCode'),'unclassified') AS failure_code,
       COUNT(*) AS jobs
FROM agent_jobs j
LEFT JOIN coordination_job_outcomes o ON o.job_id=j.id AND o.user_id=j.user_id
LEFT JOIN native_job_completions c ON c.job_id=j.id AND c.user_id=j.user_id
WHERE j.user_id=:user_id
GROUP BY j.bot_id, trigger_type, coordination_review, j.state, o.status, failure_code;

-- (b) Historical primary internal failure categories. These count notices,
-- not jobs, because old terminal notices do not always carry a job identifier.
SELECT CASE
 WHEN json_extract(r.body,'$.text') LIKE '%neither a reply nor an action%' THEN 'empty_cli_envelope'
 WHEN json_extract(r.body,'$.text') LIKE '%empty response%'
   OR json_extract(r.body,'$.text') LIKE '%without a reply%' THEN 'empty_reply'
 WHEN json_extract(r.body,'$.text') LIKE '%invalid Swarm response%' THEN 'invalid_cli_envelope'
 WHEN json_extract(r.body,'$.text') LIKE '%budget%'
   OR json_extract(r.body,'$.text') LIKE '%Goal is not active%' THEN 'goal_budget'
 WHEN json_extract(r.body,'$.text') LIKE '%timed out%' THEN 'timeout'
 WHEN json_extract(r.body,'$.text') LIKE '%authority changed%' THEN 'authority_changed'
 WHEN json_extract(r.body,'$.text') LIKE '%limit%' THEN 'limit'
 ELSE 'other'
END AS category, COUNT(*) AS notices
FROM rows r JOIN bots b ON b.id=r.bot_id
WHERE b.user_id=:user_id AND b.is_primary=1 AND r.kind='notice'
 AND json_extract(r.body,'$.terminal')=1
 AND json_extract(r.body,'$.audience')='internal'
GROUP BY category;

-- (b) Pre-fix supervision accidentally bound to unrelated standalone goals.
SELECT j.id AS job_id, j.state, r.status AS run_status, r.goal_id,
       g.status AS goal_status, g.max_turns, g.turns_used,
       r.parent_job_id IS NOT NULL AS explicit_continuation
FROM agent_jobs j JOIN native_workflow_runs r ON r.job_id=j.id AND r.bot_id=j.bot_id
JOIN native_goals g ON g.id=r.goal_id AND g.user_id=j.user_id
WHERE j.user_id=:user_id AND r.workflow_id IS NULL
 AND (json_extract(j.trigger,'$.coordinationWakeId') IS NOT NULL
   OR json_extract(j.trigger,'$.proactiveSlotKey') IS NOT NULL)
ORDER BY j.created_at DESC LIMIT 100;

-- (f) Pending memory corrections remain staged until approval.
SELECT id, bot_id, memory_id, base_revision, action, target, run_id, status,
       json_array_length(evidence) AS evidence_count, created_at, resolved_at
FROM knowledge_memory_changes WHERE user_id=:user_id ORDER BY created_at DESC LIMIT 100;

SELECT bot_id, foreground_epoch, memory_turns, skill_iterations, last_foreground_at,
       curator_last_at FROM knowledge_learning_state WHERE user_id=:user_id ORDER BY bot_id;

-- Fix round 1: event runs that waited on a disconnected app, and deferred automatic reviews.
SELECT e.id AS run_id, e.routine_id, e.status, e.disconnected_since, e.finished_at
FROM routine_executions e WHERE e.user_id=:user_id AND e.disconnected_since IS NOT NULL
ORDER BY e.created_at DESC LIMIT 100;

SELECT bot_id, json_extract(data,'$.reason') AS reason, COUNT(*) AS deferred, MAX(created_at) AS last_at
FROM native_events WHERE user_id=:user_id AND kind='learning.review.deferred'
GROUP BY bot_id, reason ORDER BY bot_id, reason;

SELECT COUNT(*) AS automatic_reviews_last_24h FROM knowledge_learning_reviews
WHERE user_id=:user_id AND reason='automatic' AND NOT (status='cancelled' AND started_at IS NULL)
  AND created_at > CAST(strftime('%s','now') AS INTEGER)*1000 - 86400000
HAVING COUNT(*) > 0;
