# Checkpoint parity qualification dependency

CB-A2 shutdown/restart repair #463 is merged on main d8002ab1. Qualify that implementation together with all activation lanes before coordinator promotion; a merge alone is not a passing release receipt. This PR performs no merge or deployment.

The parity scenario source and the real-process SIGTERM assertions are unchanged from the recorded main base. The SIGTERM fixture explicitly calls production `installShutdown()` before signaling, as the server entrypoint does; importing the companion module only registers a participant. Its exit-0 and clean-stop assertions and timeout are unchanged. Keep all 36 scenarios, scored dimensions, weights, the 0.99 activation mean, per-item report checks and no-duplicate invariants. Do not substitute detector edits or a shortened shutdown fixture for the product repair. Earlier exploratory parity receipts with different startup/detector fixtures are superseded and cannot qualify this candidate.

A owns the neutral flag runner and final shipping-default contract. `defaults` clears forced flags; `all-flags`, `all-off` and `log` set explicit inventory modes. Defaults and all-flags enforce the unchanged 36-scenario cohort, mean at least 0.99 and every applicable no-duplicate check. Off/log are compatibility controls, not release passes.

With #463 integrated, rerun feature flags, both release parity modes, the reports and checkpoint/native contracts on the exact combined candidate. The nested execute_code model-history invariant remains required; external calls executing once does not permit extra unpaired model outputs. C's independently reproduced cancelled-write cursor replay and tenant connection revision findings also require repaired source and fault-probe qualification.

`npm run test:activation-chat` is the integration command for B's API/CLI learning and publication fixtures; B #453 supplies the new suite. A-only source is not the complete release candidate. Qualification commands, source identities and live verification scope belong in the private release receipt.
