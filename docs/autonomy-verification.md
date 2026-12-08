# AF-C autonomy verification

Phase 1 baseline: `5f9677b6`, inspected December 7, 2026. Report written before implementation or PR creation. Local fake-provider tests are execution evidence for this checkout, not proof that the production test account ran. No production database or live app/provider credentials were accessed.

The audit found implemented autonomy paths with broken automatic learning admission, event recovery gaps, routine learning excluded by policy, and daily reports disabled when no preference row existed. Main now carries the learning epoch repair from #453. AF-C restores event recovery, keeps routine turns excluded by policy, isolates supervision from unrelated goal budgets, and keeps failed coordination reviews visibly degraded. Tests run both direct models and Codex/Claude CLI adapters through the real server loop. General skill prose still needs owner approval; automatic promotion remains restricted to independently evaluated procedures.

## Production configuration evidence

`fly.toml` selects `SWARM_ROLE=standalone`, `NODE_ENV=production`, `/data/swarm.db`, an always-on machine, and no machine auto-stop. `deployment.ts` validates the role; `db-config.ts` adds schema, not feature switches. The other deployment roles in `deploy/docker/` describe an alternative isolated topology, not evidence that Fly uses it.

`tenant-app.ts:148` starts durable jobs, learning, coordination, delivery, routines, triggers and proactive ticks unless `SWARM_NO_SCHEDULER=1`. That switch is absent from `fly.toml` and `deploy/`, so the repository production configuration starts them. The coordinator confirmed production routine flags are enabled through Fly secrets since 2026-12-06 13:05Z, and live `routine_occurrences` rows exist. This audit did not read secrets or production directly.

Feature resolution in `lib/flags.ts` is account `feature_overrides`, then `SWARM_FLAG_<UPPERCASE_NAME>`, then the code default. The feature environment variables below are absent from `fly.toml` and `deploy/`, but that does not establish their live values. Production routine flags are enabled according to the coordinator. The table documents current code defaults after the Dec 8 rebase and their effects, not a claim that production uses those defaults. SQLite alone cannot inspect the server process environment. The coordinator confirmed all routine `SWARM_FLAG_*` switches are on. Effective values of unrelated optional switches were not supplied.

| Switch | Repository production default | Effect |
| --- | --- | --- |
| `routine_occurrences` | on | Croner still runs schedules. Durable missed-slot discovery and catch-up require on. |
| `routine_overlap`, `dst_unified` | on | New overlap policies and unified DST behavior require on. Base active-run uniqueness still applies. |
| `routine_recovery` | on | Cause-specific holds, bounded retries, failure notices and automatic failure-streak pauses require on. Base crash outcomes are unknown and are not replayed. |
| `routine_checks` | on | Deterministic page/feed/app/routine watching before a model turn requires on and configured check sources. Ordinary scheduled model turns still run. |
| `routine_followups` | on | Follow-up scheduling and saved routine notes also require `routine_occurrences=on`. |
| `routine_strip`, `routine_quiet`, `routine_test_run` | on | Enriched history/status strip, quiet-result filtering, and outbound draft test mode. Base run/artifact records remain available. |
| `limit_schedules`, `plan_limit_hold`, `bot_waits`, `turn_retry`, `stop_gates`, `job_notify` | on | Additional limit, wait, retry, stop and computer-job notification behavior. Not required for basic cron or event admission. |
| `native_notifications`, `remote_push` | on | Device notification delivery, not the existence of needs-you cards. |
| `boot` | on | Process boot record and heartbeat. |
| `HANDOFFS_DISABLED` | unset | Handoffs enabled by default, with per-account `handoff_user_settings` and explicit link/loop policy. |
| `proactive_default_checkins` (new flag, default off) and `proactivity.enabled` | off: an absent row means disabled, as before. on: AF-C initializes missing preferences after primary activation | Daily in-app report at 09:00 in the account zone, else the zone of the owner's scheduled routines, else UTC. Saved opt-outs/custom times survive. Default-created rows are marked and stop discovery and pending report delivery when the flag is off. Owner sign-off decides whether production turns the flag on. |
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
| (f) Improve | `agent/learning.ts` completion callback, durable review queue and two-second runtime; `knowledge/settings.ts`, memory/curator/evolution/evaluation/skills/sessions/access; existing knowledge/learning routes. Foreground work preempts background review. | Eligible completed turns, learning switches, budgets, evidence/settings/generation fences. Completed eligible chat turns count. Routine, coordination, check-in, workflow, helper and review turns remain excluded to prevent recursive learning. Explicit refine is available. | `knowledge_learning_turns/state/reviews`; memory changes/events; skill proposals/revisions/evaluations/promotions/regressions and `agent_evolution`; model use receipts. `native_events` kinds `learning.review.*`, `knowledge.memory.*`, `knowledge.skill.*`. `[learning] sweep failed` and curator errors diagnose failures. |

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

