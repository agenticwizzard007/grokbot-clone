# Use a ChatGPT or Claude subscription

Swarm can run model requests through the official Codex or Claude Code CLI using the account holder's subscription. **Hosted mode uses a private CLI profile for each Swarm account.** Sign in once in the embedded terminal and all of that account's Bots can use the connection from desktop, phone, and linked messaging channels. A personal computer does not need to remain online.

Use a ChatGPT account eligible for Codex, or a Claude account eligible for Claude Code (including Max). ChatGPT and Claude have different plan names and allowances. This integration uses the account's existing CLI entitlement; it does not convert a chat subscription into API credits or remove usage limits.

## Connect in the app

1. Open **Settings → Models & access**, select **Claude Code** or **Codex**, and click **Login**. Swarm starts the official CLI in a real terminal embedded in the page.
2. Open the official HTTPS sign-in link printed in the terminal. Codex uses device authorization; Claude uses its subscription login. Complete the provider's browser flow and paste a code into the terminal if prompted. Keep the terminal open until sign-in finishes. Closing it cancels the login process.
3. Swarm checks the CLI's authentication status. A verified subscription login becomes the selected provider for the account. An API-key or unverified login is rejected.
4. Use any of your Bots. The model selector shows **Plan** for subscription connections and **API** for API connections. Select from the connected CLI’s reported models and effort levels. Saved API selections use the CLI default until you choose a Plan model; they never trigger API billing. Background summaries and memory use the CLI default.

Your phone, desktop, and messaging identity must belong to the **same Swarm account**. Link your number in Messaging settings before using iMessage, SMS, or WhatsApp. Messaging transport still needs its own configured integration. Each Bot keeps its conversations and approvals; all Bots share the subscription's allowance and rate limits.

You can authenticate both providers and choose which saved connection the account uses. **Disconnect subscription** stops pending login and generation processes and deletes both saved CLI profiles for the account. It leaves the selected subscription blocked; changing to API billing always requires **API providers**. **Reset connection** goes further and is always available: it cancels a sign-in in progress, deletes both saved CLI profiles, revokes any computer bridge pairing, returns the account to server login, clears cached status and re-checks both CLIs, so you can log in again with Claude Code or Codex from a clean state. It also keeps the selected subscription blocked rather than switching to API billing.

## Server architecture and deployment

```mermaid
flowchart LR
    Web[Desktop and phone] --> Account[Authenticated Swarm account]
    Messaging[Linked iMessage / SMS / WhatsApp] --> Account
    Account --> Agents[Account's Bots and scheduled tasks]
    Agents --> Runner[Account's CLI runner]
    Runner --> Profile[Private Claude and Codex credential directories]
    Runner --> Provider[Official CLI subscription service]
```

