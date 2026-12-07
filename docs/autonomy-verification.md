# AF-C autonomy verification

Phase 1 baseline: `5f9677b6`, inspected December 7, 2026. Report written before implementation or PR creation. Local fake-provider tests are execution evidence for this checkout, not proof that the production test account ran. No production database or live app/provider credentials were accessed.

The audit found implemented autonomy paths with broken automatic learning admission, event recovery gaps, routine learning excluded by policy, and daily reports disabled when no preference row existed. AF-C repairs these paths, isolates supervision from unrelated goal budgets, and keeps failed coordination reviews visibly degraded. Tests run both direct models and Codex/Claude CLI adapters through the real server loop. General skill prose still needs owner approval; automatic promotion remains restricted to independently evaluated procedures.

## Production configuration evidence

`fly.toml` selects `SWARM_ROLE=standalone`, `NODE_ENV=production`, `/data/swarm.db`, an always-on machine, and no machine auto-stop. `deployment.ts` validates the role; `db-config.ts` adds schema, not feature switches. The other deployment roles in `deploy/docker/` describe an alternative isolated topology, not evidence that Fly uses it.

`tenant-app.ts:148` starts durable jobs, learning, coordination, delivery, routines, triggers and proactive ticks unless `SWARM_NO_SCHEDULER=1`. That switch is absent from `fly.toml` and `deploy/`, so the repository production configuration starts them. The coordinator confirmed production routine flags are enabled through Fly secrets since 2026-12-06 13:05Z, and live `routine_occurrences` rows exist. This audit did not read secrets or production directly.

Feature resolution in `lib/flags.ts` is account `feature_overrides`, then `SWARM_FLAG_<UPPERCASE_NAME>`, then the code default. The feature environment variables below are absent from `fly.toml` and `deploy/`, but that does not establish their live values. Production routine flags are enabled according to the coordinator. The table documents code defaults and effects, not a claim that production uses those defaults. SQLite alone cannot inspect the server process environment. The coordinator confirmed all routine `SWARM_FLAG_*` switches are on. Effective values of unrelated optional switches were not supplied.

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
| `proactive_default_checkins` (new flag, default off) and `proactivity.enabled` | off: an absent row means disabled, as before. on: AF-C initializes missing preferences after primary activation | Daily in-app report at 09:00 in the account zone, else the zone of the owner's scheduled routines, else UTC. Saved opt-outs/custom times survive. Owner sign-off decides whether production turns the flag on. |
| `coordination_supervision.enabled` | true when initialized | Primary coordinator reviews changes, with busy/decision gates, a one-minute minimum gap and eight reviews/hour. |
| Learning settings | enabled, automaticReview, memoryReview, skillReview and curatorEnabled true | Account defaults and per-bot overrides. Ten eligible turns or tool iterations trigger review. Automatic reviews are limited to one per bot per hour and 12 per account per rolling day (`LEARNING_REVIEW_COOLDOWN_MINUTES`, `LEARNING_REVIEW_DAILY_CAP`), and to one running at a time per account on CLI plans. A configured `auxiliaryModel` routes the review. `skillApproval=false` does not bypass independent evaluation. |

Connected app delivery additionally needs the configured Composio service (`env.composioEnabled`), a working connection and a provider subscription. Standalone checks credential presence; tenant checks gateway configuration. This audit neither printed nor inspected credential values, and cannot confirm live readiness. Model execution needs a usable account model route. Finished setup, budgets, pending decisions and migration holds are intentional admission gates.

Default routine limits are 15 minutes between scheduled runs, 60 seconds between event batches, 100 runs/account/24 hours, 10 active routines/bot, 25/account and a pause after 30 days without user activity. `ROUTINE_*` environment settings control these. The idle watcher suspends computers, not the always-on server scheduler; Fly config uses a three-minute computer idle window.

## Capability map