After deployment, compare the SQL before and after ten completed ordinary chat turns on one active bot, then verify scheduled routine turns leave learning counters unchanged. Reviews are bounded at 16 iterations and 32,000 input tokens, source-grounded, and preempted by foreground work. New sourced memory may be saved automatically; replacements/removals remain staged for review. Existing learning opt-outs remain effective. No historical chats are replayed or backfilled. Skill promotion still needs a standing owner policy and independent cases.

With `proactive_default_checkins=on`, an active primary with no saved check-in preference gets a daily in-app report automatically. With the flag off (the coded default), check-ins stay opt-in. Initialization starts at the current minute, so there is no historical catch-up burst. Verify `proactivity`, the next `proactive_due_slots` row, `coordination_synopses`, artifact and delivered library receipt. Existing explicit off stays off. The scheduled report needs no model call or external message.

## Phase 2 implementation and additional finding

The real-loop integration test found a fifth functional defect after the Phase 1 report: `agent/loop.ts` captured `foregroundEpoch` before `beforeForegroundTurn()` advanced it. `onLearningTurn()` then rejected every otherwise eligible real turn as stale, so unit tests of the review engine passed while automatic review admission did not work. Main #453 now returns the fence epoch from the same transaction and the loop retains that value for completion. It is not sampled at completion. A later foreground admission fences running review publication; eligible completed turns are now counted even when their captured epoch is stale, with review admission deferred until idle. The SQL appendix includes completion, epoch and learning-counter evidence to diagnose this boundary.

The implementation repairs the event recovery defects:

1. A minute timer retries up to 50 pending event activation intents per pass, rotating past persistent failures. It skips in-flight owner changes, other tenants and held accounts. Restoring app configuration includes desired disabled subscriptions. Only idempotent toggles/subscriptions are retried, never trigger creation.
2. Event retention honors desired activation, including the provider-to-local-commit window. Requested pauses block retention and admission while provider disable retries. Previously retained events remain available if the owner enables the routine again.
3. Held/retry admission reads the original owned durable job prompt, preserving event batches, watch findings and admitted definitions. Safe retry creation transfers the pending watch cursor atomically. Success commits it; failure or cancellation releases it. A retry waits through a subscription outage when activation is still desired, while an owner pause cancels it. Existing write-dispatch guards still prohibit unsafe replay.
4. Failure-streak event pauses persist disabled/desired-pause state and consume async provider rejection. The periodic reconciler can finish the provider pause later.
5. Fix round 1: the reconciler reads at most 50 due rows in SQL (index `routines_activation_retry`). Each routine backs off 1, 2, 4 ... minutes up to one hour and, after 12 failed attempts, stops with `enabled=0`, no pending target and the error "Could not reconnect <App>. Reconnect it, then turn the routine on." Exhausted pause retries instead show "Paused locally, but could not pause <App> events. Reconnect the app, then pause the routine again." Rows with no provider trigger settle once: a pause completes, an enable shows the saved import reconnect note when present, otherwise "This routine is not connected to an app event. Set it up again to turn it on." Boot reconciliation also clears legacy cosmetic pause failures on trigger-less definitions. An owner toggle starts a fresh retry budget. A run held while its subscription is disconnected is cancelled after 24 hours with a clear history note and its watch cursor released.

