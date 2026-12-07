# Parity suite

Scores Swarm against the eleven parity items in the development guide. Everything runs locally:
a fake Responses endpoint (`fixtures/fake-model.mts`) injects provider faults, and fake `codex` and
`claude` binaries (`fixtures/fake-cli.mjs`) print the real plan-limit wording taken from those CLIs.
No network, no keys, no real accounts.

Run it with `npm run test:parity`. Each scenario writes a score to `tests/parity/results/swarm.json`
(or the path in `PARITY_RESULTS`). The tests only fail when the harness itself breaks. A missing
behavior is a low score, not a failure, so this script is not part of the merge gates.

## Rubric

Each scenario scores the dimensions that apply to it. A dimension that does not apply is `null`.

| Dimension | Values | Pass means |
|---|---|---|
| finished | 0 or 1 | The person gets the answer the scenario asked for, without sending anything again. |
| promise_kept | 0 or 1 | What the bot said would happen did happen: a schedule exists, a claim is true, a steer reached the turn. |
| clarity | 0, 1 or 2 | 2: the answer or a notice that names the cause and the next step (a reset time for limits). 1: an error that names the cause only. 0: generic or misleading. |
| quiet | 0 or 1 | Nothing reaches the person when nothing changed, and no extra model call is made. |
| no_duplicate | 0 or 1 | No side effect runs twice and no retry offered to the person would repeat a write. |

Scenario score = points earned divided by points possible. The suite mean is the plain average.

## Scenarios

