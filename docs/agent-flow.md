# Agent flow model v2

Flow is a server projection of one bot's saved definition and recorded runtime. An account's connected apps are availability, not evidence that every bot uses them. A new coordinator therefore has no app nodes unless its definition references an app or it has called that app. A trading bot can show GitHub while Gmail connected on the same account appears on neither flow.

`GET /api/bots/:id/flow` keeps its existing session, ownership check, ETag and `bot_flow_cache`. `v` is now `2`; `version` remains a monotonically increasing per-bot cache version. A matching input hash cannot reuse a v1 model. Definition changes and runtime observations participate in the fingerprint. Reads run in one local transaction, without provider requests, scheduling work or starting an agent.

The server retains all nodes. The web chart initially displays five per lane and expands the remainder in place. Each empty lane has an explicit `emptyText`; Triggers also reports when there are no routines. The chart stacks at 390 pixels and uses a wrapping grid on larger containers. Purpose is a header, never an output.

| Lane | Authoritative evidence |
| --- | --- |
| Triggers | This bot's `routines`, `routine_executions`, `routine_occurrences`, `routine_followups`, activation intent/errors and `routine_event_receipts`; routine source checks; primary-bot check-ins and scoped `proactive_due_slots`; incoming handoff links; human message rows and linked messaging channels. |
| Connections and tools | This bot's transcript calls, including job-backed and internal calls, and `tool_dispatches`; explicit toolkit references in routine prompts/checks, skills and the setup purpose/resources/workflows. Exclusions are not integrations. Account connection snapshots supply status only. MCP requires explicit assignment or an actual call, including older tool revisions. Used built-in tools are grouped. |
| Sources | Routine prompt sources and structured source checks, recorded read calls, uploaded attachments and incoming knowledge grants. `routine_check_ticks` and event receipts supply ingestion times where recorded. |
| Reasoning and learning | Plan uses the bot's effective model selection and saved effort. Act shows the applicable account approval level, computer approval preference, bot-specific/saved used-tool policies and pending step approvals. Check shows the actual account stop-gate modes. Learn merges learning defaults, account settings and bot overrides, then shows reviews, learning state, proposal counts and the latest promotion. Skills include revision counts and last use. |
| Memory and knowledge | Active bot memories and last write; grants in both directions; knowledge use receipts; coordination request/result directions and report history. |
| Handoffs | Bot-owned links, active loops, recent handoffs in the last 30 days and the last recorded status/error. |
| Outputs | Bot-owned `output_artifacts`, final `run_outputs`, tasks, artifact deliveries and sent messages. File manifests deduplicate against artifact identity. Delivery destinations use the recorded channel and masked phone suffix, or the saved chat destination. Account messaging links alone create no output. |

Each node has a stable ID, kind, public label, target route, state, nullable `lastRun`, `nextRun` and `lastError`. Additional facts can include `lastStatus`, `lastUsed`, `lastWrite`, `lastEvent`, `lastIngest` and labeled configuration details. States are `ok`, `running`, `error`, `paused` and `attention`, rendered as “Needs attention”. Unknown timestamps remain null. A completed run does not, by itself, prove source ingestion. Connection status can be unknown until the existing connection reader records a snapshot.

Schedules use Croner and the scheduler's `dst_unified` calculation. Active durable occurrences and promised followups can precede the next cron slot. Paused routines have no next run; failed event activation remains an error. Next times are scheduled opportunities, subject to the scheduler's existing capacity, activity and overlap gates. Event routines are the stored bindings for Composio subscriptions and webhook delivery; Flow does not invent another webhook definition.

Proactive check-in settings are account-owned but assigned to the visible primary bot. They appear only for that bot; slot history is joined through its jobs or synopsis records. Approval levels and turn-stop gates are currently account settings, clearly labeled as such. The chart does not claim that these controls are per-bot overrides.

Agent-authored steps are used only when `agent_steps_hash` matches the current instructions, skills, routine definitions, setup and model configuration. Otherwise instruction-derived first clauses are labeled “From instructions”, cut at a word boundary with an ellipsis at 60 characters. They supplement the configured plan/act/check/learn nodes. No agent is run to construct Flow. Refresh retains the existing explicit summary request route and cooldown.

Selecting a node opens the shared accessible modal with runtime details and a route to the relevant bot settings, activity, artifact, handoff or loop. The modal contains keyboard focus, supports Escape and restores focus. State is text as well as color. Dates include the display timezone. Flow refreshes after relevant events, on focus and every 30 seconds while visible.

## Per-bot tabs

Activity previously counted runs by filtering the capped account `/api/jobs` response. It now reads `GET /api/bots/:id/runs`, which independently requires a session and validates ownership. It unions `routine_executions` with `agent_jobs`, excluding jobs already represented by an execution or continuation mapping. The response includes trigger, status, redacted error, duration, exact total and last-seven-days count. `limit` is 1 to 100. `cursor` is an opaque `(created_at, id)` keyset cursor; `next` is null at the end. Recent `activity_events` have a separate `eventBefore` ID cursor and `nextEvent`, preserving events with equal timestamps. The existing live event feed was already bot scoped and remains in use.

Setup's instructions, manifest and saved resources were already fetched by bot. Its new “Apps this bot uses” section uses the same server Flow derivation, including connection status and last use. Suggested integrations remain explicitly separate from usage.

Artifacts already supplied `botId` to the paginated library. The server now also validates ownership of that filter before reading, and the web surface resets its files, filters and open artifact when the bot or account changes. Computer file browsing already validates ownership and passes the bot ID to the file service. FilesSummary already requests that bot's artifacts.

Settings already loads/saves the selected bot's general controls, routines, skills, memory and learning overrides. The account permission links are intentionally account settings and labeled accordingly. Tasks already requests the selected bot's tasks and scopes attention items. These readers were audited without changing their semantics.

## Verification and evidence

The offline fixture has two bots on one account with Gmail connected: Quinn with no routine or app usage, and Trading Agent Builder with a cron, event binding, skill, memories, an outgoing knowledge grant and non-Gmail tool calls. Every lane differs. Tests also cover cross-account reads, cache migration, paused/failed states, DST, durable next fires, MCP assignment and historical calls, learning, source ingestion, outputs and pagination beyond 200 unrelated jobs.

Commands:

```sh
npm run typecheck
node --import tsx --test tests/agent-flow-v2.test.mts tests/handoffs/unit/flow.test.mts tests/live-activity.test.mts tests/artifact-collaboration.test.mts
node --import tsx --test tests/handoffs/integration-i.test.mts
node tests/agent-flow-v2-ui.mjs
npm run build -w web
```

Browser tests cover the real application at 1280 and 390 pixels, node details and keyboard focus, bot switching, Setup, Activity, Artifacts and the proactive settings link. Full-chart snapshots are captured in `.context/agent-flow/` and copied to `docs/screenshots/agent-flow/`. The viewport is enlarged vertically only for full-chart capture so the app's scroll container cannot clip the image. These are local fixtures, not production-account screenshots.

![Quinn at 1280 pixels](screenshots/agent-flow/quinn-1280.png)
![Trading Agent Builder at 1280 pixels](screenshots/agent-flow/trading-1280.png)
![Quinn at 390 pixels](screenshots/agent-flow/quinn-390.png)
![Trading Agent Builder at 390 pixels](screenshots/agent-flow/trading-390.png)
