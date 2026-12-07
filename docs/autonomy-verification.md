# AF-C autonomy verification

Phase 1 baseline: `5f9677b6`, inspected December 7, 2026. Report written before implementation or PR creation. Local fake-provider tests are execution evidence for this checkout, not proof that the production test account ran. No production database or live app/provider credentials were accessed.

The Phase 1 audit identified implemented autonomous execution, reporting, ingestion, sharing and learning paths, with event subscription and retry gaps described below. Phase 2 then found and fixed a real-loop version mismatch that prevented automatic learning admission, as well as those event and retry defects. Local end-to-end execution now passes; production remains unverified. Newer routine reliability features are off in the checked-in deployment. Daily check-ins require an account opt-in. General skill prose does not automatically promote without owner approval; automatic promotion is intentionally restricted to independently evaluated procedures.

## Production configuration evidence

`fly.toml` selects `SWARM_ROLE=standalone`, `NODE_ENV=production`, `/data/swarm.db`, an always-on machine, and no machine auto-stop. `deployment.ts` validates the role; `db-config.ts` adds schema, not feature switches. The other deployment roles in `deploy/docker/` describe an alternative isolated topology, not evidence that Fly uses it.

`tenant-app.ts:148` starts durable jobs, learning, coordination, delivery, routines, triggers and proactive ticks unless `SWARM_NO_SCHEDULER=1`. That switch is absent from `fly.toml` and `deploy/`, so the repository production configuration starts them. Live environment overrides are not available in this audit.

Feature resolution in `lib/flags.ts` is account `feature_overrides`, then `SWARM_FLAG_<UPPERCASE_NAME>`, then the code default. None of the following feature environment variables are configured in `fly.toml` or `deploy/`. Therefore the repository defaults below apply unless production has a live environment or account override. SQLite alone cannot prove a process environment setting.

| Switch | Repository production default | Effect |
| --- | --- | --- |
| `routine_occurrences` | off | Croner still runs schedules. Durable missed-slot discovery and catch-up require on. |
| `routine_overlap`, `dst_unified` | off | New overlap policies and unified DST behavior require on. Base active-run uniqueness still applies. |
| `routine_recovery` | off | Cause-specific holds, bounded retries, failure notices and automatic failure-streak pauses require on. Base crash outcomes are unknown and are not replayed. |
| `routine_checks` | off | Deterministic page/feed/app/routine watching before a model turn requires on and configured check sources. Ordinary scheduled model turns still run. |
| `routine_followups` | off | Follow-up scheduling and saved routine notes also require `routine_occurrences=on`. |
| `routine_strip`, `routine_quiet`, `routine_test_run` | off | Enriched history/status strip, quiet-result filtering, and outbound draft test mode. Base run/artifact records remain available. |
| `limit_schedules`, `plan_limit_hold`, `bot_waits`, `turn_retry`, `stop_gates`, `job_notify` | off | Additional limit, wait, retry, stop and computer-job notification behavior. Not required for basic cron or event admission. |
| `native_notifications`, `remote_push` | off | Device notification delivery, not the existence of needs-you cards. |
| `boot` | on | Process boot record and heartbeat. |
| `HANDOFFS_DISABLED` | unset | Handoffs enabled by default, with per-account `handoff_user_settings` and explicit link/loop policy. |
| `proactivity.enabled` | false for new accounts | Daily report/check-in schedules need opt-in. Default time is 09:00 in the account timezone. |
| `coordination_supervision.enabled` | true when initialized | Primary coordinator reviews changes, with busy/decision gates, a one-minute minimum gap and eight reviews/hour. |
| Learning settings | enabled, automaticReview, memoryReview, skillReview and curatorEnabled true | Account defaults and per-bot overrides. Ten eligible turns or tool iterations trigger review. `skillApproval=false` does not bypass independent evaluation. |