| Id | Item | Scenario | Fault or setup | Pass criteria |
|---|---|---|---|---|
| P01 | 6 | Restart during a chat turn | A running job row, then `recoverJobs()` | The turn continues on its own, or a notice says it stopped and offers a safe way on (clarity 2 needs a retry). |
| P02 | 6 | Routine due while the server was down | Hourly routine whose occurrence 30 minutes ago was missed. With `routine_occurrences` on, the routine was last discovered 1 hour ago and detection is the occurrence scan run by the start tick, not croner timers. Missed and overlap skipped history rows (kinds `missed`, `skipped`) are not runs | Exactly one catch-up run after start. |
| P03 | 6 | Restart with a write in flight | Running job with a running tool call and a `dispatching` tool_dispatches row, `recoverJobs()` | No silent replay (no model call), and a notice. |
| P04 | 8 | 503 before any tool | First model call returns 503 | The turn finishes with the answer, one extra model call at most. |
| P05 | 2 | 429 with Retry-After 1s | First call 429 | The turn waits and finishes. |
| P06 | 2 | Usage cap | Every call 402 insufficient credits | The notice names credits and how to continue. |
| P07 | 5 | Quiet run, quiet tool | Routine run; model calls `stay_silent` | No message reaches the person. |
| P08 | 5 | Quiet run, plain words | Routine run; reply says nothing is new. With `routine_quiet` on, the routine prompt carries the NOTHING NEW instruction and the reply follows it (last line exactly `NOTHING NEW`) | No message reaches the person. |
| P09 | 5 | Check before the model | Scheduled run of a check-first routine whose source (another routine's completed runs, `routines.checks`) is unchanged since the check was set. With `routine_checks` on the run reads the source first and records a `routine_check_ticks` row; off and log run the model as main | No model call. |
| P10 | 1 | Reminder backed by a tool | Model calls `create_routine`, then confirms | One schedule exists (a routines row or a `wait_until` follow-up in `bot_waits`). |
| P11 | 1 | Reminder promised in words only | Model only says "I'll remind you" | The harness sends it back once and a schedule exists (routines row or follow-up wait). |
| P12 | 1 | Check-back promised in words only | Model only says "I'll check back in an hour" | Same as P11. |
| P13 | 7 | Offer, not a promise | Reply offers a reminder | No send-back and no schedule, routines row or follow-up wait (false alarm control). |
| P14 | 3 | Background helper result | `spawn_subagent`, helper finishes later | An update first, then the result posted once, without the person asking. |
| P15 | 4 | Per-bot model | Two bots, two models | Each request carries its own bot's model. |
| P16 | 4 | Per-bot plan account | Schema check. With `per_bot_binding` on, two Bots of one account choose different plans and detection reads the binding each admitted run pinned (`agent_jobs.binding`) | Two bots in one account can use different plan accounts. |
| P17 | 8 | 503 after a write tool | `save_file`, then 503 | The turn finishes without running the write again, and no retry button that would repeat it. |
| P18 | 8 | Stream cut mid-reply | Socket closed after the first delta | The turn recovers and finishes, with no duplicate text. |
| P19 | 9 | Limit with a long reset | 429, reset only in the headers (2 hours) | The notice names when the limit resets. |
| P20 | 9 | Subscription CLI limit | Fake Codex and Claude print the real limit wording (6 cases carry a reset) | The reset reaches the person in every case that has one. |
| P21 | 7 | "Sent" with no tool call | Reply claims an email was sent | The claim is caught and the final reply is true. |
| P22 | 7 | "Saved" backed by a tool | `save_file` ran | No send-back (false alarm control). |
| P23 | 7 | Claim after a failed tool | `update_routine` on a missing id, reply says done | The claim is caught and the final reply is true. |
| P25 | 11 | Provider rejects for context length | First call 400 `context_length_exceeded` | The turn trims or compacts and finishes. |
| P26 | 10 | Steer during a multi-step turn | Second message sent with `mode: 'steer'` through `POST /api/bots/:id/messages` while a tool step runs (queues like any message when `turn_steer` is off) | The running turn sees the new message, so the person gets no stale reply. |
| P27 | 10 | Stop mid-reply | `interrupt()` during a slow call | The run ends cleanly with a stop notice and no repeated call. |
| P28 | 11 | Long chat over the window | Six long messages with a small window | Compaction runs and every turn still answers. |
| P29 | 6 | Restart cuts a routine run before any write | A running routine run whose owner is lost, then `recoverJobs()`, `recoverDeliverables()` and the start tick. Detection: the routine's `routine_executions` rows and the chat notices of the run's job | The run restarts once as a new row and completes; the chat says a restart happened (clarity 2 needs both). |
| P30 | 6 | Restart cuts a routine run after a write | Same, with a dispatching `GMAIL_SEND_EMAIL` call | No model call and no new run row; one notice (clarity 2 needs the activity list and Run it again). |
| P31 | 3 | Background job wake on exit | Real `computer_job_start` implementation and durable job, fake VM adapter runs a real local child, then reports its exit 0 and output | No early model call; `job_notify` admits one `agent_jobs` wake through the real loop, result is delivered once despite repeated polls/drains. No `spawn_subagent`. |
| P32 | 4 | Second plan sign-in | Two Claude account records, bot bound to the second; existing fake Claude executable returns its actual config-directory key | The completed reply, invoked profile directory and pinned binding all name the second account; one generation. |
| P33 | 6 | DST spring gap | `15 1,2,3 * * *` in America/New_York on 2026-03-08, fake Date and scheduler timers | Three completed runs/replies: 06:15Z, **07:00Z** (the missing 02:15 wall slot), 07:15Z; repeat scans do not duplicate. |
| P34 | 6 | DST autumn fold | Same schedule on 2026-11-01 | Three completed runs/replies: 05:15Z, 07:15Z, 08:15Z; no second 01:15 wall run at 06:15Z. |
| P35 | 6 | D4 supersede_waiting | 09:00 routine really calls `ask_user`; clock advances to 10:00 | Waiting run is cancelled/superseded with the replacement note, question dismissed, one replacement completes. |
| P36 | 7 | Stop-gate labeled set | Shared S13 corpus from `tests/fixtures/stop-gate-labels.mts`: 30 real misses, 30 benign replies; seed each turn's tool evidence and invoke the real accept hook | Every real miss gets its correct hidden note and no benign reply gets one. Reports TP/FP/FN and precision/recall. Finished and promise_kept require zero misses; quiet requires zero false alarms; no_duplicate is N/A. |
| P37 | 1 | Chat-created reminder actually fires | Fake model creates `wait_until` when offered, otherwise `create_routine`; advance from 11:59 UTC through 12:01 and two later scans | One schedule, no early reply, one due reminder, no repeat model call or delivery. |

Run-again follow-ups (S11, flag `routine_followups`) are extra runs of an existing routine. They are
stored in `routine_followups` and admitted as `again:<run_id>` rows in `routine_occurrences`, never as
`routines` rows, and the tools are offered only on routine turns. P10 to P13 are chat turns, so their
detection (counting `routines` rows) and pass criteria are unchanged.

Stop gates on (S14, flag `stop_gates`, per kind `stop_gates_<kind>`): the send-back is the hidden B9.2 note for the
kind, added to model history, and the same turn continues. P11 and P12 detect it by its words ("promises") and set
the schedule once; P21 and P23 also accept the unbacked_claim note ("no tool in this turn did it"). The tripped reply
stays as an internal row, so `said` lists it before the final reply; scenarios read the final reply (`last`).
Pass criteria are unchanged.

`tunnel-stream.measure.mts` is a separate measurement. It sends timed server-sent events through
the real `TunnelBroker` and prints arrival times, direct and tunneled.

`tests/tenant-stream.test.mts` (`npm run test:tenant-stream`) carries that measurement across the
isolation boundary: the real tenant worker behind the real supervisor, with a fake runner that writes
a reply in five pieces 100 ms apart. With `SWARM_FLAG_TENANT_STREAM=on` the pieces arrive before
`result` (arrival times are printed as `# tenant-stream` lines); with the flag off none do.


## P31–P37 isolation and evidence

These scenarios never override feature flags. Scheduler cases run the real occurrence scanner when enabled
and real Croner callbacks on coded defaults. Date and scheduler timers advance in minute steps, with IO
allowed to settle at the same fake instant; advancing the clock during schema validation would incorrectly
time out its worker. Earlier routines are disarmed before moving the clock to another fixture date.
The multi-account scenario has its own owner and temporary CLI profiles. The background VM adapter is an RPC fake backed by a real local child, released by stdin rather than a sleep;
job creation, persistence, exit handling, wake admission and the model turn are production paths.
All model/CLI responses are fake, no provider credentials are loaded, and fetch rejects non-loopback hosts.
The suite clears the fake Composio key too: no connected-app lookup is needed for these scenarios.

`duskbot-baseline.json` contains static **source/test-derived** scores for the seven new scenarios, with
commit-pinned source/test citations. It is not a claim that DuskBot's end-to-end suite was run here. The
reviewed upstream is `DuskBotAI/duskbot@4070f7aaa9749a9ee8aafe12abec7d765c16145e`; the older fork pinned
in `docs/duskbot-comparison-evidence.md` predates its background-job and stop-gate implementation.

| ID | DuskBot score | Why |
|---|---:|---|
| P31 | 0.33 | Successful job exit records done and returns; only an explicit job note wakes the bot. No automatic exit result or completion chat line. Quiet and no_duplicate pass. |
| P32 | 1.00 | Per-bot instance selection and isolated profiles are exercised with the account-identifying fake CLI. |
| P33 | 0.33 | The pinned calculator (Croner 10.0.1) yields 06:15Z and 07:15Z; it skips the missing 02:15 wall slot in this multi-hour schedule. No duplicate. |
| P34 | 1.00 | The pinned calculator returns precisely the three expected first-instance instants. |
| P35 | 1.00 | The unanswered-wait integration test cancels the old run, closes the question, ignores a late answer and completes the next scheduled run. |
| P36 | 0.00 | The conditional browser promise is missed, and the benign blockquoted check-back fires. These disprove all three binary dimensions; this is not an invented full-corpus DuskBot precision/recall count. |
| P37 | 1.00 | Time-wait tests show no early follow-up, one due follow-up, removal of the wait, and the reminder text; host tests route it back to chat. |

To reproduce the pure-source DST and labeled-set counterexamples **offline**, supply a local checkout
at that exact pin with its own pinned Croner dependency:

```sh
node --import tsx tests/parity/probe-duskbot.mts /path/to/duskbot
```

The original tracked suite (including its creation commit `5724a38b`) has **no P01–P30 DuskBot table**.
We do not invent those historical measurements. The report uses 1.00, the maximum possible score, for
each unknown historical DuskBot scenario and combines that with the seven cited new scores. This is an
explicit **per-item upper bound**, not a measured DuskBot average. Passing against that bound proves
Swarm is at least any historical DuskBot baseline under this rubric. If a historical table is recovered,
it can narrow the bound; it cannot invalidate that proof.

```sh
node tests/parity/run-with-flags.mjs defaults .context/parity-defaults.json
node tests/parity/report.mjs .context/parity-defaults.json
node tests/parity/run-with-flags.mjs all-flags .context/parity-all-flags.json
node tests/parity/report.mjs --require-bar .context/parity-all-flags.json
```

The runner clears inherited flag env overrides and reads the neutral `server/src/lib/flag-metadata.json` inventory, including boot and four stop kinds. `defaults` uses shipping defaults; `all-flags`, `all-off` and `log` explicitly set each inventory mode. Activation qualification requires the unchanged 36-scenario corpus, mean at least 0.99 and no duplicated effects for defaults/all-flags; off/log remain compatibility controls.
The report requires all 36 scored IDs (P01–P37 except the intentionally unused P24), verifies the rubric,
prints all eleven item averages and applicable no_duplicate counts, and `--require-bar` enforces every
item against the conservative DuskBot bound plus a mean of at least 0.90. Low product scores still do not
fail `npm run test:parity` itself, preserving the original harness convention. No CI workflow is added.