| Item | Code path and behavior | Gates | Durable evidence and useful log markers |
| --- | --- | --- | --- |
| (a) Run independently | `routines.ts` init/schedule/run/scan, `trigger-events.ts` retain/drain, `triggers.ts` init/reconcile/subscription, `trigger-subscription.ts` readiness, `proactive.ts` tick/fireCheckin, `agent/loop.ts` enqueue and settlement. Standalone uses realtime subscriptions; tenant webhook inbox delivery calls the same retention path. | Scheduler master switch, enabled routine, model route, limits. Occurrence/recovery flags as above. With `proactive_default_checkins=on`, AF-C initializes daily reports for an active primary when no preference exists. | `routine_executions` linked to `agent_jobs`; `routine_occurrences` when enabled; `routine_event_receipts.job_id`; `proactive_due_slots.report_id`. `[routines] scheduled`, `[routines] skipped`, `[triggers] realtime subscription active`, `[proactive]` errors. A startup line alone is not success. |
| (b) Report state | `deliverables/runs.ts`, artifacts/delivery/approval/saved-files modules; `routines/strip.ts`, quiet/followups; `coordination/state.ts`, records/reports; `activity/events.ts`; existing needs-you routes project cards/notices. Reports distinguish execution, acceptance and delivery. | Basic records and reports have no feature flag. Strip/quiet/native notifications are optional. External delivery requires destination authorization. | `agent_jobs`, `routine_executions`, current-generation pending cards in `rows`, `owner_notices`, `activity_events`, `native_events`, `output_artifacts`, `artifact_deliveries` and attempts; `coordination_synopses`, sources/pages/cursors and `coordination_reports`. `[activity] could not record`, `[deliverables]`, `[synopsis]` diagnose failures. Library delivery proves availability, not that a human read it. |
| (c) Ingest | `uploads/routes.ts`, store/model-input/extract; `agent/loop.ts` withAttachments; connected app read tools; `agent/knowledge-tools.ts`, learning-tools; `knowledge/memory.ts` and sessions validate evidence; `agent/memory.ts` consolidation. Uploads become model context, sourced facts are saved through knowledge tools. | Upload ownership/type/quota, connection/model availability, evidence validation. Durable user preferences require human evidence. Tool observations target environment memory. No automatic promise that every uploaded byte becomes a fact. | `chat_uploads` sent/message linkage; corresponding source `rows`; successful app tool rows/activity; `memories.evidence`, `run_id`, target/status and `knowledge_memory_events`. Consolidation also has `memory_jobs` and `knowledge_memory_reviews`. There is no universal ingestion-success log, inspect source and resulting memory together. |
| (d) Keep watching | `proactive.ts` minute tick scans occurrences, waits/recovery and reports; `routines/checks.ts` checks page/feed/app_new/routine_runs with cursors; `triggers.ts` delivery drain; `coordination/index.ts` 15-second supervision; `idle.ts` only computer hibernation. | Scheduler enabled. Watch checks require `routine_checks=on` plus sources. Desired enabled event subscription. Account check-in/coordination settings. | Advancing `routine_check_ticks`, `routine_check_state`, `coordination_supervision.last_tick_at`, `coordination_wakes`, report slots and `boot_heartbeats`. Multiple timestamps prove repetition; one heartbeat does not prove a connected app was read. `[routines] occurrences/recovery`, `[coordination]`, `[idle]` distinguish subsystems. |
| (e) Share knowledge | `knowledge/access.ts` canRead/setGrants/recordRead; memory/skills authorized reads; `agent/learning.ts` learningContext; `coordination/requests.ts`, sources/records/exchanges/reports; `handoffs/` persisted outputs, packets, links, loops and reconciliation. | Same account, explicit private/project/account scope; project grants; setup and decision gates for recipients. Handoff settings and bounded loops. Background learning cannot expand scope. | `knowledge_grants` joined to `knowledge_use_receipts` for the receiving bot and exact revision/job; `native_context_receipts`; `coordination_requests`, admissions/outcomes, source-read cursors, reports; `handoffs`, `run_outputs`, `handoff_events`, `loop_steps` and verdicts. A grant alone does not prove use. `[handoff] reconciliation deferred for recovery` indicates incomplete work. |
| (f) Improve | `agent/learning.ts` completion callback, durable review queue and two-second runtime; `knowledge/settings.ts`, memory/curator/evolution/evaluation/skills/sessions/access; existing knowledge/learning routes. Foreground work preempts background review. | Eligible completed turns, learning switches, budgets, evidence/settings/generation fences. AF-C counts completed user and routine turns. Coordination, check-in, workflow, helper and review turns remain excluded to prevent recursive learning. Explicit refine is available. | `knowledge_learning_turns/state/reviews`; memory changes/events; skill proposals/revisions/evaluations/promotions/regressions and `agent_evolution`; model use receipts. `native_events` kinds `learning.review.*`, `knowledge.memory.*`, `knowledge.skill.*`. `[learning] sweep failed` and curator errors diagnose failures. |

