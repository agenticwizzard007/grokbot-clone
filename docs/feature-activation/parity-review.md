# Checkpoint parity qualification

The merged #445 recovery mechanism resumes the original job and publishes an app-update notice. A checkpoint requiring review offers Resume, which verifies the original job; it must not offer a fresh routine rerun.

The parity fixture now calls production `initDurableJobs()` so recovered queued jobs are actually scheduled. P01 requires completion of the original chat job with one model call, one job and at most one notice. P29 requires the original routine execution/job to complete once and an explained automatic resume. Both accept the explicit app-update wording as an explanation of restart recovery.

P30 exercises the authenticated action shown by CheckpointCard. Anonymous Resume must fail. Owner Resume must retain the same job/run, enter read-only verification, refuse an attempted shell write, preserve the original external dispatch once, and return to waiting with no finished timestamp and one checkpoint notice. A field containing a checkpoint identifier alone cannot satisfy the safe-way-forward criterion. The scenario still requires zero automatic model calls following the uncertain write.

The 36 scenario identities, scored dimensions, weights, mean/per-item bar and no-duplicate requirement are unchanged. These detector updates replace obsolete retry/rerun metadata checks with observable behavior. CB-A #455 waiting-state repair is a required dependency. C's checkpoint/approval overlap protection must also be integrated before release qualification.

`npm run test:activation-chat` is the integration command for B's API/CLI learning and publication fixtures; B #453 supplies the new suite. A-only source without B is not a complete release candidate.

Qualification commands and candidate identities belong in the private release receipt. A successful process exit is not a passing parity receipt: `run-with-flags.mjs` enforces the complete 36-scenario bar in defaults and all-flags modes.
