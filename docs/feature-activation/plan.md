**Activate every built product feature — agent execution plan**

Prepared December 7, 2026 against `origin/main` at `23f84f24` (Mac access guidance, PR #438). The flag registry still contains 27 off-default product features and `boot: on`. The current workspace branch is older; implementing agents must start from current `origin/main`, incorporate newer relevant changes, and record their actual base. Do not rename the user's existing branch.

This document is an execution handoff. Its companion [targets.json](targets.json) records the desired state and acceptance probes, and [all-features.env.example](all-features.env.example) supplies non-secret target configuration. These files describe the target; their presence does not activate a running deployment.

**1. Deliver a working, enabled release**

The task is complete when all 27 product features resolve to `on` in the intended live deployments, every applicable feature has passed a behavior probe there, and fresh accounts and replacement tenants inherit that state. Keep boot diagnostics on. Resolve all four stop-gate kinds to on. Complete missing runtime integrations necessary to make an enabled flag functional.

The rollout covers the owner account first, then the enumerated existing accounts/tenants served by this product, and future accounts. Record the actual deployment scope before mutation. Global product availability does not overwrite other users' intentional notification opt-outs, model/account selections, billing choices, device permissions, or paused schedules. Record optional setup separately from technical activation; do not present a missing sender or unreachable feature as an intentional user choice.

For the requesting owner's account, configure usable optional capabilities as part of execution when prerequisites exist: subscription backup for applicable bots, learning/curation, and notifications subject to OS permission. Record each prior value. Preserve explicit per-bot exceptions and identify them in the final report. Other accounts receive the capability and its controls without silently changing their existing choices. Never fabricate a second subscription, device registration, connected app, schedule or approval to make a readiness check green.

No agent may finish its assigned work with only “merged,” “flag defined,” “tests passed with injected flags,” or “deployment healthy.” Each feature needs a resolved configuration receipt and an actual behavior result. Missing external credentials or unavailable physical devices must be named precisely, with the remaining work retained as incomplete. An unavailable APNs key blocks remote-push completion, not delivery of the other features.

Do not treat the old blanket off-default assertion as a product requirement. Update the shipping contract and the affected tests together. Maintain explicit off/log testing so the controls remain useful for diagnosis and rollback.

**2. Assign four concurrent roles**

Use a coordinator and three specialist agents. Give implementation lanes separate branches/workspaces from the agreed base; shared files have one owner. Share short contracts and receipts through `.context/feature-activation/`. Keep credentials, tenant inventories and production observations out of commits and public artifacts. Retain non-secret release receipts in durable private release artifacts so the plan does not depend on an ephemeral workspace.

| Role | Ownership | Required deliverable |
|---|---|---|
| A — Coordinator, activation and release | Registry, neutral flag metadata, effective-state diagnostics, operator tooling, deployment configuration, tenant propagation, integration tests, PR ordering and rollout ledger | A reproducible activation command, compatible release, complete target inventory and verified live rollout |
| B — Chat, models and learning | Retry/restart/Stop/steering/compaction, completion checks, provider bindings, plan accounts and backup, learning and supervision qualification | Working chat/model features under ordinary defaults, correct per-account behavior and evidence of learning activity |
| C — Routines, waits and jobs | Occurrences, DST, overlap, routine recovery/checks/notes/follow-ups, durable waits, job notifications and related authoring/history UI | Reliable existing-data transition, usable check-first configuration, no lost accepted work and no duplicate external effects |
| D — Native clients, notifications and push | Mac/iOS controls, real APNs implementation, native registration, entitlements, notification routing/deduplication, native release qualification | Signed client builds and real-device notification evidence, including an iOS app that is not foregrounded |

Coordinator A exclusively edits `server/src/lib/flags.ts`, the shared flag metadata introduced by this task, deployment manifests and final default changes. B owns `server/src/agent/loop.ts`; C supplies narrowly scoped loop hooks to B. A owns final edits to `package.json` and general route mounts; specialists provide patch hunks or wait for a serialized integration window. D owns Apple project configuration and push startup wiring, coordinating the shared server startup hook with A.

When a lane finishes, reuse that slot for an independent review of another lane. A reviewer must examine effective state, production paths and deferred findings, not just repeat the author's test summary. Respect the four-agent concurrency limit; do not launch four specialists plus a coordinator.

**3. Establish the real starting state**

A performs these reads while B, C and D investigate their lanes:

1. Record the current main SHA, live server SHA and image digest, frontend build SHA, provisioner image, qualified tenant-host digest, companion/bridge versions, and installed Mac/iOS versions. Read `/api/version` and `/build.json` and verify their contracts against the deployment manifest. Do not infer release identity from `/api/health`.
2. Determine which environments actually serve users: the standalone app, isolated Fly tenants, Docker deployments, or a combination. Current `fly.toml` and `staging.yml` target `swarm-team-app`; older prose still names `swarm-team`. Discover actual targets instead of copying the old hostname from docs.
3. Enumerate every intended account/tenant, including suspended tenants that will wake later, with pagination. Record role, ownership, runtime generation, active/suspended/migration-held state and expected application/host digest. Produce a finite rollout ledger; new accounts appearing during rollout must join it or inherit the verified configuration.
4. Read only the relevant flag environment names and `feature_overrides` rows. Record configured default, process value, account override and effective result for every registry flag and the four stop-gate kinds. Do not dump complete environments or credentials.
5. Inspect ordinary product settings separately: notification preference, per-bot backup choice and selected accounts, routine enabled state/check sources, learning account settings and bot overrides, supervision, handoffs and UI capability gates.
6. Inspect existing `gate_observations` and release receipts. An off flag has not accumulated the intended log-only observations. Existing valid observations can count toward qualification; absence is not success.
7. Identify active jobs, pending approvals, accepted waits, routine occurrences/follow-ups, undelivered reports and pending check cursors before changing admission behavior. Take consistent backups and rehearse the migration on a private copy using `SWARM_NO_SCHEDULER=1` there only.

Use a trusted operator command for production inventory. At this source revision there is no general feature-flag HTTP management endpoint. Do not invent one in instructions or expose an unauthenticated one during implementation.

Create an evidence record for each account/feature with:

```json
{
  "feature": "routine_occurrences",
  "desired": "on",
  "effective": "off",
  "resolvedFrom": "coded_default",
  "runtimeRevision": "actual-full-sha",
  "runtimeGeneration": "actual-generation",
  "capabilityStatus": "pending",
  "behaviorProbe": null,
  "owner": "C",
  "blocker": null,
  "verifiedAt": null
}
```

Store account identifiers privately. Distinguish `pending`, `verified`, `blocked_external`, `user_opt_out` and `not_applicable`. No test fixture result may populate a production verification timestamp. An account with unresolved required features remains incomplete in the ledger.

**4. Implement the activation control and fix the harness**

A creates a small side-effect-free flag metadata module. It exports names and intended defaults without importing the database, initializing schemas or starting runtimes. Use it to drive the product registry, diagnostics, environment generation and tests. Include explicit metadata for the four completion-check kinds; never infer the inventory by searching for the string `'off'`.

Build a trusted operator interface with these capabilities; these are implementation requirements, not commands that exist today:

- `inspect`: read effective flags from the running application, including default/env/account/per-kind precedence and dependency readiness. A shell process reading the same SQLite file is insufficient evidence of the server's actual environment.
- `plan`: select explicit target accounts/tenants, record before/after values and current runtime identity, enumerate dependencies and pending work, and emit a private immutable plan file.
- `apply`: reject a stale plan when its relevant source settings/runtime identity changed; apply only the enumerated technical feature overrides transactionally per tenant; record an operation ID, timestamp and reason; be idempotent on replay. Do not mass-delete unrelated settings or start arbitrary business work.
- `verify`: compare the target manifest with effective running state and behavior receipts. Exit nonzero for missing names, off/log values, unmet mandatory dependencies, old versions, incomplete probes or pending required rollout targets.
- `revert`: restore the captured values for an identified operation while retaining execution/audit ledgers. Coordinate admission and pending promises as described below; changing a boolean is not automatically a safe rollback.

Keep diagnostics operator-only or authenticated and tenant-scoped through existing authorization. UI capability/status responses may expose only what the signed-in owner needs. Credentials, raw environment dumps and other tenants' settings must never appear.

Fix both configuration and harness assumptions:

- `tests/feature-flags.test.mts` currently asserts every product flag is off. Replace that shipping-default assertion with the final on-default contract. Keep separate explicit off/log/on precedence and isolation tests.
- `tests/parity/run-with-flags.mjs` currently collects only entries matching `name: 'off'` and asserts there are 27. Read the neutral inventory instead. Add explicit `all-off` and `log` configurations as needed; `defaults` must mean the real new shipping defaults.
- `tests/with-all-flags.cjs` already recognizes all three literal values; migrate it to the same inventory and preserve explicit test overrides and child-process propagation.
- Tests and UI fixtures that formerly relied on an unset variable to mean off must now declare off explicitly when testing compatibility. Production-default fixtures must genuinely exercise the new defaults. Review changed screenshots individually; do not conceal differences by preserving an obsolete off fixture or broadening tolerances.
- Audit every `flagMode(name)` call that lacks a user ID. In particular, `computer_job_start` currently exposes `wake_on_exit` through a process-wide `job_notify` check, while other paths are account-scoped. Make tool-schema offering and dispatch agree on the account's effective capability, or qualify an explicitly process-scoped design. A per-account canary must not appear enabled while the model cannot see the tool parameter.
- Verify all off-default product flags have both an owner and a probe in `targets.json`. If upstream adds a flag, reconcile it explicitly before completion. Do not toggle test modes, authentication bypasses or development login simply because their names resemble flags.

The desired final registry has all 27 product defaults on and boot on. Land that default change only after support fixes and deployment prerequisites are ready: a main merge can automatically deploy the app. Use explicit account/env values for qualification before publishing the final default-on release.

**5. Complete and activate the entire flag matrix**

All rows below target `on`. “Requires” includes functional dependencies needed to demonstrate the behavior, even where the flag resolver itself does not enforce them. The exact automated suites are listed in `targets.json`.

| Flag | Owner | Requires / configuration | Completion probe |
|---|---|---|---|
| `turn_retry` | B | Shared failure classification; one retry owner | A transient failure and short 429 recover; no tool dispatch repeats; Stop interrupts backoff |
| `plan_limit_hold` | B | Correct provider/account reset parsing | A real selected plan's hold is scoped correctly, reset is shown, and another account's plan remains usable |
| `bot_waits` | C | Normal due tick running | A time wait fires once, cancellation prevents it, and queue saturation retains pending work |
| `routine_occurrences` | C | Existing schedule migration and timer ownership | A missed eligible slot catches up once after restart; old/new schedulers do not both admit it |
| `routine_overlap` | C | Occurrences; real pending approval/question state | A newer slot obeys skip/supersede policy without repeating the earlier action |
| `routine_strip` | C | Delivery receipts and run history | Failed delivery never appears as successful; quiet/missed/skipped outcomes are accurate |
| `routine_recovery` | C | Occurrences; dispatch evidence; failure classification | Safe interrupted routine restarts once; uncertain write does not replay; pending input/cursor lineage survives |
| `chat_restart_recovery` | B | Durable job/dispatch lineage | Original request continues once before queued work; second restart and stale Retry do not duplicate actions |
| `limit_schedules` | C | Plan holds and routine recovery/due scheduling | One/every reset schedule admits exactly the promised work when the relevant plan resets |
| `routine_quiet` | C | Reply/delivery filtering and accurate history | An unchanged run sends no user message; a substantive report with a no-change marker still delivers |
| `routine_checks` | C | Usable source configuration; read-only source access; cursor settlement | Unchanged source makes zero model calls; changed items are handled once; failed/partial reads remain visible |
| `routine_followups` | C | Occurrences; real scheduled routine scope | Saved note and recent reports reach the next run; accepted extra run executes once within its limits |
| `stop_gates` | B | All four kinds; scheduling tools; error-aware dispatch ledger | Unsupported claim is corrected before publication, a promise gets durable scheduling, benign text passes |
| `job_notify` | C | Bot waits; compatible companion; account-correct tool schema | A real short background job posts a note and wakes once on exit; replayed notes do not duplicate work |
| `per_bot_binding` | B | Supported adapters and binding persistence | Two bots use their selected routes; an admitted run retains its route after settings change |
| `turn_steer` | B | Durable checkpoints; current web client | A steer reaches the active turn and survives restart/compaction; duplicate submissions stay single |
| `enter_steers` | B | `turn_steer`; device-specific composer behavior | Desktop Enter steers and Cmd/Ctrl+Enter queues; touch Return remains newline with explicit controls |
| `overflow_recovery` | B | Safe retry integration and compactor | Oversized context gets one safe recovery, with no action replay and a useful failure if still too large |
| `window_compaction` | B | Model window metadata; explicit legacy override audit | Normal compaction uses the actual model threshold and retains the latest request and applied steers |
| `routine_test_run` | C | Supported routine schedule and draft guards | Test run persists reviewable drafts, sends nothing externally and survives one safe restart |
| `dst_unified` | C | Occurrences for routine scheduling | Spring gap and autumn fold produce the intended unique runs for all supported schedule forms |
| `backup_plan` | B | Plan holds, pinned bindings, connected second subscription and bot choice | Opted-in bot uses the actual alternate profile once, discloses it, and never falls back to paid API |
| `multi_plan_accounts` | B | Qualified hosted/tenant/local profile transport | A named second account runs from its own profile; removal/hold/sign-out cannot switch it silently |
| `tenant_stream` | B | Matching server, host, supervisor, worker and bridge | Actual tenant reply previews arrive before final result; Codex progress is useful and no unvalidated final claim leaks |
| `native_notifications` | D | Current signed clients, needs-you feed, user preference and OS permission | An unresolved item notifies once, opens the correct card and is removed when resolved |
| `native_connect_prompt` | D | Effective selected-bot model-access status | No-access prompt appears and disappears as access changes, without duplicate requests or false readiness |
| `remote_push` | D | Real APNs sender, credentials, entitlements, token registration and deduplication | A real iPhone receives one notification while Swarm is not foregrounded, and tap opens the correct item |

The four narrower flags are `stop_gates_follow_up`, `stop_gates_unbacked_claim`, `stop_gates_announced_action` and `stop_gates_open_checklist`. Resolve each to on; inspect stale per-kind off/log overrides even when `stop_gates=on`.

B must check the interaction between tenant streaming and before-publication checks. Live progress is useful, but streaming a rejected final claim and subsequently hiding its stored row does not meet the truth-before-delivery requirement. Verify web, native web views and configured text delivery paths independently.

**6. Close known gaps instead of carrying them into the rollout**

C owns the deferred findings documented by PR #407. Reproduce each against current main because a newer merge may already fix it. For every finding, either demonstrate it is fixed with a regression receipt or implement the fix before the affected feature's broad promotion:

- Retry input/cursor lineage: retry the same intended input without silently changing or prematurely committing source progress.
- Waiting-check overlap: pending input and accepted follow-ups survive supersession without stranded cursors or duplicate handling.
- Legacy rollout reconciliation: initialize occurrence discovery from durable scheduling state without missing a boundary slot or replaying historical work. Preserve already accepted promises.
- Durable limit-reset admission: retain the intent across a crash between clearing a hold and admitting its work.
- ISO/macro schedule DST handling: cover every schedule form the API accepts, not just the demonstrated cron subset. Unsupported forms must be rejected clearly before saving.
- Asynchronous admission cap: concurrent source checks and reservations must not bypass account/routine limits.
- Provider pagination: never advance a cursor beyond successfully handled items. Implement provider-specific traversal for supported exposed sources; preserve overflow and show actionable trouble for unsupported partial results.

`routine_checks` currently has a server helper but no user-facing authoring integration in the audited routes/tools. Add an owned, validated configuration surface through the existing routine API and a usable UI or native agent tool. Show source kind, required connection and current check state. Verify ownership, read-only tool attestation, source limits and a create/edit/check journey. Do not silently infer or attach sources to unrelated existing schedules.

C also checks switch-on and switch-off with pending waits/follow-ups, test runs on paused schedules, one-time schedule retirement and reminder grace. These are state transitions, not just empty-database tests.

D completes the remote-push implementation:

1. Implement a production APNs sender through `PushSender`, using supported HTTP/2 delivery and Apple token authentication. Install it at application startup. Respect production/sandbox endpoints, topic/bundle identity, token expiry, TLS verification and bounded timeouts. Map explicit token invalidation to removal, retryable rejection to bounded retry, and uncertain network outcomes to no blind resend under the current delivery contract.
2. Establish a real credential path through the existing secure deployment/secret mechanism. Determine whether a platform push service or scoped tenant delivery is the appropriate existing architecture; do not blindly forward Apple credentials with feature flags or create an unauthenticated relay. Use existing configured credentials when available. If a key, team ID, key ID, provisioning capability or account permission is missing, report the exact missing item and finish the remaining code/tests while it is supplied. Never put secrets in chat or this manifest.
3. Add iOS APNs registration callbacks, authenticated device registration, token refresh and unregister/sign-out behavior. Use the app's existing session/origin boundary. Verify account switching cannot leak alerts to the previous account. Respect notification permission and explicit notification preferences.
4. Add the required Push Notifications entitlement/provisioning to the supported signed build lanes. Use background capabilities only where the actual implementation requires them. Update authoritative project generation inputs and generated project together; preserve the recent TestFlight, signing and voice fixes.
5. Reconcile native local polling and remote delivery so the same needs-you item does not alert twice through different channels. Verify resolution, stale taps, permission denial, invalid tokens, APNs errors and a terminated/background app on a physical iPhone. A fake sender, APNs HTTP acceptance or a simulator screenshot alone is not device-delivery evidence.
6. Return honest push readiness. `remote_push=on` with `activePushSender() === null` currently does nothing; diagnostics must expose that blocker. Keep queued eligible work intact, and do not record a successful send when no sender ran.

**7. Verify the other built capabilities and account choices**

The 27 flags do not cover every capability discussed in the audit. Inventory these settings and verify their production wiring as part of the same delivery:

| Capability | Activation target and constraints | Owner |
|---|---|---|
| Learning reviews | Effective `enabled`, `automaticReview`, `memoryReview` and `skillReview` true for the owner's intended bots; verify account defaults and independent bot overrides. Preserve the current budget, model route and explicit policy exceptions. | B |
| Skill curation | `curatorEnabled=true`; enable built `curatorConsolidate` for the requesting owner after its existing protected-skill tests pass. Respect locks, pins, routine dependencies, approval settings and budgets. Other accounts retain their choice. | B |
| Team supervision | Enable the owner's supervision setting and verify a healthy running coordination runtime, a valid primary bot and one silent review without a self-wake loop. | B |
| Goals and workflows | Prove a durable task can continue, wait and resume; preserve explicit stored budgets. No new request to invent goals or schedules on real business data is implied. | B/C |
| Handoffs and loops | `HANDOFFS_DISABLED` must not be `1`; verify the applicable account's handoffs setting and an authorized fixture handoff with a result receipt. Retain loop limits and membership rules. | C |
| UI customization, adaptation and widgets | Verify `UI_CUSTOMIZATION=on`, `UI_ADAPT=on`, `UI_AGENT_WIDGETS=on` and effective account preferences. Preserve `ui_agent_apply` approval mode and explicit user choices. These non-registry settings are not automatically covered by the `SWARM_FLAG_*` forwarding fix. | A |
| Browser, computer and native access | Matching companion/client builds; separate browser profiles; login-preserving idle close/reopen; takeover/return control; native global Stop; phone-to-Mac routing. Preserve OS/device grants and current consent. | D |
| Voice and dictation | Verify browser and native capabilities exposed by the actual device/build, free voice/dictation, permission denial and cancellation. Retain explicit provider choices; optional paid xAI voice is not made a prerequisite. | D |
| Model-account backup | Flag on exposes the capability. For eligible owner bots use the real `other_plan` setting, not a made-up Boolean; keep intentional exceptions. Other users retain `wait` unless they choose otherwise. | B |
| Scheduling runtime | Confirm normal proactive/job/learning/supervision loops are running. `SWARM_NO_SCHEDULER=1` must not remain in serving deployments. Never turn off the scheduler globally as a production canary mechanism. | A |

Do not widen automatic-learning eligibility during this activation task: routine/workflow turns are intentionally excluded by the existing filter. Demonstrate learning with eligible completed conversation turns or explicit refine. Run a controlled correction → review → persisted revision/proposal → future-context-use journey, plus history and rollback. Do not claim every background task learns, that model weights change, or that logged revisions prove better output quality.

Audit all remaining product gates discovered in current source, classify them as deployment availability, per-user preference, prerequisite, or test/operational control, and append genuine omitted capabilities to the inventory. No arbitrary “turn every environment variable on” operation is permitted.

**8. Qualify the integrated release**

Specialists run their mapped suites once their lane is ready, plus targeted regressions for actual changes. A runs the integrated checks after resolving conflicts. Re-run a passing suite only when subsequent changes or new failures justify it. All tests use isolated storage and test-owned actions; live business data is not a fault-injection target.

Required integrated checks on the actual release candidate:

```sh
npm run typecheck
npm run build
npm run test:feature-flags
node --import tsx --test tests/tenant-flags.test.mts
node tests/parity/run-with-flags.mjs defaults .context/feature-activation/parity-defaults.json
node tests/parity/report.mjs --require-bar .context/feature-activation/parity-defaults.json
node tests/parity/run-with-flags.mjs all-flags .context/feature-activation/parity-all-on.json
node tests/parity/report.mjs --require-bar .context/feature-activation/parity-all-on.json
npm run test:parity-platform
npm run test:readiness-kk
npm run test:client-defaults-ui
npm run test:hermes-native
npm run test:deployment
```

The repaired runner must also exercise explicit off/log configurations and verify compatibility controls. Do not require old-mode scenarios to achieve the new-mode score; do require each mode to do what it advertises. The default-on run must meet the report's score threshold, retain at least the previous 0.99 mean on the same 36-scenario corpus, and pass all applicable no-duplicate checks. Do not change the rubric or drop scenarios to meet that target. If the scenario inventory grows, report old and new cohorts separately and enforce every hard invariant.

Required additional evidence:

- All mapped lane suites and new regression cases pass. The expanded 72-case claim corpus has zero false positives and zero misses; report the corpus size if expanded again.
- Fresh database, upgraded pre-activation database, current populated database and process-restart paths work. Exercise existing accepted waits/follow-ups, pending approvals, named profiles and stale overrides.
- At least two accounts demonstrate isolation and setting precedence. Tenant host/runner/worker and local bridge paths must be exercised; one standalone fixture does not qualify them all.
- The actual Mac/iOS build and relevant native UI/unit tests run on macOS/Xcode. Node harness checks alone are insufficient. D records signed build numbers and device OS versions.
- Screen captures cover changed phone/desktop states and both themes. Update reviewed default layouts only after inspection; retain actual rendered evidence.
- Real controlled canary journeys use each supported provider route. They prove normal task completion, steering, report delivery, a due follow-up, a background-job wake and model selection. Keep transient faults, forced restart-after-write and duplicate-send probes in dedicated canary fixtures with test-owned destinations.

Historical rollout briefs called for seven days of scheduler comparison and three days of reset-parser observation with at least 95% success. Check existing evidence first. These are feature-specific qualification requirements, not a reason to leave all 27 off. During execution, A records whether each original criterion is satisfied or is superseded by an explicitly documented accelerated qualification using boundary/fault tests and live canary evidence. Do not call simulated time “seven days of production” or silently omit a criterion. Complete remaining observation alongside work on other features; any retained wait needs an owner, start/end time, due action and a durable continuation.

Promotion criteria include zero duplicated external actions, zero lost accepted promises, correct account isolation, exact feature-state coverage and no unresolved release-blocking regression. Compare ordinary latency, error rate, model usage and queue behavior with the captured baseline; investigate material regression rather than substituting arbitrary green health checks.

**9. Deploy in dependency order and verify every running target**

The sequence is dependency-driven; no fixed multi-day delay is required for unrelated features. Do not estimate completion time until the APNs, runner and device prerequisites are known.

| Phase | Work | Exit condition |
|---|---|---|
| 0 — Inventory | Read versions, configuration, overrides, pending work and available external prerequisites | Every registry row and intended runtime is assigned; actual blockers are identified |
| 1 — Prepare in parallel | A: controls/propagation/harness; B: chat/plans/learning; C: routine migration/gaps; D: APNs/native integration | Reviewable code and lane evidence ready; no shared-file races |
| 2 — Integrate support release | Merge compatible support fixes, diagnose capabilities, build/qualify matching app and tenant host | Exact candidate and runtime components agree; activation command is proven |
| 3 — Canary availability | On a controlled account enable foundational runtime flags, waits/holds, bindings/accounts/streaming; then dependent schedules/checks/follow-ups; then all stop kinds, client controls and completed push | Entire matrix works on real supported paths; integrated score and no-duplicate checks pass |
| 4 — Persist shipping state | Merge the final all-on defaults and deployment configuration; reconcile stale technical overrides | Actual defaults and effective values match the manifest; automatic deployment is verified |
| 5 — Existing and new deployments | Activate the owner target, then remaining enumerated tenants in bounded batches; verify a fresh account and a replacement/woken tenant | No intended runtime is left on an old image, off/log flag or unverified behavior |
| 6 — Close | Complete soak/observation, retained due actions and evidence review | All mandatory targets verified; any unavailable external capability is reported as incomplete, never hidden |

Keep independent features moving while a prerequisite is unavailable. Final remote-push defaults/rollout must not be used to claim push works before D's implementation and credentials are in place.

For the standalone app:

1. Persist target environment configuration in the deployment source, not only a developer shell. Inspect and reconcile stale runtime overrides and secret-backed env entries by name without exposing values; explicit off/log values override new on defaults.
2. Ensure candidate main contains the currently deployed feature set, then use the existing `.github/workflows/staging.yml` release path and immutable image verification. The workflow automatically runs on main pushes and does not run the product suites. Required checks must already qualify the candidate.
3. Verify the snapshot, image digest, manifest, frontend hashes, effective flags and authenticated behavior after deployment. A healthy process and matching SHA alone are insufficient.

For isolated Fly/Docker tenants:

1. Put valid target values on the actual provisioner. A platform/gateway-only environment change does not configure tenant apps. Qualify both the provisioner and tenant host containing the forwarding implementation; the current path is `lib/flag-env.ts` → `platform/fly-tenants.ts` or `docker-tenants.ts` → `runtime/host.ts`.
2. Support the additional non-registry UI/handoff gates explicitly through a narrow allowlist when required. Never expand forwarding to the entire environment or unrelated credentials.
3. Confirm a fresh tenant receives the desired values inside the nested app, not merely at the outer machine. Verify credentials/profile transport and compatible companion/runner versions.
4. Existing tenant environments are not refreshed by restarting their machines. Use the existing operator environment-update path with the qualified image and preserved owned volume. Coordinate admission/draining and pending-work recovery before maintenance; do not interrupt uncertain writes merely to speed up rollout.
5. On the appropriate operator runtime, use the existing commands below with concrete privately captured values. Plan before queue; queue starts maintenance. Each command block uses separate invocations so the resulting operation ID is inspected before polling.

```sh
node server/dist/platform/environment-cli.js plan --tenant "$ACTIVATION_TENANT_ID" --kind update --image "$ACTIVATION_HOST_IMAGE" --output "$ACTIVATION_PLAN_FILE"
```

```sh
node server/dist/platform/environment-cli.js queue --plan "$ACTIVATION_PLAN_FILE"
```

```sh
node server/dist/platform/environment-cli.js status --id "$ACTIVATION_OPERATION_ID"
```

6. Recheck effective flags, account overrides, runtime generation, browser/CLI capability versions and pending-work behavior after the update. Persist and verify the same configuration through suspend/wake and a later replacement. Do not clear migration holds or fabricate image qualification evidence to make a target eligible; report held targets separately.

Apply account override changes using the audited operator interface, scoped by tenant/account and exact flag names. Set the intended technical overrides on or remove only identified obsolete ones when the resulting inherited value is proven on. Do not run an unscoped `DELETE FROM feature_overrides`. Re-read from the running process immediately and after restart. Final rollout verification must catch any stale per-kind completion-check override.

**10. Make rollback preserve accepted work**

Before each activation operation retain the exact old modes, account settings, image digest, source SHA, runtime generation and pending-work counts. Retain new execution records when reverting configuration.

For a failing feature, stop new admissions for the affected capability, preserve already accepted waits/occurrences/follow-ups, and let known-safe in-flight work settle or visibly reconcile it. Fix the forward path or roll back only to a compatible image. Never erase dispatch evidence, reset completed jobs to queued, replay an uncertain external action, or restore an old database without reconciling effects since the snapshot.

Dependency-aware rollback matters: disabling waits while job wakes or plan continuations depend on them can strand promises; disabling occurrences while follow-ups depend on them does the same. Roll back dependents together or retain a drain path. Maintain actual schedules and explicit user settings. `off` is a rollback mechanism, not a substitute for finishing activation after a fix.

For a regression, record the failing probe, affected targets, temporary mode, owner, repair commit and next verification action in the ledger. Resume the rollout after the repair passes. Never report a rollback target as fully activated.

**11. Copy-ready agent assignments**

**A — Coordinator:** “Execute docs/feature-activation/plan.md. Start from current origin/main and record the base. Own activation metadata, effective-state diagnostics, idempotent inspect/plan/apply/verify/revert tooling, source/env/account override reconciliation, tenant propagation and the final all-on defaults. Assign B, C and D with the file ownership in the plan. Correct tests that assume unset means off. Integrate support changes before the default-on merge because main auto-deploys. Verify the actual standalone and tenant runtimes and fresh-account inheritance. Keep a per-target ledger and finish with 27/27 verified product features plus boot and four stop kinds; do not declare completion from merged PRs or fake-provider results.”

**B — Chat, plans and learning:** “Implement and qualify your rows in targets.json on current main. Own loop.ts, retry/restart/Stop/steer/compaction, final-claim publication, account bindings/profiles/backup and tenant streaming. Work with C on shared loop hooks. Reproduce the production-default paths, named-profile routing, safe Retry and durable steering. Validate the owner's existing learning, curation and supervision settings and actual review-to-context lifecycle without widening review eligibility. Provide focused tests and real controlled canary receipts. Preserve billing routes, budgets and per-user choices.”

**C — Routines, waits and jobs:** “Implement and qualify your rows in targets.json. Resolve the deferred #407 findings against current main, supply a usable check-first source authoring surface, and qualify populated-database switch-on/restart/rollback behavior. Test accepted promises, source cursors, DST and overlap, safe test runs, queue saturation, limit-reset admission and real background-job notes/wakes. Coordinate account-aware job tool schemas with A/B. No duplicate external actions, silently lost work or substantive reports hidden as quiet. Return migration and canary evidence for each row.”

**D — Native and push:** “Implement and qualify the native notification, connect-prompt and remote-push rows. Complete the real APNs sender/startup path, secure credential integration, iOS registration and account lifecycle, signed entitlements, local/remote deduplication and physical-device closed/background-app behavior. Preserve recent Mac/iOS signing, voice and control fixes. Verify installed native builds and companion capabilities. If an Apple credential or device is unavailable, report the precise dependency and finish all independent work; never treat remote_push=on with a null/fake sender as delivered.”

Every agent's handoff contains changed files, commit SHA, exact tests/probes, evidence location, effective feature state, outstanding dependencies and the next executable step. Agents continue through fixes and verification within their assigned scope. A timed observation must have a durable resumption mechanism supported by the execution environment; do not merely promise to return later. Test notifications and business-action fixtures use test-owned destinations; no general authorization to message unrelated people is created by this plan.

**12. Final completion receipt**

The final report includes the actual main SHA and image digests; native build versions; target deployment/account counts; a 27-row effective-state and behavior table; boot and four stop-kind results; learning/supervision/handoff/UI capability results; new-account and existing-tenant restart verification; default-mode parity score and duplicate counts; real APNs device evidence; retained rollback operation IDs; and any remaining exceptions with owners.

If 26 features work and push lacks its credentials, the result is “26 verified, remote push blocked on [exact prerequisite], task incomplete.” If a feature is on but has no usable configuration surface or its current client cannot invoke it, it is not verified. If every mandatory row works and optional user preferences remain intentional, report those preferences separately rather than silently changing them.

Relevant sources: [flag registry](https://github.com/agenticwizzard007/grokbot-clone/blob/23f84f24/server/src/lib/flags.ts), [tenant update procedure](../tenant-recovery-operations.md), [release workflow](../../.github/workflows/staging.yml), [parity qualification](../../tests/parity/README.md), [learning lifecycle](../hermes-learning-source-map.md), [push implementation gap](https://github.com/agenticwizzard007/grokbot-clone/blob/23f84f24/server/src/push/sender.ts), [routine deferred findings](https://github.com/agenticwizzard007/grokbot-clone/pull/407), [flag propagation repair](https://github.com/agenticwizzard007/grokbot-clone/pull/406).