`tests/autonomy-lifecycle.test.mts` runs two bots in one account through the production occurrence scanner at the exact cron slot, event receipt/drain, scheduled synopsis with artifact/library delivery, conversational check-in, authenticated multipart upload and model extraction, sourced memory creation, explicit project grant and consumer use receipt, and an eligible turn followed by the actual learning runtime. The review reads the skill, proposes a revision, passes five independent frozen cases and automatically promotes revision 2. It asserts durable records, deduplication, source provenance, activity/native events and cross-account denial. A second real-loop case proves that a later foreground admission retains both eligible learning completions and merges their review. All model traffic goes to a local fake Responses endpoint; external network requests are refused.

The same test prepares and executes every SQL statement in the appendix against the populated database, verifies each is read-only, and checks missing/foreign account isolation. These are local execution results. Live flags are reported above; post-fix account execution and real connector delivery still require coordinator verification. No production flag, credential, auth code, Flow code or export/import code was changed.

## CLI learning and primary coordination follow-up

CLI execution does reach the same completion hook. `agent/loop.ts` calls `lib/llm.ts::llmClient`, which selects `cli/responses.ts` and the bridge/hosted transport. The adapter returns to the same loop, which writes `native_job_completions`; `dispatchJobCompletions()` invokes `onLearningTurn()`. Adding a second callback inside CLI code would double-count work. The pre-increment foreground epoch affected both direct and CLI completions. Together with the explicit routine exclusion, it explains why the working review unit tests did not produce learning rows after real chat and routine execution.

`tests/autonomy-cli.test.mts` exercises the real Responses adapter and native MCP callback path over a fake local WebSocket bridge for both Codex and Claude. Each provider has no settings row. Ten user turns create ten learning-turn rows and a queued review. The actual runtime saves a sourced preference and stages a changed project fact, preserving the original pending approval. A routine completes without adding a learning row. Ten more eligible chat turns create ten more rows, but the one-hour per-bot cooldown defers the second review (a `learning.review.deferred` native event). The first turn after the cooldown queues it and the runtime completes it. Coordination remains excluded from learning.

Primary system jobs originate in `coordination/supervision.ts::reviewCoordination()`. `agent/jobs.ts::finishJob(false)` labels any failed turn uncertain, including provider/envelope failures and pre-turn gate errors; restart recovery also preserves uncertain execution. The aggregate 374 is not enough to distinguish those causes. A valid MCP `stay_silent` already settles correctly on both providers, and the integration test proves completed job, wake and no learning recursion. Invalid empty responses remain failed. AF-C records only bounded `failureCode` categories in the completion payload for future diagnosis. The SQL appendix also groups historical internal notices into fixed categories without returning message content.

Two additional defects were reproduced and fixed:

1. `workflowPreTurn()` implicitly adopted coordination/check-in turns into any active standalone goal on the primary. This spent unrelated goal turns, could fail supervision on an exhausted budget, and changed goal counters included in the wake fingerprint. Supervision now skips implicit adoption, while explicit workflow/goal bindings and inherited continuation budgets still apply. Regression tests failed before the fix; CLI tests prove goal counters and the operational fingerprint remain unchanged.
2. A successful polling heartbeat cleared `coordination_supervision.last_error`, and `teamState()` then reported healthy even when the latest review had failed. Health now remains degraded until a later review completes. Both CLI tests cover failure, another tick without retry churn, and successful recovery. A dropped bridge connection during a live review must retain an uncertain job and failed wake.

Repository history identifies a separate historical wake loop. Before `816095e6` (2026-12-06 23:07Z), `sourceReviewAttempt` counted failed as well as completed reviews while human sources remained pending. A failed review therefore changed its own wake fingerprint and could enqueue another attempt, subject to the existing hourly cap. The old prompt only said that no user message was required, and `stay_silent` was absent from the initial core tool manifest. That commit, already in this PR's base, counts only successful paging reviews, explicitly requests `stay_silent`, and exposes the tool directly. The CLI tests verify those fixes together with AF-C's changes. Confirm the production deployed revision before attributing old rows to current behavior.

The goal-binding defect is a verified possible source of failed primary jobs, not proven attribution of all 374 historical rows. Production category counts and the SQL join from coordination jobs to goal runs are still needed to establish that split. AF-C does not rewrite uncertain history as success or replay possibly executed actions.