The server bundles both official CLIs. Hosted login is supported on Linux and requires Python 3 with POSIX PTY support; the Docker image includes it. Credentials persist in `cli-profiles/<hashed-user-id>/` beside the SQLite database, or under `CLI_PROFILES_DIR` when configured. Persist this directory with the database across deployments. Each account gets private `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, and XDG directories with `0700` permissions. Hosted Codex uses file credentials in that profile. Server API keys and the server owner's CLI environment are not inherited by child processes.

Only the authenticated account can read or write its terminal. Output is held in bounded server memory, marked `no-store`, and removed when the terminal closes or expires. Login is limited to one process per account, 16 globally, six starts per account in five minutes, and ten minutes per session.

Subscription model requests from independent Bots and their subagents start immediately and overlap on the same account connection. Swarm imposes no fixed generation concurrency cap, account capacity queue, subscription subagent-count limit, or subscription delegation-depth limit in either hosted or computer-bridge mode. Helpers can launch their own helpers. Internal requests and returned results retain their full ancestry and correlation; result receipts do not automatically generate replies to replies. Messages to the same Bot remain ordered so each turn sees its completed conversation history. Cancellation targets the individual request; `stop_subagent` stops and removes that temporary helper's entire subtree. Signing in again or disconnecting stops the affected work before changing credentials. Provider usage limits and available host resources still apply, and failures never trigger an API fallback.

Parallel sessions consume the signed-in provider account's shared allowance. Ten agents belonging to Alice use Alice's plan; Bob's agents use Bob's independently authenticated plan. In an isolated tenant deployment, each account has its own tenant resources and private CLI credentials. Sessions inside one tenant share that tenant's CPU/RAM allocation; launching another session does not provision another VM or another provider allowance. A tenant database is storage, not a model-usage entitlement.

For useful parallel work, `spawn_subagent` accepts optional `merge_instructions` describing the expected output, evidence and how it combines with the parent's work. The parent continues its independent work and gathers the required results before claiming completion. This is result consolidation, not automatic Git merging. Each temporary helper is durably bound to its first assignment. With a subscription, later consolidation responses also travel upward to its immediate parent after the initial turn has ended. These result deliveries remain ordered and idempotent. The four-hop peer-request limit still prevents endless permanent-agent conversations and repeated parent/child follow-ups; fresh helper assignments do not consume or reset that peer budget. Use an existing workflow dependency graph for a strict wait-for-all consolidation step; native goal/workflow workers retain their tracked delegation and budget boundaries and cannot launch untracked helper work. API helper-count and reply-depth controls remain unchanged.

Agent turns on current CLI runners have no fixed elapsed-time deadline for a CLI generation and no fixed total tool-step cutoff. A native generation can contain many model and tool calls, so a task can continue beyond six minutes until it completes, pauses for approval, reaches an explicit workflow budget, fails, or is stopped. After 60 completed tool calls, Swarm checkpoints the CLI generation and automatically continues the same job from its persisted results, without replaying completed actions. This bounds per-generation caches and provides an opportunity to compact context without treating a long task as a failure. This applies to Claude and Codex in hosted, updated computer-bridge, and isolated tenant runtimes. API agent turns also have no total tool-step cutoff; each API request retains its own timeout. Stop, disconnect, and process cleanup still work. Login, authentication, startup, background housekeeping, and individual tool-operation timeouts remain separate; a native MCP tool invocation retains a 15-minute timeout when the generation has no deadline. A silent or stalled model can therefore remain waiting until the provider fails or the user stops it.

Previously paired personal computer bridges that support native MCP but do not advertise unlimited generations keep working with their historical six-minute per-generation deadline and one-second transport grace. They do not need to re-pair for ordinary turns. To remove that deadline, restart with a freshly downloaded bridge script. Bridges without native MCP support still require an update for Bot tools. Hosted runtimes pick up the change on deployment; isolated tenant installations must update both the application and runner/supervisor images together.

New persistent goals have no turn-count limit unless the user supplies one (`maxTurns: 0` or omitted means unlimited). Existing saved goals retain their configured budgets, including goals created with the previous ten-turn default, because stored records do not distinguish defaulted from explicitly chosen limits. Token/spend budgets, pause/stop controls, approvals, account isolation, per-bot message ordering, transport size bounds, and tool-operation deadlines remain enforced. This change does not remove API helper/queue caps, scheduling quotas, provider limits, or host resource limits. CLI text is still published after the generation completes; transport heartbeats are not user-visible model progress.

Finite token budgets require complete usage measurements. A CLI checkpoint may provide only partial counters; those remain visible as observed usage, but the goal pauses instead of treating a lower bound as its exact remaining allowance. The dispatcher also rechecks shared token/spend budgets and coordinator authority after asynchronous tool validation and policy lookup, before granting approval or dispatching an action. Usage cannot predict or undo the cost of an already-started provider request.

**Deployment boundary:** isolated deployment roles run each account's application in a dedicated tenant VM, with separate Claude/Codex runner containers and provider credential directories. The trusted host supervisor owns their mounts and resource limits; the desktop and local MCPs cannot mount them. Tenant storage and backups are encrypted, and the platform holds no subscription credentials. This architecture remains under qualification; see [tenant isolation](tenant-isolation.md) for implemented controls, unfinished migration adapters and release gates.

Standalone mode retains the single-process profile layout described above for local development and the explicitly configured legacy single-server deployment. It does not provide per-account VM isolation; production requires an explicit deployment role. In tenant mode, hosted login terminals, active requests and status caches remain local to the owning tenant instance. Platform routing assigns that account to its private runtime; one authoritative tenant writer is required. Accepted jobs persist in its database; interrupted external actions require reconciliation instead of blind replay. Saved credentials survive a restart; use **Refresh status** to re-check them in the UI.

Operator settings:

- `CLI_PROFILES_DIR`: persistent root for account CLI profiles; defaults beside `DB_PATH`.
- `SWARM_CLI_SERVER_LOGIN=0`: disable hosted CLI login and generation, retaining the advanced computer bridge.
- `SWARM_CLI_CODEX_PATH`, `SWARM_CLI_CLAUDE_PATH`: optional absolute executable paths instead of bundled CLIs.
- `SWARM_CLI_PYTHON_PATH`: optional absolute path to Python 3; defaults to `python3` on `PATH`.

Use HTTPS outside localhost. No provider credential is sent to the web client; provider authorization codes and login links appear in the account's terminal as part of the official login flow.

## Advanced: connect your own computer

Use **Advanced · connect your own computer** if you prefer keeping credentials on your own computer. This replaces server execution with the local bridge for the entire Swarm account. The bridge computer must remain awake and online. Existing bridge connections keep this mode after upgrading.

1. Install Node.js 22.22+ and a current official CLI on the computer that will stay connected to Swarm:

   ```sh
   npm install -g @openai/codex
   codex login
   ```

   Or:

   ```sh
   npm install -g @anthropic-ai/claude-code
   claude auth login
   ```

   Choose your subscription account during login, rather than an API key or Claude Console. For a headless Codex installation, use `codex login --device-auth` if enabled for your account.

2. Open **Settings → Models & access → Advanced** in Swarm. Generate a bridge command and run it on the same computer as the CLI. The command downloads Swarm's bridge and pairs it to your current Swarm account. A new pairing command expires after ten minutes if unused. Once paired, its token allows reconnection until you revoke or replace it. Treat the command like a password.

3. Refresh the connection status, then choose **ChatGPT via Codex** or **Claude via Claude Code**. Swarm checks subscription authentication before allowing the selection, and the bridge checks again before every request.

4. Leave the bridge running. Your Bots can select the connected CLI’s reported models and supported effort levels, just as in hosted mode. Text, images, tool calls, tasks, routines and bot handoffs use that connection; history summaries and learned memory use its default model.

For remote Swarm servers, `SERVER_URL` must be a URL your computer can reach. Use HTTPS outside localhost and allow WebSocket upgrades for `/api/cli-bridge` through the reverse proxy. The bridge connects outward; no inbound port is needed on your computer. The bridge runs independently of the computer companion, so CLI model access can be combined with local or cloud Bot computers.

## Billing and capabilities

- Swarm does not use model API keys when a subscription is selected. Missing authentication, rate limits, an unavailable runner, and CLI failures stop the request. **API providers** is an explicit user action; disconnecting a server profile or revoking a bridge does not enable API mode.
- Subscription limits and any provider-enabled extra usage or purchased credits still apply. Manage those settings in your provider account. The selector and Models & access settings show the plan name and usage windows reported by the CLI, with a check time. Missing or unsupported usage readings show as unavailable, never as zero. These are provider snapshots, not guaranteed remaining message counts. Its usage report records CLI token counts with zero Swarm model API charges and `subscription` as the cost source; it does not measure subscription fees or provider extra usage charges.
- Bot turns register their available Swarm tools as native MCP tools in Claude and Codex. The CLI receives results within the same generation; Swarm retains execution, account checks, approval cards and live activity reporting. Built-in CLI shell/file tools and unrelated MCP servers remain disabled. Browser/computer tools act on the user's selected Swarm computer. See [native MCP architecture](cli-native-mcp.md).
- Screenshots and uploaded images are passed to the CLI. Provider-hosted search tools are unavailable in this mode; Bots can use configured browser or MCP tools for research.
- Final assistant text is validated as a complete structured response and arrives after generation. Tool steps appear while native MCP calls execute. Approvals and user questions stop the generation and resume through the existing durable Bot workflow.
- In isolated tenant mode, realtime voice, speech synthesis and transcription require that user's own compatible API credential. Subscription inference never falls back to platform voice/model credentials. Standalone development retains the existing [platform voice](platform-voice.md) option. Cloud computers, messaging services, Composio and other external services keep their own requirements and charges.

Use this connection for the account holder's trusted Swarm installation. The server can send your conversation and tool definitions to the CLI and, in hosted mode, stores its credentials. Provider availability and usage rules remain those of your account.

## Troubleshooting

- **Terminal cannot start:** check that the server has Python 3 and the bundled CLI dependencies. Review any executable-path overrides. macOS and Windows servers can use the computer bridge, or run Swarm in its Linux Docker image. Hosted macOS login is disabled because deleting the credential directory would not remove a Claude Keychain entry.
- **Browser login on another device:** open the link from the embedded terminal on that device, complete authorization, and return to the terminal. Paste the provider's code when requested. Codex device authorization may need to be enabled in the provider account.
- **CLI missing on a bridge:** install the current official CLI and restart the bridge with the CLI on its `PATH`.
- **Wrong authentication:** run `codex login status` or `claude auth status` in your terminal. Sign out and back in with your subscription account if necessary. The bridge removes API-key and alternate-provider environment settings from child CLI processes and rejects unknown or API authentication modes. Claude Code must also report a recognized subscription plan; update older CLIs that cannot confirm it.
- **“Sign in again to continue”:** Login, Generate connect command and Disconnect replace saved credentials, so they require a Swarm sign-in from the last 10 minutes even though the session itself stays valid for days. The Models & access page shows a *Confirm it’s you* panel; sign in the usual way, return to Models & access, then manually repeat the requested action. Swarm verifies fresh authentication for the same account before showing success; a reload or denied provider sign-in does not count. Older releases showed a failed empty terminal here with no way to recover short of signing out.
- **Stuck or half-connected state:** use **Reset connection** on the Models & access page. It requires a recent sign-in like the other credential changes, then returns both providers to “not signed in” so Login works again. Confirmation is tied to the displayed Swarm account; if another tab changes accounts, reload before confirming. If reset is rejected before it starts, the login terminal is retained. Authentication can also expire after reset has stopped a terminal or removed credentials; Swarm refreshes the current status and asks you to sign in again without claiming nothing changed.
- **Server restarted:** refresh the status to discover saved logins. If the profile volume was not persisted, sign in again.
- **Bridge offline:** restart the bridge with its existing command, or generate a replacement pairing command. Scheduled work also requires the bridge computer to be awake and connected.
- **Usage limit:** wait for your allowance to reset or manage your plan with the provider. Swarm will not silently charge an API key.
- **Unsupported CLI flag or output:** update the CLI and download a fresh bridge command. Unknown authentication/output formats fail explicitly.
- **Claude says `No such tool available: SWARM_APPS_SEARCH`:** update both the Swarm server and its CLI runner. Current Bot turns register app tools through native MCP. Hosted tenant workers must use the updated runner image; personal computer bridges need the latest script and a restart. App discovery and provider-verified read checks are available during setup. Agent activation is not a repair for this CLI/app handoff error. See [native MCP architecture](cli-native-mcp.md).
- **Revoke access:** disconnect a server profile to remove its saved credentials, or revoke a bridge to invalidate its pairing token. Bridge revocation does not log you out of the CLI on your computer. Account deletion removes the hosted profiles as well. Remove any provider-side authorization separately in the provider account if needed.

Official references: [Codex authentication](https://developers.openai.com/codex/auth/), [Codex non-interactive execution](https://developers.openai.com/codex/noninteractive/), [Claude Code authentication](https://code.claude.com/docs/en/authentication), and [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference).

Run `npm run test:cli` for isolated fake-CLI, real PTY, authenticated HTTP, and WebSocket integration tests. These tests do not spend subscription allowance or API credits; live login and inference require the account holder's authenticated CLI.

## Model discovery and image handling

The installed CLI is the source for subscription model choices. Codex models come from the CLI's bundled list (`codex debug models --bundled`) after the official `codex login status` probe; Claude uses the SDK control `initialize` model list and `get_usage` report. Discovery sends no prompt or inference turn. Catalogs are scoped to the signed-in Swarm account and runner location, refreshed when the picker opens, and cached server-side for at most 30 seconds. Changing credentials or provider invalidates them. If a bridge is too old to implement catalog discovery, update the bridge; Swarm does not substitute a preset API list.

### Plan usage (sidebar, Usage settings, model picker)

- **Claude Code:** read with the control `get_usage` request (`skip_behaviors`, up to 18 seconds; Claude's own usage fetch allows 5 seconds per attempt and retries). Windows come from `rate_limits.five_hour` (**Session limit**), `seven_day` (**Weekly limit**), `seven_day_sonnet`/`seven_day_opus` and `model_scoped[]` (**Weekly limit · <model>**); the raw `limits[]` array (`percent`, epoch-second `resets_at`) is used only when none of those is reported. A `null` utilization is unknown, never 0. The last real reading is stored per account, runner and provider (`cli_usage_history`), so a restart keeps it. It is re-read in the background when the usage summary is read and the reading is more than 60 seconds old, when a window resets, and about 15 seconds after a Claude generation finishes. A failed read keeps the previous reading. A reading is shown as current for 15 minutes; after that, or after its window resets, Swarm shows “Awaiting update” with “Last checked …”, never the old number. Sign-in, sign-out and disconnect remove the reading. When a read finds no windows, the server logs the reason code only (`timeout`, `request-failed`, `not-available`, `not-reported`, `no-windows`).
- **Codex:** read with the official CLI as the signed-in user: `codex app-server` → `initialize` → `account/read` (must be a ChatGPT login) → `account/rateLimits/read`. No prompt or turn is sent, and Swarm never reads credential files or calls backend usage endpoints itself. Windows are named by `windowDurationMins` (300 → **Session limit**, 10080 → **Weekly limit**, others “N-hour/N-day limit”), not by the primary/secondary slot. `resetsAt` is in epoch seconds. Other metered buckets (`rateLimitsByLimitId`) keep their name (“Weekly limit · <name>”). Generation still uses `codex exec` only, and the Codex model catalog is unchanged. Storage, freshness, refresh after runs and stale labelling are the same as for Claude. Before the first reading the row says “Awaiting update”. A computer bridge that predates usage reads (no `codexUsage` capability) gets no request, and the row says “Update the computer bridge to show Codex usage.” *Owner decision t209u (2026-12-04) lifted the earlier restriction on app-server account and rate-limit calls (see [R3 plan connections](qa/R3-PLAN-CONNECTIONS-IMPLEMENTATION.md)); OpenAI's app-server documentation quoted there still applies to that decision.*

Both the composer and Bot settings refresh on reopening, including after a failed catalog read. A late response or account change cannot restore old choices. Saved `codex/default` and `claude/default` selections resolve to the catalog default for model capabilities, effort validation and generation; the saved preference remains a default alias.

`--model` and the provider’s effort option reach the actual generation subprocess. Unsupported model IDs or efforts are rejected before generation. API Fast routing and Swarm’s custom Ultracode choice are not offered as plan modes. Claude aliases retain the canonical model identifier reported by the CLI. A **Plan** badge identifies the connection, not a promise that every model is included without overage: provider entitlements, extra-usage settings and model availability still apply. Gemini/Grok models cannot run through a Claude or Codex plan.

A text-only model can continue a new plain-text turn after older screenshots. Swarm substitutes explicit image-omission markers and shows a notice, without changing stored history. An image in the current request or a new tool result is never removed; the user must choose an image-capable model. If an API catalog advertises vision but the endpoint returns the reported image-input 404, only historical images may be omitted for one retry on the same model and provider. There is no provider or API-billing fallback.

Verification: `npm run test:cli`, `npm run test:models`, and `node tests/model-selector-ui.mjs` cover fake-provider control protocols, every fixture catalog selection through hosted and bridge HTTP chat, saved default aliases through Bot turns, capability failures, account isolation and browser rendering. Browser checks exercise both the composer and Bot settings, including catalog refresh, failed reads, late responses and account changes. These checks do not establish live account entitlement, actual inference, hosted provider policy, or tenant container containment. Test those separately on the intended signed-in account and qualified host.

Protocol references: [Codex app-server](https://developers.openai.com/codex/app-server/), [Claude SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript), [Claude model configuration](https://code.claude.com/docs/en/model-config).

### Catalog completeness and model availability

CLI catalogs carry `complete`. A Codex bundled-list failure produces an incomplete
execution alias, cached for at most three seconds. Claude catalogs are complete.
The picker keeps the last complete list as stale and exposes `catalogComplete: false`
while discovery is unavailable. A last-good bundled list returned after a failed
read stays stale, cannot prove absence, and does not populate the catalog cache. Missing rows in an incomplete list never disable a
saved model or show a plan exclusion notice.

`lookupPlanModel` returns `available`, `not-offered`, or `unknown`. A missing model
or incomplete catalog triggers one fresh read, shared across callers and limited to
once per account, runtime and provider every 15 seconds. Only a successful complete
fresh read can return `not-offered`. Failed, aborted or incomplete reads return
`unknown`; usage limits carry the `usage-limit` reason. Generation keeps the saved
slug and requested effort when availability is unknown, leaving validation to the
CLI. Fast mode requires a known model row.

Settings validation and model-name lookups wait at most three seconds, then keep
unknown selections and saved names. A forced refresh arriving during an ordinary
read waits for it to finish and then refreshes discovery. Limit-related invalidation
lets shared readers finish with stale data while preventing that data from refilling
the cache. Explicit connection errors still show "Models unavailable" in the composer.

Bundled discovery warms in the background at boot, retries up to three times with a
30 second first-attempt budget, retains its last good list and memoizes failures for
three seconds. Usage resets, cleared plan holds, renewed connections and generation
limit errors invalidate model decisions and the refresh throttle. Limits continue
through the existing failure and reset messaging, never through a plan exclusion.