Automatic skill promotion supports the bounded `references/procedure.json` decision-table evaluator, an owner-maintained standing policy, at least five independent frozen cases, a corrected trigger and preserved baseline/out-of-scope/failure behavior. Arbitrary prose/scripts and new packages stay pending for owner review. Regression rechecks use the current owner fixtures through the existing recheck operation, with rollback or suspension evidence. They do not infer real-world quality from a model claiming success. Curator maintenance defaults to weekly, after two idle hours; stale/archive thresholds are 14/30 days, and model consolidation is off by default.

## Bugs and qualification gaps at the Phase 1 boundary

1. Event delivery cannot recover autonomously after subscription errors. `failActiveSubscriptions()` persists `enabled=0, activation_target=1`, but only startup or manual toggles reconcile this intent. The one-second timer drains events only. `refreshTriggerSubscription()` checks enabled rows only, so restoring app configuration does not restore failed desired subscriptions.
2. Delivered events can disappear during activation/reconnection. Retention selects only `enabled=1`, although provider callbacks can arrive between subscription readiness/provider enable and the final local enabled commit. Conversely, a failed pause leaves `enabled=1, activation_target=0`, and both retention and drain ignore the pause intent.
3. Routine recovery loses admitted input. `admitHeld()` reconstructs the prompt from the routine definition, discarding the original event batch or fenced watch findings. This also replaces the prompt of an already admitted revision after an edit. In addition, a check-driven run releases its pending cursor when the original run fails even if a retry is created; the retry can handle a finding that the next scheduled check offers again.
4. Failure-streak auto-pause calls an async event unscheduler inside a synchronous try/catch. A provider pause rejection escapes as an unhandled promise rejection and can terminate the server. The persisted disabled state should remain recoverable without crashing other agents.
5. Baseline migration-hold tests fail with `Legacy ownership mapping is missing: boot_heartbeats`. This is in the export/migration ownership mapping boundary. It is reported for the parallel builder; AF-C does not change export/import or migration mapping code. It prevents a clean broad migration qualification, not ordinary non-held account execution.
6. At the Phase 1 boundary, live settings and environment overrides were unknown. Subsequent coordinator evidence below confirms routine flags are enabled and reveals zero learning, check-in and grant rows. Real connector delivery and post-fix production behavior still require validation. Checked-in configuration alone is not evidence of effective live flags.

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

## Confirmed production baseline and coordinator actions

The coordinator reports routine flags enabled through Fly secrets since 2026-12-06 13:05Z and retained `routine_occurrences` rows. No production flag change is required for the fixes in this PR. Keep those existing routine flags enabled. `routine_checks` additionally needs configured sources, event routines need an enabled provider subscription, and cross-bot project sharing needs explicit grants. These are separate from enabling the runtime.

