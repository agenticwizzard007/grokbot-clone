# Activation operator

Deploy the support release only after the coordinator lifts the deploy freeze. Main pushes deploy automatically. The final default-on commit is separate and must land after the supporting lanes and prerequisites qualify. Never use this procedure to interrupt active work.

`plan.md` is the supplied plan verbatim. The companion inventory retains all 27 product names, boot and four explicit stop kinds. `targets.json` adds suite mappings, non-registry ownership/probes and source gate classifications. `environment-audit.json` inventories direct environment reads and literal configuration getters; these classifications do not authorize enabling test controls or changing authentication.

The application opens `SWARM_ACTIVATION_SOCKET=/data/operator/activation.sock` after normal startup. This is a Unix socket, with mode 0600, inside an operator-owned directory. There is no TCP listener or HTTP application route. Run the CLI as the application's OS user (or root) inside the serving machine. The nested tenant host writes the same socket setting and its qualified `release.appImage` as `SWARM_APP_IMAGE` inside its application container; run the CLI in that container. The CLI never imports the database or reads its own environment as evidence of the server's flags.

The default inventory is compiled into the CLI. The socket authenticates using OS access control. Socket paths are not credentials. Do not forward APNs secrets, operator credentials, scheduler test controls or entire environments from the provisioner.

## Commands on the serving machine

Set `ACTIVATION_ACCOUNTS` to a comma-separated list of explicitly selected account IDs from the private rollout ledger. Keep identifiers and receipts in private operator storage, never in a commit or PR. Each command below is a separate invocation. Save stdout privately if no output file is supplied.

```sh
node server/dist/ops/activation-cli.js inspect --socket /data/operator/activation.sock --accounts "$ACTIVATION_ACCOUNTS" --output /data/operator/inspect-before.json
```

Inspection reports the serving instance, source/build hashes, image identity and generation, normalized default/environment/account/per-kind state, dependency readiness, pending counts, and effective UI/handoff choices. Invalid environment values are marked without echoing them. Boot is process-scoped: account overrides cannot turn on process diagnostics. Reconcile an off boot environment before planning.

```sh
node server/dist/ops/activation-cli.js plan --socket /data/operator/activation.sock --accounts "$ACTIVATION_ACCOUNTS" --reason 'Approved feature activation' --output /data/operator/activation-plan.json
```

The default plan selects all registered technical flags and all four stop kinds for on. `--changes /data/operator/changes.json` can instead select exact known names and modes. It never changes preferences, credentials, auth, billing, schedules or business data. The immutable plan includes the before snapshot and dependencies; its changes map defines the after values. Plan files use exclusive creation and mode 0400; they cannot be overwritten by the CLI. The same plan and digest are recorded in the private database ledger.

```sh
node server/dist/ops/activation-cli.js apply --socket /data/operator/activation.sock --plan /data/operator/activation-plan.json --output /data/operator/applied.json
```

Apply rejects unknown/tampered plans and changes to the process instance, release identity, relevant environment/settings or account overrides. All selected changes in this tenant application are one transaction. It records an operation ID, time and reason. Replay returns the prior operation without applying it twice. A tenant process refuses foreign accounts. Repeat separate plans per tenant and retain the finite private target ledger, including suspended and held tenants.

Prepare three private JSON inputs for verify:

- `expected-runtime.json`: the qualified `runtime` object from inspection, with a full source SHA, frontend/server hashes, digest-pinned image identity (`registry/path@sha256:<64 hex>`) and generation. Compare these to the deployment release manifest and the host's image digest before accepting them. Do not populate this from an unrelated healthy process.
- `required-accounts.json`: the complete account-ID array for this tenant/application's private rollout ledger, not just a successful canary subset.
- `behavior-receipts.json`: one receipt per account and flag, including boot and each stop kind, plus every `additionalCapabilities` row with `activationRequired: true` in the reviewed inventory. This includes learning, curation, supervision, goals/workflows, browser/native access, voice, subscription transport, vault and messaging as well as UI/handoffs/scheduling. Operational metering controls are inventoried with `activationRequired: false`; they are not silently enabled. Each receipt has `account`, `feature`, `status: "verified"`, `source: "live"`, `dependenciesVerified: true`, a private durable `evidence` location, ISO `verifiedAt`, and the exact current `runtime` object. Evidence must substantiate the target's probe and external prerequisites. Never use fixture timestamps or fabricated evidence. For UI or handoff preference rows only, status `user_opt_out` is accepted when the running effective account choice is disabled and deployment availability is on; retain the evidence of that choice. Technical flag rows always require verified behavior.

