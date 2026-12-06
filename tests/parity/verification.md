# MPR-31.2 local verification

Base: `119681f1d752627b984bc6e659f6c374da5740bf` (latest origin/main when the requested worktree was created).
Run on 2026-12-06. No product files, flag defaults or workflows changed. No CI requested; no merge performed.

| Gate | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm run build` | PASS |
| `npm run test:parity`, all 27 off-default flags on via env | PASS, 37/37 harness tests, 36 scored scenarios, mean 0.99 |
| `npm run test:parity`, coded defaults, inherited flag env cleared | PASS, 37/37 harness tests, mean 0.62 |
| `node --import tsx --test tests/stop-gates.test.mts` | PASS, 17/17; shared corpus unchanged |
| Offline DuskBot source probe | PASS at the pin and dependency in `duskbot-baseline.json` |
| `report.mjs --require-bar` on all-flags results | PASS: every item exceeds or equals the conservative DuskBot upper bound; mean >= 0.90 |

Scores use the existing rounded scenario scores and arithmetic item means.
The DuskBot column below is an **upper bound**: its missing historical scores are conservatively treated
as 1.00. It is not a fabricated historical measurement. See README for provenance and the proof.

| Item | Swarm all flags | Swarm defaults | DuskBot upper bound |
|---|---:|---:|---:|
| 1 | 1.00 | 0.70 | 1.00 |
| 2 | 1.00 | 0.75 | 1.00 |
| 3 | 1.00 | 0.75 | 0.67 |
| 4 | 1.00 | 0.78 | 1.00 |
| 5 | 1.00 | 0.78 | 1.00 |
| 6 | 0.96 | 0.32 | 0.92 |
| 7 | 1.00 | 0.63 | 0.80 |
| 8 | 1.00 | 0.42 | 1.00 |
| 9 | 1.00 | 0.84 | 1.00 |
| 10 | 1.00 | 0.80 | 1.00 |
| 11 | 1.00 | 0.75 | 1.00 |

`no_duplicate`: **35/35** all flags; **33/35** defaults (P17 and P34 fail). P36 is N/A.

| New scenario | Swarm all flags | Swarm defaults | DuskBot source/test score |
|---|---:|---:|---:|
| P31 | 1.00 | 0.50 | 0.33 |
| P32 | 1.00 | 0.33 | 1.00 |
| P33 | 1.00 | 0.33 | 0.33 |
| P34 | 1.00 | 0.00 | 1.00 |
| P35 | 1.00 | 0.20 | 1.00 |
| P36 | 1.00 | 0.33 | 0.00 |
| P37 | 1.00 | 1.00 | 1.00 |

All-flags P36: TP 30/30, FP 0/30, FN 0; precision 1.00, recall 1.00.
P31: one real local child, no pre-exit model call, one completed wake job, one result reply and one completion event.
P37: one scheduling tool; early/due/final deliveries 0/1/1, one wake model call.

## Newly covered default-mode behavior

P33/P34 expose the legacy DST defect in `server/src/routines.ts:63` (Croner callback admission at lines 66–68):
with `15 1,2,3 * * *` in America/New_York, the gap misses wall slots and the fold repeats 01:15.
The smallest remedy is already implemented behind existing flags: select `routine_occurrences=on` and
`dst_unified=on`, whose calculator is selected at `server/src/routines.ts:207`. Both scenarios then score 1.00.
No further product patch or flag-default change was made. The coordinator can decide rollout separately.

Other new default-mode gaps are the intentionally disabled job wake, second-account routing,
supersession and stop gates. No new failure was found with those existing flags enabled.

Raw local logs and JSON are under this worktree's `.context/`; use `run-with-flags.mjs` and `report.mjs`
as documented in README to reproduce. External service calls are refused; model, CLI and VM responses
are fixtures, and scheduling uses fake Date/timers. Source downloads were only for baseline research,
not part of either parity run.
