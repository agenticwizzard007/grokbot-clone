# Chat, model and learning activation qualification

This support change was prepared from `23f84f24641d9494a7683b95452450b493382e2c`. It does not change shipping flag defaults or account preferences. Deployment and live behavior receipts are separate from these isolated tests.

## Runtime repairs

Automatic learning captured `foregroundEpoch` before `beforeForegroundTurn` advanced the epoch. Every normal completed chat then looked stale to the learning consumer. Return the execution epoch from that fence's transaction and retain it in the loop. This also prevents a newer admission from lending its epoch to an older completion while the caller awaits the fence. Later foreground work still invalidates stale completion snapshots. API, Claude and Codex chat are eligible under the existing learning contract. The routine/workflow, temporary, interrupted, recursive and disabled-review filters are unchanged, as are budgets and model routes.

Stop gates already buffered stored message rows, but operational API deltas and CLI previews could publish the rejected claim over SSE first. Suppress reply drafts whenever any stop-gate kind resolves to on. The complete response is checked before publication. Plain transport progress remains live. Off/log diagnostic modes retain previews. Text adapters receive only accepted public rows.

## Maintained probes

`tests/feature-activation-chat.test.mts` uses a disposable database, all registry environment values on, zero account flag overrides and a local Responses server. It covers delayed rejected text, real completion through the review outbox, a persisted sourced memory, future context use, account isolation, and iMessage/SMS/WhatsApp delivery using a test-owned adapter.

`tests/native-review-subscription.test.mts` uses the real authenticated local bridge and subscription adapters with all registry environment values on. Both Claude and Codex complete chat through the normal loop and create automatic review intent. Delayed CLI previews stay unpublished until acceptance while progress remains live. Configured API endpoints record attempts and must receive zero fallback requests.

`tests/retry-429-stream.test.mts` checks cut-stream recovery with stop gates explicitly on and off. The compatibility tests select off explicitly where they need old behavior. The central flag suite owns the shipping-default assertion.

The mapped chat suites cover transient and rate-limit retry, Stop during backoff, one dispatch per action, scoped holds, named profiles, pinned bindings, backup via `other_plan`, compaction thresholds, overflow recovery, steering and keyboard/touch controls. The 72-case stop-gate corpus has 34 positive and 38 negative examples; qualification requires zero false positives and zero misses without changing those labels.

Learning lifecycle/promotion suites additionally cover proposals, protected skills, source fencing, approval, history, rollback and curator consolidation. Coordination lifecycle/boundary suites cover silent review and prevention of a self-wake loop. Owner choices and live model behavior need separate coordinator receipts.

## Reproduce

```sh
node --import tsx --test --test-concurrency=1 tests/feature-activation-chat.test.mts tests/native-review-subscription.test.mts
node --require ./tests/with-all-flags.cjs --import tsx --test --test-concurrency=1 tests/turn-retry.test.mts tests/retry-429-stream.test.mts tests/limit-notice.test.mts tests/chat-restart-recovery.test.mts tests/stop-gates.test.mts tests/stop-gates-on.test.mts tests/per-bot-binding.test.mts tests/turn-steer.test.mts tests/composer-steer.test.mts tests/overflow-recovery.test.mts tests/window-compaction.test.mts tests/backup-plan.test.mts tests/plan-accounts.test.mts tests/tenant-stream.test.mts tests/codex-progress.test.mts
node --require ./tests/with-all-flags.cjs --import tsx --test --test-concurrency=1 tests/native-learning-lifecycle.test.mts tests/native-learning-promotion.test.mts tests/native-learning-coverage.test.mts tests/native-learning-correction-errors.test.mts tests/native-coordination-lifecycle.test.mts tests/native-coordination-boundaries.test.mts
npm run typecheck
npm run build
node tests/composer-steer-ui.mjs
node tests/per-bot-binding-ui.mjs
node tests/plan-accounts-ui.mjs
node tests/limit-notice-ui.mjs
```

The legacy mapped suites include explicit diagnostic configurations; a preload alone is not evidence of all-on behavior. The new activation and subscription probes above set and exercise all-on runtime configuration directly.

## Integration dependencies

CB-A owns graceful drain, checkpoints and resumption. Qualify restart and steering on top of its release; do not duplicate that implementation here. A owns neutral flag metadata, default promotion, migration table classification and deployment. C owns goal/workflow wait-resume and handoff receipts. D owns signed native clients and physical-device qualification. A passing shared SSE boundary is not a native-device receipt.

No production verification timestamp belongs to a fake-provider result. Preserve the deployment freeze and leave final live canaries, owner settings and tenant provisioning in the coordinator's rollout ledger.
