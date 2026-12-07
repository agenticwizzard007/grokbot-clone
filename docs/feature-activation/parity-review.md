# Checkpoint parity qualification dependency

The shutdown and restart qualification remains an external dependency on CB-A2 branch `cb-durable-fix1`. The coordinator requires its `RESUME FIX VERIFIED` receipt before the activation PRs merge as a batch. This PR must not merge or deploy before that freeze is lifted.

The parity scenario source and the real-process SIGTERM assertions are unchanged from the recorded main base. The SIGTERM fixture explicitly calls production `installShutdown()` before signaling, as the server entrypoint does; importing the companion module only registers a participant. Its exit-0 and clean-stop assertions and timeout are unchanged. Keep all 36 scenarios, scored dimensions, weights, the 0.99 activation mean, per-item report checks and no-duplicate invariants. Do not substitute detector edits or a shortened shutdown fixture for the product repair. Earlier exploratory parity receipts with different startup/detector fixtures are superseded and cannot qualify this candidate.

A owns the neutral flag runner and final shipping-default contract. `defaults` clears forced flags; `all-flags`, `all-off` and `log` set explicit inventory modes. Defaults and all-flags enforce the unchanged 36-scenario cohort, mean at least 0.99 and every applicable no-duplicate check. Off/log are compatibility controls, not release passes.

After CB-A2 supplies the verified shutdown/resume repair, the coordinator must integrate it with A/B/C/D and rerun feature flags, both release parity modes, the reports and checkpoint/native contracts on that exact candidate. The nested execute_code model-history invariant also remains required; external calls executing once does not permit extra unpaired model outputs.

`npm run test:activation-chat` is the integration command for B's API/CLI learning and publication fixtures; B #453 supplies the new suite. A-only source is not the complete release candidate. Qualification commands, source identities and live verification scope belong in the private release receipt.