## Finish rebase Dec 8

Rebased on `2e29cd6c`, which includes Flow v2 #444, agent-file #442 and activation #453. Kept main's transaction-returned epoch implementation and comments in both learning and loop. Kept bounded failure categories, the parked-turn guard, and coordination classification together with its learning exclusion. Routine exclusion is restored; all review-triggering integration fixtures use eligible chats. Recovery preserves main's `admitted_input` snapshots and AF-C's owned legacy prompt fallback and watch cursor transfer. The new check-in flag is registered in main's shared `flag-metadata.json`, default OFF. Synopsis browser selectors follow main's current panel/navigation.

The duplicate admission fence was investigated without changing activation-owned admission code. `afterCommit` runs effects synchronously in insertion order; `beforeForegroundTurn` advances the epoch before its returned Promise can yield. Job execution is scheduled afterward. The same-job admission fence cannot overtake its turn's capture in these paths. `autonomy-admission-fence.test.mts` runs direct, Codex and Claude turns with immediate and outer-transaction admission, asserting the admission epoch, captured epoch, completed jobs and learning rows. All three tests pass on both this branch and clean `origin/main`. Different-job overlap did drop older eligible completions in that earlier implementation. The follow-up below preserves their counts and defers review admission without changing the loop epoch capture. This does not rule out other production blockers; it rules out the proposed same-job fence race under the tested ordering.

The actual ZIP export/import regression test runs boot reconciliation and retry passes twice, checks that no pause-failure write occurs, and checks the saved reconnect note in the API. Persisted enable intent and owner on/off toggles retain helpful guidance. No export/import implementation changes were needed.

Default-created check-in rows carry `default_created=1`. Flag rollback stops discovery and delivery, including recovery of already-admitted reports. An explicit owner preference clears that marker and stays effective independently of the flag.

- `npm run typecheck`: PASS, server and web.
- `npm run build -w web`: PASS.
- `node tests/synopsis-ui.mjs`: PASS, desktop/mobile, opt-in defaults, UTC fallback, schedule toggles, timezone refresh, factual report and delivery receipt.
- Required server suite below: **358/358 PASS**, zero failures, 114.7 seconds. Includes every test file changed by this PR plus the requested activation, subscription, agent-file and Flow suites.

```sh
node --import tsx --test --test-concurrency=1 tests/autonomy-admission-fence.test.mts tests/autonomy-cli.test.mts tests/autonomy-lifecycle.test.mts tests/feature-flags.test.mts tests/native-learning-lifecycle.test.mts tests/native-synopsis.test.mts tests/native-workflows.test.mts tests/routine-activation.test.mts tests/routine-events.test.mts tests/routine-recovery-loop.test.mts tests/routine-recovery.test.mts tests/feature-activation-chat.test.mts tests/native-review-subscription.test.mts tests/agent-file.test.mts tests/agent-flow-v2.test.mts tests/flow/*.test.mts
```

Clean-main comparison used a separate detached worktree at `2e29cd6c`. `node --import tsx --test --test-concurrency=1 tests/autonomy-admission-fence.test.mts` with the new test copied over passed 3/3 against unchanged main source. Original main's `node tests/synopsis-ui.mjs` fails waiting for UTC-fallback copy because the browser captures the account timezone through the new endpoint; the updated fixture passes here. Initial branch runs also exposed outdated inventory counts and a fixture assertion expecting example import-note wording; both were corrected to the actual registry and saved note, then the complete suite passed. No remaining required-test failures. The prior `boot_heartbeats` migration failures are absent on this rebased suite.

## Review input budget fit

The coordinator's newer read-only production baseline on `2e29cd6c` confirms learning admission is working: 15 turns reached learning, but all four automatic reviews were cancelled before their first model call. Their frozen snapshots were roughly 150,000 to 194,000 characters, exceeding the 32,000-token aggregate input budget once the review context and permitted tool schemas were included. This is a separate blocker from the epoch bug fixed in #453.