Connected app delivery additionally needs the configured Composio service (`env.composioEnabled`), a working connection and a provider subscription. Standalone checks credential presence; tenant checks gateway configuration. This audit neither printed nor inspected credential values, and cannot confirm live readiness. Model execution needs a usable account model route. Finished setup, budgets, pending decisions and migration holds are intentional admission gates.

Default routine limits are 15 minutes between scheduled runs, 60 seconds between event batches, 100 runs/account/24 hours, 10 active routines/bot, 25/account and a pause after 30 days without user activity. `ROUTINE_*` environment settings control these. The idle watcher suspends computers, not the always-on server scheduler; Fly config uses a three-minute computer idle window.

## Capability map

| Item | Code path and behavior | Gates | Durable evidence and useful log markers |
| --- | --- | --- | --- |
| (a) Run independently | `routines.ts` init/schedule/run/scan, `trigger-events.ts` retain/drain, `triggers.ts` init/reconcile/subscription, `trigger-subscription.ts` readiness, `proactive.ts` tick/fireCheckin, `agent/loop.ts` enqueue and settlement. Standalone uses realtime subscriptions; tenant webhook inbox delivery calls the same retention path. | Scheduler master switch, enabled routine, model route, limits. Occurrence/recovery flags as above. Check-ins opt-in. | `routine_executions` linked to `agent_jobs`; `routine_occurrences` when enabled; `routine_event_receipts.job_id`; `proactive_due_slots.report_id`. `[routines] scheduled`, `[routines] skipped`, `[triggers] realtime subscription active`, `[proactive]` errors. A startup line alone is not success. |
| (b) Report state | `deliverables/runs.ts`, artifacts/delivery/approval/saved-files modules; `routines/strip.ts`, quiet/followups; `coordination/state.ts`, records/reports; `activity/events.ts`; existing needs-you routes project cards/notices. Reports distinguish execution, acceptance and delivery. | Basic records and reports have no feature flag. Strip/quiet/native notifications are optional. External delivery requires destination authorization. | `agent_jobs`, `routine_executions`, current-generation pending cards in `rows`, `owner_notices`, `activity_events`, `native_events`, `output_artifacts`, `artifact_deliveries` and attempts; `coordination_synopses`, sources/pages/cursors and `coordination_reports`. `[activity] could not record`, `[deliverables]`, `[synopsis]` diagnose failures. Library delivery proves availability, not that a human read it. |
| (c) Ingest | `uploads/routes.ts`, store/model-input/extract; `agent/loop.ts` withAttachments; connected app read tools; `agent/knowledge-tools.ts`, learning-tools; `knowledge/memory.ts` and sessions validate evidence; `agent/memory.ts` consolidation. Uploads become model context, sourced facts are saved through knowledge tools. | Upload ownership/type/quota, connection/model availability, evidence validation. Durable user preferences require human evidence. Tool observations target environment memory. No automatic promise that every uploaded byte becomes a fact. | `chat_uploads` sent/message linkage; corresponding source `rows`; successful app tool rows/activity; `memories.evidence`, `run_id`, target/status and `knowledge_memory_events`. Consolidation also has `memory_jobs` and `knowledge_memory_reviews`. There is no universal ingestion-success log, inspect source and resulting memory together. |
| (d) Keep watching | `proactive.ts` minute tick scans occurrences, waits/recovery and reports; `routines/checks.ts` checks page/feed/app_new/routine_runs with cursors; `triggers.ts` delivery drain; `coordination/index.ts` 15-second supervision; `idle.ts` only computer hibernation. | Scheduler enabled. Watch checks require `routine_checks=on` plus sources. Desired enabled event subscription. Account check-in/coordination settings. | Advancing `routine_check_ticks`, `routine_check_state`, `coordination_supervision.last_tick_at`, `coordination_wakes`, report slots and `boot_heartbeats`. Multiple timestamps prove repetition; one heartbeat does not prove a connected app was read. `[routines] occurrences/recovery`, `[coordination]`, `[idle]` distinguish subsystems. |
| (e) Share knowledge | `knowledge/access.ts` canRead/setGrants/recordRead; memory/skills authorized reads; `agent/learning.ts` learningContext; `coordination/requests.ts`, sources/records/exchanges/reports; `handoffs/` persisted outputs, packets, links, loops and reconciliation. | Same account, explicit private/project/account scope; project grants; setup and decision gates for recipients. Handoff settings and bounded loops. Background learning cannot expand scope. | `knowledge_grants` joined to `knowledge_use_receipts` for the receiving bot and exact revision/job; `native_context_receipts`; `coordination_requests`, admissions/outcomes, source-read cursors, reports; `handoffs`, `run_outputs`, `handoff_events`, `loop_steps` and verdicts. A grant alone does not prove use. `[handoff] reconciliation deferred for recovery` indicates incomplete work. |
| (f) Improve | `agent/learning.ts` completion callback, durable review queue and two-second runtime; `knowledge/settings.ts`, memory/curator/evolution/evaluation/skills/sessions/access; existing knowledge/learning routes. Foreground work preempts background review. | Eligible completed turns, learning switches, budgets, evidence/settings/generation fences. Routine, check-in, workflow, helper and review turns are excluded from automatic review counting by policy. Explicit refine is available. | `knowledge_learning_turns/state/reviews`; memory changes/events; skill proposals/revisions/evaluations/promotions/regressions and `agent_evolution`; model use receipts. `native_events` kinds `learning.review.*`, `knowledge.memory.*`, `knowledge.skill.*`. `[learning] sweep failed` and curator errors diagnose failures. |