The live test-account baseline supplied by the coordinator was: 482 agent jobs; zero learning turns, reviews, skill proposals, memory changes, learning settings, knowledge grants, proactivity and event receipts; one memory; six use receipts; seven routine executions. The later job breakdown was Quinn primary: 374 system uncertain, 22 system completed, 18 user completed, five bot completed; QA Test Bot: 41 user completed, three routine completed, three resume; Brand Banner Studio: two user completed. Coordination had 528 wakes and 404 job outcomes. These are coordinator observations, not queries run by AF-C. The snapshots need not share the same capture time.

No learning-settings row means default-on learning, not opt-out. No proactivity row previously meant disabled. Six use receipts do not prove cross-bot sharing: a bot's own private memory/skill reads can produce receipts. No grant means no evidence of explicit project sharing, and AF-C does not silently broaden access. There is no successful connected-app event-ingestion evidence in a zero-receipt baseline.

After deployment, compare the SQL before and after ten completed ordinary chat turns on one active bot, then ten scheduled routine turns. Reviews are bounded at 16 iterations and 32,000 input tokens, source-grounded, and preempted by foreground work. New sourced memory may be saved automatically; replacements/removals remain staged for review. Existing learning opt-outs remain effective. No historical chats are replayed or backfilled. Skill promotion still needs a standing owner policy and independent cases.

With `proactive_default_checkins=on`, an active primary with no saved check-in preference gets a daily in-app report automatically. With the flag off (the coded default), check-ins stay opt-in. Initialization starts at the current minute, so there is no historical catch-up burst. Verify `proactivity`, the next `proactive_due_slots` row, `coordination_synopses`, artifact and delivered library receipt. Existing explicit off stays off. The scheduled report needs no model call or external message.

## Phase 2 implementation and additional finding

The real-loop integration test found a fifth functional defect after the Phase 1 report: `agent/loop.ts` captured `foregroundEpoch` before `beforeForegroundTurn()` advanced it. `onLearningTurn()` then rejected every otherwise eligible real turn as stale, so unit tests of the review engine passed while automatic review admission did not work. The fence now returns its epoch from the same transaction and the loop retains that value for completion. It is not sampled at completion, so a later foreground admission still invalidates older work. The SQL appendix includes completion, epoch and learning-counter evidence to diagnose this boundary.

The implementation also repairs the four Phase 1 defects:

1. A minute timer retries up to 50 pending event activation intents per pass, rotating past persistent failures. It skips in-flight owner changes, other tenants and held accounts. Restoring app configuration includes desired disabled subscriptions. Only idempotent toggles/subscriptions are retried, never trigger creation.
2. Event retention honors desired activation, including the provider-to-local-commit window. Requested pauses block retention and admission while provider disable retries. Previously retained events remain available if the owner enables the routine again.
3. Held/retry admission reads the original owned durable job prompt, preserving event batches, watch findings and admitted definitions. Safe retry creation transfers the pending watch cursor atomically. Success commits it; failure or cancellation releases it. A retry waits through a subscription outage when activation is still desired, while an owner pause cancels it. Existing write-dispatch guards still prohibit unsafe replay.
4. Failure-streak event pauses persist disabled/desired-pause state and consume async provider rejection. The periodic reconciler can finish the provider pause later.
5. Fix round 1: the reconciler reads at most 50 due rows in SQL (index `routines_activation_retry`). Each routine backs off 1, 2, 4 ... minutes up to one hour and, after 12 failed attempts, stops with `enabled=0`, no pending target and the error "Could not reconnect <App>. Reconnect it, then turn the routine on." Rows with no provider trigger (for example imported routines) settle once: a pause completes, an enable shows "This routine is not connected to an app event. Set it up again to turn it on." An owner toggle starts a fresh retry budget. A run held while its subscription is disconnected is cancelled after 24 hours with a clear history note and its watch cursor released.