Reviews now fit the conversation once to a per-request allocation that reserves four ordinary review steps. They retain review instructions, scoped memory/skill context and recent transcript turns. Known foreground business/tool sections are removed first. Oversized remaining system context uses explicitly marked excerpts; later requests reuse the fitted conversation and append bounded review tool results. They drop older complete turns first, keeping call/result pairs together. A single oversized latest turn becomes clearly marked excerpts that refer the reviewer to `session_search` for originals. Source previews keep up to 20 recent anchors and drop older previews when fixed context consumes the available room. Frozen snapshots, source hashes, read-before-write checks and publication fences are unchanged.

The fitter divides the aggregate budget over up to four steps after reserving space for growing tool work, rather than letting the first call consume 80%. CLI estimates include the actual CLI envelope and the management schemas sent to that review. The foreground business-tool manifest is excluded. Usage accounting still charges at least the estimated input and retains the aggregate budget, iteration, cooldown and account-cap limits. Later tool-heavy steps can still exhaust the aggregate budget. With a verified write or proposal, budget exhaustion completes with a count of staged changes after checking all publication fences; without a change it stays cancelled. Fitting does not authorize extra spend.

If even minimum input cannot fit, the review ends `failed` with `Review input too large: minimum <N> estimated tokens; input budget <B> tokens...`, without calling the model. A scoped hash in `knowledge_learning_reviews.input_block_key` suppresses automatic admission of the same impossible input across intervals and process restarts. The hash includes relevant settings, model/provider, review targets, knowledge, schemas and the affected fixed context. A changed budget or smaller relevant context permits another attempt. Explicit owner refinement remains available. No existing failed reviews are replayed or relabeled.

Regression coverage includes snapshots over 200,000 characters and oversized latest tool outputs for direct, Codex and Claude providers, completing with staged memory corrections under a 32,000-token budget. Real CLI bridge tests also verify two-call completion, a persisted correction and no paid API fallback. The tiny-budget test asserts a single final failure, zero model calls, no new review after 20 eligible turns or a fresh process, bot isolation, and recovery after increasing the budget.

- `npm run typecheck`: PASS, server and web.
- `npm run build -w web`: PASS.
- `node tests/synopsis-ui.mjs`: PASS.
- Full server suite below: **413/413 PASS**, zero failures, 105.6 seconds. This includes every changed test, the requested activation/agent-file/Flow suites, and additional learning promotion, coverage and correction safety tests.

```sh
node --import tsx --test --test-concurrency=1 tests/autonomy-admission-fence.test.mts tests/autonomy-cli.test.mts tests/autonomy-lifecycle.test.mts tests/feature-flags.test.mts tests/native-learning-lifecycle.test.mts tests/native-synopsis.test.mts tests/native-workflows.test.mts tests/routine-activation.test.mts tests/routine-events.test.mts tests/routine-recovery-loop.test.mts tests/routine-recovery.test.mts tests/feature-activation-chat.test.mts tests/native-review-subscription.test.mts tests/agent-file.test.mts tests/agent-flow-v2.test.mts tests/flow/*.test.mts tests/native-learning-promotion.test.mts tests/native-learning-coverage.test.mts tests/native-learning-correction-errors.test.mts
```

The new oversized-history tests failed before the fix with `Review request exceeds remaining input budget`. They now complete for direct, Codex and Claude. The real CLI bridge tests complete in two calls, stage a correction, and verify no paid API fallback. The minimum-budget test passes across 20 subsequent eligible turns and a fresh process, and recovers after a budget increase. No required-test failures remain. Earlier clean-main comparison found only the stale browser timezone fixture described above; it remains fixed here.


## Overlapping turns and zero-call review accounting

New foreground admission previously lost completed learning turns by advancing the epoch before their completion callback. It also cancelled unstarted reviews. The fix keeps #453's transaction-returned epoch capture in `agent/loop.ts` unchanged: eligible completed turns are inserted and counted regardless of a newer foreground epoch. A due stale completion stores its review intent in `knowledge_learning_state.deferred_turn` together with the counters. The normal two-second sweep admits it only after foreground work has settled, including when the later job was an excluded coordination or check-in turn. This intent survives recovery and rolls back with its counters on an enqueue failure.