Automatic skill promotion supports the bounded `references/procedure.json` decision-table evaluator, an owner-maintained standing policy, at least five independent frozen cases, a corrected trigger and preserved baseline/out-of-scope/failure behavior. Arbitrary prose/scripts and new packages stay pending for owner review. Regression rechecks use the current owner fixtures through the existing recheck operation, with rollback or suspension evidence. They do not infer real-world quality from a model claiming success. Curator maintenance defaults to weekly, after two idle hours; stale/archive thresholds are 14/30 days, and model consolidation is off by default.

## Bugs and qualification gaps at the Phase 1 boundary

1. Event delivery cannot recover autonomously after subscription errors. `failActiveSubscriptions()` persists `enabled=0, activation_target=1`, but only startup or manual toggles reconcile this intent. The one-second timer drains events only. `refreshTriggerSubscription()` checks enabled rows only, so restoring app configuration does not restore failed desired subscriptions.
2. Delivered events can disappear during activation/reconnection. Retention selects only `enabled=1`, although provider callbacks can arrive between subscription readiness/provider enable and the final local enabled commit. Conversely, a failed pause leaves `enabled=1, activation_target=0`, and both retention and drain ignore the pause intent.
3. Routine recovery loses admitted input. `admitHeld()` reconstructs the prompt from the routine definition, discarding the original event batch or fenced watch findings. This also replaces the prompt of an already admitted revision after an edit. In addition, a check-driven run releases its pending cursor when the original run fails even if a retry is created; the retry can handle a finding that the next scheduled check offers again.
4. Failure-streak auto-pause calls an async event unscheduler inside a synchronous try/catch. A provider pause rejection escapes as an unhandled promise rejection and can terminate the server. The persisted disabled state should remain recoverable without crashing other agents.
5. Baseline migration-hold tests fail with `Legacy ownership mapping is missing: boot_heartbeats`. This is in the export/migration ownership mapping boundary. It is reported for the parallel builder; AF-C does not change export/import or migration mapping code. It prevents a clean broad migration qualification, not ordinary non-held account execution.
6. Live production account settings, runtime environment overrides, model readiness and real connector delivery remain unverified. The coordinator must run the read-only evidence queries on the test account and compare timestamps before/after exercising it. The checked-in configuration alone does not establish that the account has schedules, grants or promotion policies.

## Exact production SQL

Run from a trusted checkout containing [autonomy-verification.sql](autonomy-verification.sql). Replace the placeholder with the test account ID; no secrets or connection IDs are required:

```sh
sqlite3 -readonly /data/swarm.db <<'SQL'
.bail on
.headers on
.mode column
.parameter init
.parameter set :user_id 'REPLACE_WITH_TEST_USER_ID'
PRAGMA query_only=ON;
.read docs/autonomy-verification.sql
SQL
```

The SQL file contains the exact queries for (a) through (f), using one bound owner ID and selecting status/provenance metadata rather than raw content. Account overrides are shown separately because SQLite cannot read the server environment. The heartbeat is explicitly process-global. Rows without completion, a matching use receipt, or a passing evaluation/promotion chain are incomplete evidence. An empty result is not a pass. Run watching queries twice across the expected interval. Scheduled synopses do not require an agent job; the artifact and delivery rows are the proof.

## Phase 1 test commands and results

```sh
node --import tsx --test --test-concurrency=1 tests/routine-events.test.mts tests/routine-events-runtime.test.mts tests/routine-activation.test.mts tests/routine-occurrences.test.mts tests/routine-recovery.test.mts tests/routine-recovery-loop.test.mts tests/routine-checks.test.mts tests/native-synopsis.test.mts tests/native-knowledge-ingestion.test.mts tests/native-learning-lifecycle.test.mts tests/native-learning-promotion.test.mts tests/native-coordination-lifecycle.test.mts
```

206 tests, 204 passed, 2 failed, 67.1 seconds. Both failures are the `boot_heartbeats` migration mapping issue in ingestion and learning lifecycle tests.

```sh
node --import tsx --test --test-concurrency=1 tests/native-knowledge.test.mts tests/agent-evolution.test.mts tests/native-learning-coverage.test.mts tests/native-coordination.test.mts tests/native-coordination-boundaries.test.mts tests/native-events.test.mts tests/native-deliverables.test.mts tests/native-delivery-reliability.test.mts tests/routine-followups.test.mts tests/handoffs/server-api.test.mts tests/handoffs/server-loops.test.mts tests/handoffs/server-recovery.test.mts
```

168 tests, 163 passed, 5 failed, 52.8 seconds. All five failures are the same migration mapping issue in evolution, coordination, deliverables, events and knowledge startup. Total: 374 tests, 367 passed, 7 failed. The event/retry gaps above are code-read findings not covered by those baseline tests; Phase 2 adds reproductions and regression tests.

## Coordinator flag actions

No Fly config or secrets are changed by AF-C. To qualify the enhanced unattended path for the test account, enable `routine_occurrences`, `routine_checks`, `routine_recovery` and optionally `routine_strip` through the existing account override mechanism or corresponding `SWARM_FLAG_*` environment variables. Enable `routine_followups` together with occurrences only if follow-up behavior is desired. Enable account check-ins and configure times/sources, active workers, model access, explicit sharing and a standing promotion policy. Base cron, event delivery, coordination, memory and learning do not need a new feature flag. The proposed fixes apply to event delivery directly and to recovery when its existing flag is on.

## Phase 2 implementation and additional finding

The real-loop integration test found a fifth functional defect after the Phase 1 report: `agent/loop.ts` captured `foregroundEpoch` before `beforeForegroundTurn()` advanced it. `onLearningTurn()` then rejected every otherwise eligible real turn as stale, so unit tests of the review engine passed while automatic review admission did not work. The fence now returns its epoch from the same transaction and the loop retains that value for completion. It is not sampled at completion, so a later foreground admission still invalidates older work. The SQL appendix includes completion, epoch and learning-counter evidence to diagnose this boundary.

The implementation also repairs the four Phase 1 defects:

1. A minute timer retries up to 50 pending event activation intents per pass, rotating past persistent failures. It skips in-flight owner changes, other tenants and held accounts. Restoring app configuration includes desired disabled subscriptions. Only idempotent toggles/subscriptions are retried, never trigger creation.
2. Event retention honors desired activation, including the provider-to-local-commit window. Requested pauses block retention and admission while provider disable retries. Previously retained events remain available if the owner enables the routine again.
3. Held/retry admission reads the original owned durable job prompt, preserving event batches, watch findings and admitted definitions. Safe retry creation transfers the pending watch cursor atomically. Success commits it; failure or cancellation releases it. A retry waits through a subscription outage when activation is still desired, while an owner pause cancels it. Existing write-dispatch guards still prohibit unsafe replay.
4. Failure-streak event pauses persist disabled/desired-pause state and consume async provider rejection. The periodic reconciler can finish the provider pause later.