```sh
node server/dist/ops/activation-cli.js verify --socket /data/operator/activation.sock --accounts "$ACTIVATION_ACCOUNTS" --expected /data/operator/expected-runtime.json --targets /data/operator/required-accounts.json --receipts /data/operator/behavior-receipts.json --output /data/operator/verification.json
```

Verify exits nonzero for incomplete names/targets, off/log or invalid environment, missing dependencies, mismatched or absent immutable release identity, old-process receipts or incomplete behavior evidence. It checks all four stop kinds independently. A configured APNs transport and registered device are required, and still do not substitute for a physical-device receipt. `--manifest` accepts a private copy of the reviewed target manifest. Verification is scoped to this running application; the coordinator must collect successful receipts for every runtime in the deployment ledger. It does not claim that a fake provider test qualifies a tenant host, bridge, native client or physical phone.

```sh
node server/dist/ops/activation-cli.js revert --socket /data/operator/activation.sock --id "$ACTIVATION_OPERATION_ID" --reason 'Restore captured settings after failed probe' --output /data/operator/reverted.json
```

Revert restores only the captured override rows, retains audit/execution records and is replay-safe. Pending diagnostics include waits, waiting/queued follow-ups, occurrence and check cursors, held executions, pending job notes/wakes, undelivered reports and C's reset-event ledger. Admitted occurrences remain in history after settlement: they stop counting as pending only when the matching owned routine, occurrence/revision, execution and bound job prove terminal settlement with finish receipts. Missing or inconsistent lineage remains pending; missing lineage tables produce an unknown count. Inspection never deletes or closes occurrence rows. The operator resolves reset account keys with read-only queries; it never invokes the profile-migrating runtime helper. Missing reset schema or ambiguous account mapping is unknown and blocks rollback. It refuses changed runtime/settings and refuses any rollback with missing pending counts or accepted unsettled work. Settle known-safe work or use the lane's qualified admission/drain mechanism first; no force bypass exists. After a restart or source change, inspect and create a new reviewed plan using the captured modes instead of overwriting new state. Never restore a database snapshot over effects that have occurred since it.

## Qualification and limits

The interface reports that scheduler startup completed, not a continuous health proof of every loop. The scheduling behavior receipt must show actual due work completing. Model accounts, companion transport, OS grants, and protected user preferences also require lane receipts. Unknown readiness remains incomplete.

`tests/activation-operator.test.mts` exercises isolated accounts, immutable plans, stale/tamper rejection, replay, rollback preservation, verify failures, and real CLI/socket inspection with a conflicting CLI environment. Tenant tests exercise actual Fly/Docker launch configuration and nested app environment creation. Neither is production evidence.

The source audit found four direct accountless `flagMode` checks: `computer-job-tools.ts` schema offering (C fixes account scope), and fast paths in `waits.ts`, `job-notify.ts`, and `push/dispatch.ts`. The latter three inspect non-off account overrides before skipping. C additionally owns accepted-work drain semantics. Boot explicitly uses the system identity. Per-account diagnostic reads never use the accountless fast paths.

UI forwarding is deliberately narrow: `UI_CUSTOMIZATION`, `UI_ADAPT`, `UI_AGENT_WIDGETS` accept on/off; `HANDOFFS_DISABLED` accepts 0/1. Staged adaptation cohorts and staff lists are not silently forwarded. Scheduler test controls and APNs credentials do not cross this boundary. Existing tenant environments are unchanged until an explicit qualified environment-update operation; restarting an existing machine does not refresh them.

Historical seven-day scheduler and three-day reset-parser criteria remain unresolved until the coordinator records existing observations or an explicit accelerated qualification with boundary/fault tests and live canaries. No simulated elapsed time is described as production observation. No background continuation or deployment is scheduled by this PR.