`tests/autonomy-lifecycle.test.mts` runs two bots in one account through the production occurrence scanner at the exact cron slot, event receipt/drain, scheduled synopsis with artifact/library delivery, conversational check-in, authenticated multipart upload and model extraction, sourced memory creation, explicit project grant and consumer use receipt, and an eligible turn followed by the actual learning runtime. The review reads the skill, proposes a revision, passes five independent frozen cases and automatically promotes revision 2. It asserts durable records, deduplication, source provenance, activity/native events and cross-account denial. A second real-loop case proves that a later foreground admission invalidates only the older learning completion. All model traffic goes to a local fake Responses endpoint; external network requests are refused.

The same test prepares and executes every SQL statement in the appendix against the populated database, verifies each is read-only, and checks missing/foreign account isolation. These are local execution results. Live flags are reported above; post-fix account execution and real connector delivery still require coordinator verification. No production flag, credential, auth code, Flow code or export/import code was changed.

## CLI learning and primary coordination follow-up

CLI execution does reach the same completion hook. `agent/loop.ts` calls `lib/llm.ts::llmClient`, which selects `cli/responses.ts` and the bridge/hosted transport. The adapter returns to the same loop, which writes `native_job_completions`; `dispatchJobCompletions()` invokes `onLearningTurn()`. Adding a second callback inside CLI code would double-count work. The pre-increment foreground epoch affected both direct and CLI completions. Together with the explicit routine exclusion, it explains why the working review unit tests did not produce learning rows after real chat and routine execution.

`tests/autonomy-cli.test.mts` exercises the real Responses adapter and native MCP callback path over a fake local WebSocket bridge for both Codex and Claude. Each provider has no settings row. Ten user turns create ten learning-turn rows and a queued review. The actual runtime saves a sourced preference and stages a changed project fact, preserving the original pending approval. Ten routine turns create ten more rows, but the one-hour per-bot cooldown defers the second review (a `learning.review.deferred` native event). The first turn after the cooldown queues it and the runtime completes it. Coordination remains excluded from learning.

Primary system jobs originate in `coordination/supervision.ts::reviewCoordination()`. `agent/jobs.ts::finishJob(false)` labels any failed turn uncertain, including provider/envelope failures and pre-turn gate errors; restart recovery also preserves uncertain execution. The aggregate 374 is not enough to distinguish those causes. A valid MCP `stay_silent` already settles correctly on both providers, and the integration test proves completed job, wake and no learning recursion. Invalid empty responses remain failed. AF-C records only bounded `failureCode` categories in the completion payload for future diagnosis. The SQL appendix also groups historical internal notices into fixed categories without returning message content.

Two additional defects were reproduced and fixed:

1. `workflowPreTurn()` implicitly adopted coordination/check-in turns into any active standalone goal on the primary. This spent unrelated goal turns, could fail supervision on an exhausted budget, and changed goal counters included in the wake fingerprint. Supervision now skips implicit adoption, while explicit workflow/goal bindings and inherited continuation budgets still apply. Regression tests failed before the fix; CLI tests prove goal counters and the operational fingerprint remain unchanged.
2. A successful polling heartbeat cleared `coordination_supervision.last_error`, and `teamState()` then reported healthy even when the latest review had failed. Health now remains degraded until a later review completes. Both CLI tests cover failure, another tick without retry churn, and successful recovery. A dropped bridge connection during a live review must retain an uncertain job and failed wake.

Repository history identifies a separate historical wake loop. Before `816095e6` (2026-12-06 23:07Z), `sourceReviewAttempt` counted failed as well as completed reviews while human sources remained pending. A failed review therefore changed its own wake fingerprint and could enqueue another attempt, subject to the existing hourly cap. The old prompt only said that no user message was required, and `stay_silent` was absent from the initial core tool manifest. That commit, already in this PR's base, counts only successful paging reviews, explicitly requests `stay_silent`, and exposes the tool directly. The CLI tests verify those fixes together with AF-C's changes. Confirm the production deployed revision before attributing old rows to current behavior.

The goal-binding defect is a verified possible source of failed primary jobs, not proven attribution of all 374 historical rows. Production category counts and the SQL join from coordination jobs to goal runs are still needed to establish that split. AF-C does not rewrite uncertain history as success or replay possibly executed actions.