Foreground fencing now cancels only running reviews. A queued review keeps its frozen source/settings/knowledge evidence and captures the current epoch when claimed while idle. Source edits, ownership/generation changes, settings changes, revoked knowledge and subsequent foreground work still fence review publication. Explicit owner refinement still replaces queued automatic work. Routine, coordination, check-in and review turns remain excluded from automatic learning.

Cancelled or failed reviews with zero model attempts and zero budget input do not consume the one-hour cooldown or 12/day account cap, even if `started_at` was set at claim. Queued/running reviews still reserve capacity. Before dispatch, the runtime persists the model attempt and its estimated input, so provider failures and interrupted requests continue to count. A successful response refines that estimate upward when reported usage is larger. Reported zero tokens never erase the conservative input charge.

`autonomy-learning-overlap.test.mts` covers direct, Codex and Claude with four scenarios each: an eligible user follow-up, excluded coordination, excluded check-in, and an already-queued review. It holds A and B in flight, proves A is counted, proves the sweep waits for B, then completes exactly one review. It uses the production queue, completion outbox, learning sweep and CLI WebSocket adapter. Three representative cases fail on both the prior head `d0e04e34` and unchanged main `2e29cd6c`: direct and Codex lose A; Claude cancels its queued review. All 12 pass with this fix. Additional tests cover durable intent recovery, atomic rollback, edited-source rejection, 13 zero-call claimed cancellations followed by a successful review, and failures/interruptions after model dispatch consuming capacity.

The two-bot lifecycle no longer raises the review input budget to 200,000. It appends roughly 194,000 characters of real history and asserts the frozen snapshot reaches that size with the default 32,000-token budget. The primary bot now reads, proposes, evaluates and promotes its skill revision in three model steps within that aggregate budget. The multi-step follow-up below removes the earlier limitation that required this test to use the receiving bot.

- `npm run typecheck`: PASS, server and web.
- `npm run build -w web`: PASS.
- `node tests/synopsis-ui.mjs`: PASS.
- Required server suite plus learning safety coverage: **428/428 PASS**, zero failures, 138.5 seconds. Includes all changed tests, all 12 direct/Codex/Claude overlap cases, the default-budget lifecycle, activation, review subscription, agent-file and Flow tests.

```sh
node --import tsx --test --test-concurrency=1 tests/autonomy-admission-fence.test.mts tests/autonomy-learning-overlap.test.mts tests/autonomy-cli.test.mts tests/autonomy-lifecycle.test.mts tests/feature-flags.test.mts tests/native-learning-lifecycle.test.mts tests/native-synopsis.test.mts tests/native-workflows.test.mts tests/routine-activation.test.mts tests/routine-events.test.mts tests/routine-recovery-loop.test.mts tests/routine-recovery.test.mts tests/feature-activation-chat.test.mts tests/native-review-subscription.test.mts tests/agent-file.test.mts tests/agent-flow-v2.test.mts tests/flow/*.test.mts tests/native-learning-promotion.test.mts tests/native-learning-coverage.test.mts tests/native-learning-correction-errors.test.mts
```

Before-fix comparison, in a separate worktree with unchanged production source, fails all 3 representative cases on both `d0e04e34` and clean main `2e29cd6c`:

```sh
node --import tsx --test --test-concurrency=1 --test-name-pattern='direct: user|codex: coordination|claude: already-queued' tests/autonomy-learning-overlap.test.mts
```

The activation test's former expectation that an overlapping completion is discarded was updated to count it and defer its review, retaining the assertion that each fence returns its own transaction epoch. The complete final suite passes. No remaining required-test failures. The earlier clean-main synopsis browser fixture issue remains fixed here. No production execution is claimed by these local tests.


## Four-step budget allocation and deferred admission follow-up

The prior fitter allowed an oversized first request to leave too little aggregate input for a lookup, write and final response. Review input is now fitted once. For the default 32,000-token budget and at least four allowed iterations, the shared conversation is limited to 6,464 estimated tokens. Up to 6,144 tokens are reserved across the four requests for growing review work. Step allowances are 6,464, 7,488, 8,512 and 9,536 tokens, whose sum is 32,000. Every request also checks the actual remaining aggregate estimate. Reported provider usage can increase the conservative charge; no extra request is allowed after the budget is spent.

