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