## Initial Phase 2 validation checkpoint

All commands ran in the isolated `sprint-af-c-autonomy` worktree. At this initial checkpoint no web tests had been edited.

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

The preceding counts describe the initial PR checkpoint before the coordinator follow-up. The updated validation below includes CLI defaults, proactive defaults, supervision goal isolation and failure health. Post-deployment execution still needs the coordinator, using the confirmed live flags and the SQL appendix. The appendix now contains 37 read-only queries.


## Follow-up validation after rebase

Final rebase is on `52711019` from `origin/main`, including the deployment-recovery change. Its completion conflict was resolved by retaining both the parked-run guard and AF-C failure metadata. Typecheck, web build and the affected browser flow passed again after this rebase. The default initializer defers until bot eligibility columns exist, so scanner-only startup does not block routine processing. The browser test now expects enabled defaults, targets current Artifacts labels and handles preserved report navigation.

```sh
npm run typecheck
npm run build -w web
node tests/synopsis-ui.mjs
node --import tsx --test tests/autonomy-cli.test.mts
node --import tsx --test tests/routine-events.test.mts
node --import tsx --test --test-name-pattern='B1.1|PAR-34' tests/routine-occurrences.test.mts tests/routine-recovery.test.mts
```

Results: server/web typecheck passed; web build passed; synopsis browser passed at desktop and mobile sizes, including default-on, opt-out, timezone refresh, factual report and delivery receipt. The CLI suite passed for both providers, including actual bridge interruption preserving uncertain state, both separately and in the final broad run. All eight upstream durable-run tests also passed. Scanner startup regressions passed 4/4. The lifecycle test executes all 37 evidence queries with owner-isolation assertions.

```sh
node --import tsx --test --test-concurrency=1 tests/autonomy-lifecycle.test.mts tests/autonomy-cli.test.mts tests/durable-runs.test.mts tests/routine-events.test.mts tests/routine-events-runtime.test.mts tests/routine-activation.test.mts tests/routine-occurrences.test.mts tests/routine-recovery.test.mts tests/routine-recovery-loop.test.mts tests/routine-checks.test.mts tests/native-synopsis.test.mts tests/native-workflows.test.mts tests/native-knowledge-ingestion.test.mts tests/native-learning-lifecycle.test.mts tests/native-learning-promotion.test.mts tests/native-coordination-lifecycle.test.mts tests/native-knowledge.test.mts tests/agent-evolution.test.mts tests/native-learning-coverage.test.mts tests/native-coordination.test.mts tests/native-coordination-boundaries.test.mts tests/native-events.test.mts tests/native-deliverables.test.mts tests/native-delivery-reliability.test.mts tests/routine-followups.test.mts tests/handoffs/server-api.test.mts tests/handoffs/server-loops.test.mts tests/handoffs/server-recovery.test.mts
```

435 tests, 426 passed, nine failed, 232.9 seconds. Eight failures report `Legacy ownership mapping is missing: boot_heartbeats`: the same seven migration-hold areas listed in the initial checkpoint, plus the workflow migration-hold case. Export/import ownership mapping remains excluded by the sprint instructions. The ninth was an outdated event-recovery fixture after the upstream checkpoint merge: it expected a new event to run while the original external write was still uncertain. The fixture now explicitly tests both modes. Legacy recovery admits the independent event; durable checkpoint recovery holds the original run and retains the new receipt without replaying either. The updated event test file passed 12/12 in 8.8 seconds. The eight excluded migration-mapping failures are the only remaining failures. No web application code changed.

Outstanding production work: deploy the reviewed PR, verify the deployed revision includes `816095e6`, and run the appendix before/after real CLI turns, daily reports, event delivery and granted knowledge use. Routine flags are already enabled; no flag change is requested. The precise historical breakdown of Quinn's 374 uncertain jobs still needs the sanitized category and goal-binding query results. No production data, settings, flags or credentials were modified by AF-C.