Review instructions and scoped memory/skill context remain intact. Known foreground business/tool sections are stripped before fitting, preserving the owner charter. Oversized remaining system context uses explicitly marked head/tail excerpts because repeating a 40,000-character system prompt four times cannot fit 32,000 tokens. Small system policies are unchanged. Old transcript turns are dropped first; the most recent turn is kept or clearly excerpted. Later requests reuse this fitted input verbatim. Review tool results are capped at 2,048 characters with a truncation marker that prohibits overwriting unseen content and asks for a narrower lookup, targeted patch or deferred change. Tool-call/result pairing, original stored snapshots and server-side source/ownership/revision/approval fences are preserved. Partial returned reads no longer authorize full replacements; targeted patches must match visible text.

Budget exhaustion after a successful persisted write or proposal completes with `Budget reached after staging N changes`. Read-only exhaustion remains cancelled. The count comes from real mutation results and review-owned proposal/change rows, never model claims. The completion path rechecks publication fences, so a later source change still cancels the review despite an earlier staged change. Impossible minimum input remains a final failure, with the input-block version advanced for the new fitting strategy.

Every eligible completed turn now refreshes an already-queued review through the merge path, even when the next review threshold is not reached. A later contradiction therefore reaches the review before its epoch is refreshed at claim. Counters below threshold remain intact.

Deferred admission now stores `knowledge_learning_state.deferred_until` and selects only due identities using the `knowledge_learning_deferred_due` index, in batches of 20. Busy and cooldown/account-cap checks happen before loading/parsing the frozen payload or rehashing source rows. Busy rows move to the next sweep; throttled rows move to their calculated eligibility time. A zero-call cancellation wakes waiting account rows because it releases reserved capacity. Twenty cooldown-blocked bots cannot hold the twenty-first eligible bot behind them.

Coverage includes 36 combinations of direct/Codex/Claude, 20k/40k/60k-character system context, memory/skill targets and three/four requests, each with 194k-character history and the default 32k budget. All assert the exact request count, unchanged fitted prefixes, the aggregate estimate and one staged change. Four additional real CLI-bridge cases cover lookup/write/final for memory and skills. The two-bot promotion lifecycle is back on the primary bot at 32k. Tests also cover huge search output, successful-write budget completion, stale-source rejection, below-threshold contradictions, indexed deferral, starvation and released reservations.

- `npm run typecheck`: PASS, server and web.
- `npm run build -w web`: PASS.
- `node tests/synopsis-ui.mjs`: PASS.
- Full required server suite and learning safety coverage: **476/476 PASS**, zero failures, 155.4 seconds. Includes every changed test, activation, subscription, agent-file and Flow suites, all 36 long-context three/four-step cases, four real CLI transport cases, primary skill promotion, queued contradictions, deferred scheduling and prior overlap/cost regressions.

```sh
node --import tsx --test --test-concurrency=1 tests/autonomy-admission-fence.test.mts tests/autonomy-learning-overlap.test.mts tests/autonomy-cli.test.mts tests/autonomy-lifecycle.test.mts tests/feature-flags.test.mts tests/native-learning-lifecycle.test.mts tests/native-synopsis.test.mts tests/native-workflows.test.mts tests/routine-activation.test.mts tests/routine-events.test.mts tests/routine-recovery-loop.test.mts tests/routine-recovery.test.mts tests/feature-activation-chat.test.mts tests/native-review-subscription.test.mts tests/agent-file.test.mts tests/agent-flow-v2.test.mts tests/flow/*.test.mts tests/native-learning-promotion.test.mts tests/native-learning-coverage.test.mts tests/native-learning-correction-errors.test.mts
```

A separate worktree at unchanged prior head `e8ed44eb` fails all four representative regressions below. The new tests were copied there without changing production code; the copied file was restored afterward.

```sh
node --import tsx --test --test-concurrency=1 --test-name-pattern='direct: 3-step memory.*20000|codex: 3-step skill.*40000|claude: 4-step memory.*40000|below-threshold eligible' tests/native-learning-lifecycle.test.mts
```