`tests/autonomy-lifecycle.test.mts` runs two bots in one account through the production occurrence scanner at the exact cron slot, event receipt/drain, scheduled synopsis with artifact/library delivery, conversational check-in, authenticated multipart upload and model extraction, sourced memory creation, explicit project grant and consumer use receipt, and an eligible turn followed by the actual learning runtime. The review reads the skill, proposes a revision, passes five independent frozen cases and automatically promotes revision 2. It asserts durable records, deduplication, source provenance, activity/native events and cross-account denial. A second real-loop case proves that a later foreground admission invalidates only the older learning completion. All model traffic goes to a local fake Responses endpoint; external network requests are refused.

The same test prepares and executes every SQL statement in the appendix against the populated database, verifies each is read-only, and checks missing/foreign account isolation. These are local execution results. Production flags, account settings and live connector delivery still require coordinator verification. No production flag, credential, auth code, Flow code or export/import code was changed.

## Phase 2 final validation

All commands ran in the isolated `sprint-af-c-autonomy` worktree. No web tests were edited.

```sh
npm run typecheck
npm run build -w web
node --import tsx --test --test-concurrency=1 tests/autonomy-lifecycle.test.mts tests/routine-activation.test.mts tests/routine-events.test.mts tests/routine-events-runtime.test.mts tests/routine-recovery.test.mts tests/routine-recovery-loop.test.mts tests/routine-occurrences.test.mts tests/routine-checks.test.mts
```

Typecheck passed for server and web. Web build passed. The focused server suite passed 91/91 tests, including both real-loop lifecycle cases and all 32 read-only SQL statements. The focused run took 47.9 seconds.

```sh
node --import tsx --test --test-concurrency=1 tests/autonomy-lifecycle.test.mts tests/routine-events.test.mts tests/routine-events-runtime.test.mts tests/routine-activation.test.mts tests/routine-occurrences.test.mts tests/routine-recovery.test.mts tests/routine-recovery-loop.test.mts tests/routine-checks.test.mts tests/native-synopsis.test.mts tests/native-knowledge-ingestion.test.mts tests/native-learning-lifecycle.test.mts tests/native-learning-promotion.test.mts tests/native-coordination-lifecycle.test.mts tests/native-knowledge.test.mts tests/agent-evolution.test.mts tests/native-learning-coverage.test.mts tests/native-coordination.test.mts tests/native-coordination-boundaries.test.mts tests/native-events.test.mts tests/native-deliverables.test.mts tests/native-delivery-reliability.test.mts tests/routine-followups.test.mts tests/handoffs/server-api.test.mts tests/handoffs/server-loops.test.mts tests/handoffs/server-recovery.test.mts
```

Broad server verification: 390 tests, 383 passed, seven failed, 125.0 seconds. All seven failures reproduce the Phase 1 `Legacy ownership mapping is missing: boot_heartbeats` issue in the excluded migration/export boundary. No new failures were introduced. The affected cases are migration holds in evolution, coordination, deliverables, native events, ingestion, knowledge startup and learning runtime. The migration/export builder must repair that mapping before claiming full migration qualification.

Production verification is outstanding because this work did not access production runtime environment, the test-account database, or real provider delivery. The coordinator can use the flag instructions above and the 32 queries in the SQL appendix to verify that account after deployment. Enhanced occurrence scanning, deterministic watch checks and safe routine recovery remain off by default until the coordinator enables their existing flags. Scheduled check-ins still require account opt-in; automatic skill promotion still requires an owner-maintained standing policy and passing independent evaluation.