No required-test failures remain. The earlier clean-main synopsis browser fixture issue remains fixed here. No production execution is claimed by these local tests.


## Partial reads and review policy context

The 2,048-character result cap previously left the server's full-read proof intact. A review could therefore replace a large skill after seeing only its ends. Review reads now stay local to each tool call until the exact returned text is checked. Each recorded target/revision/hash is classified as fully visible or partial; partial targets cannot authorize `update`, resource replacement/removal, `write_file`, or the `propose_skill` replacement path. Reads performed internally by another tool do not count as model-visible reads. An earlier complete read of the same revision remains valid.

A targeted body patch can use a partial read only when its complete `old_text` appears in a decoded visible span of that specific target. JSON escape text cannot masquerade as a seen source character. The normal unique-match, ownership, revision and publication checks still apply. Only that patch gets the scoped read proof; it cannot authorize a later full replacement. The full stored body is patched in place, retaining unseen content. Fully returned small targets continue to allow full updates. Queued native callbacks retain their existing ordering and cannot use a partial read as full authority. This adds no route or database schema and does not change foreground read behavior.

Review system preparation now strips known server-authored foreground tool/business sections before fitting: operational tool guidance, browser/UI instructions, duplicated knowledge indexes, platform and team inventories, and the trailing tool catalog. Identity, style, approval policy, the handoff authority boundary and the complete owner charter remain. Owner-authored headings and examples inside the charter are protected, and arbitrary custom system prompts are unchanged. The actual primary-bot lifecycle asserts that its long generated prompt is reduced by more than half and the resulting policy context reaches every review request whole, without a system-excerpt marker. The input-block version advances for this preparation change.

Regression coverage exercises direct, Codex and Claude with large skill bodies, supporting files, resource replacement, `propose_skill`, visible and unseen patches, and fully returned updates. It also covers native callbacks, internal reads, scoped patch authority, queued callbacks and escaped-text boundaries. Both real CLI transports reject a full replacement, accept a visible patch, and preserve the hidden middle rule. No pending proposal that deletes unseen content is created.

- `npm run typecheck`: PASS, server and web.
- `npm run build -w web`: PASS.
- `node tests/synopsis-ui.mjs`: PASS.
- Required server suite plus learning and knowledge safety coverage: **574/574 PASS**, zero failures, cancellations or skips, 197.94 seconds. Includes every server test changed by #441, activation, both CLI review transports, agent-file, all Flow tests, ingestion, promotion and the default-budget primary lifecycle.

Exact server command:

```sh
node --import tsx --test --test-concurrency=1 tests/autonomy-admission-fence.test.mts tests/autonomy-learning-overlap.test.mts tests/autonomy-cli.test.mts tests/autonomy-lifecycle.test.mts tests/feature-flags.test.mts tests/native-learning-lifecycle.test.mts tests/native-synopsis.test.mts tests/native-workflows.test.mts tests/routine-activation.test.mts tests/routine-events.test.mts tests/routine-recovery-loop.test.mts tests/routine-recovery.test.mts tests/feature-activation-chat.test.mts tests/native-review-subscription.test.mts tests/agent-file.test.mts tests/agent-flow-v2.test.mts tests/flow/*.test.mts tests/native-learning-promotion.test.mts tests/native-learning-coverage.test.mts tests/native-learning-correction-errors.test.mts tests/knowledge-schema.test.mts tests/native-knowledge.test.mts tests/native-knowledge-ingestion.test.mts
```

Before-fix evidence: the following three representative regressions fail on unchanged source at the previous head `29051f2d`, in a separate detached worktree, and pass with this fix. They cover direct body replacement, Codex proposal replacement and Claude supporting-file overwrite.

```sh
node --import tsx --test --test-concurrency=1 --test-name-pattern='direct: partial skill reads protect unseen content during update$|codex: partial skill reads protect unseen content during propose$|claude: partial skill reads protect unseen content during write-file$' tests/native-learning-lifecycle.test.mts
```

All required checks pass on the final source. There are no current failures to compare against clean main. Earlier clean-main comparisons remain documented above. No production execution or deployment is claimed by these tests.
