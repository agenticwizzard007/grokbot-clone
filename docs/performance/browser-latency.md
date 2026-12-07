# Cloud browser latency (CB-B)

The default cloud companion path now bounds navigation waits and returns compact observations. The browser tool schemas, Playwright element validation, actionability checks, dialogs, downloads, and CAPTCHA handoff are retained. This applies to `--multi` cloud screens only. Native Mac browser behavior is unchanged.

## Reproduce locally

Requirements: Node 22+, dependencies installed, Google Chrome, Xvfb, xdotool, ImageMagick and the pinned `@playwright/mcp` 0.0.85. No model or external website is used.

```sh
node scripts/browser-latency-probe.mjs --local --iterations 20 --cold-iterations 5 --output .context/browser-after.json
```

The harness uses the real server `localProvider` dispatch and companion WebSocket, a real `--multi` companion, MCP over stdio, and headed Chrome on Xvfb. The temporary SQLite database, pairing, profiles, bot folders, and HTTP fixture are isolated. `--built-server` exercises `server/dist` without tsx, matching the production runner. `--companion /absolute/path/to/origin-main/companion/swarm-companion.mjs` selects both the baseline companion and its matching server source. No shared checkout needs to be modified.

The fixture contains a form, navigation boilerplate and hidden content. Clicking starts a 12-second fetch. `/heavy` has a 12-second image request; `/blocking` has a 12-second parser-blocking script. Iterations execute identical actions with identical fixture content. Each action must succeed or the probe fails instead of recording a successful latency. Percentiles use the nearest rank. Small samples, particularly the five cold samples, are not production tail estimates.

`cold-browser` includes fresh Xvfb, Chrome and MCP startup. `local-suspended-processes` freezes all companion descendants with SIGSTOP, drops the server WebSocket, then measures SIGCONT, reconnect and navigation. It is explicitly a local suspension surrogate, not Fly boot latency. `--cold-only` can repeat these independently.

## Run on the production app machine, test accounts only

The script ships in the app image. It refuses to run without either `--local` or an explicit `--user`. Remote mode also requires that exact ID in `SWARM_BROWSER_PROBE_USERS`; `*` is not accepted. It checks the selected machine's `swarm_user` metadata before any VM operation. Use a designated test account that already owns a VM:

```sh
fly ssh console -a swarm-team-app -C "env SWARM_BROWSER_PROBE_USERS=TEST_USER_ID node /app/scripts/browser-latency-probe.mjs --user TEST_USER_ID --cold --iterations 20 --cold-iterations 5 --output /tmp/browser-latency.json"
```

The allowlist is a comma-separated list of exact user IDs, not emails or wildcards. It is passed to this command, not stored as a Fly secret. In the slim app image, revision reporting uses the shipped release manifest when Git is unavailable. The runner reads only the selected VM mapping from the app database, opens its own temporary database for the fixture server, and starts an isolated companion under a unique `/tmp/swarm-browser-probe-*` directory on that test VM. It does not replace the production companion connection or reuse any signed-in browser profile. The fixture and WebSocket travel over Fly's private IPv6 network. No machines are created, resized or deleted.

The app and VM images must contain this change before remote validation. A renewable host-local file under `browser-latency-probes/` beside the database keeps the test VM awake during long no-model measurements. The idle watcher recognizes this bounded lease; cleanup removes it, and a crashed probe's lease expires after 20 minutes. Production database rows are never written by the probe.

`--cold` suspends only the selected test VM before starting it. Without it, an already suspended/stopped/starting test VM is resumed/waited for; an awake VM stays awake. The report records initial VM state, wake time, companion connection time and first navigation end-to-end separately, with `n=1`. Repeat invocations to estimate actual Fly cold percentiles. The action table reports cold browser and warm samples separately. The selected test VM is left running for the normal idle watcher after cleanup.

No production measurements were taken in this workspace. The local data below must not be presented as a replacement for the owner-supplied production p95 figures.

## Results

Baseline: `origin/main` at `5f9677b6c010d7ae72689a1a5549c285c1c3ce75`, using an untouched source archive. After: re-measured for fix round 1 on `origin/main` `d7aff092` plus the cb-browser-fix2 adapter changes, on the same local fixture and harness. The after artifact records `companionSha256` (the exact companion file measured) and `adapterSha256` (the adapter code and its MCP flags, from `cloudAdapterSha256()` in the companion). `companion/tests/browser-adapter-fixes.test.mjs` fails when the committed artifact's `adapterSha256` no longer matches the shipped adapter, so adapter changes must re-measure. Other companion edits change `companionSha256` but not the adapter. All numbers are from a local fixture on a development sandbox, not production, and the before and after runs were taken on different days on comparable sandboxes. The before suspension samples were collected separately with `--cold-only` using the same baseline source.

| Action / state | n | Before p50 / p95 (s) | After p50 / p95 (s) |
| --- | ---: | ---: | ---: |
| navigate (cold-browser) | 5 | 1.262 / 1.315 | 0.942 / 0.962 |
| navigate (warm) | 20 | 0.269 / 0.322 | 0.082 / 0.100 |
| click (warm) | 20 | 5.565 / 5.587 | 0.227 / 0.243 |
| type (warm) | 20 | 0.178 / 0.190 | 0.040 / 0.048 |
| fill_form (warm) | 20 | 0.203 / 0.222 | 0.058 / 0.067 |
| snapshot (warm) | 20 | 0.192 / 0.206 | 0.025 / 0.029 |
| browser_screenshot (warm) | 20 | 0.094 / 0.109 | 0.070 / 0.081 |
| computer_screenshot (warm) | 20 | 0.087 / 0.097 | 0.043 / 0.054 |
| navigate-heavy (warm) | 20 | 5.280 / 5.293 | 0.082 / 0.098 |
| navigate-blocking (warm) | 20 | 12.268 / 12.287 | 3.066 / 3.079 |
| navigate (local-suspended-processes) | 5 | 1.296 / 1.339 | 1.094 / 1.099 |

Artifacts: [before](browser-latency-before.json), [after](browser-latency-after.json). Warm navigate/click/type meet p50 <= 2 seconds and p95 <= 5 seconds on these fixtures. Field edits (type, fill_form) are about 5 to 10 ms slower than the first CB-B measurement because their observation now captures the whole page to keep refs valid (see below). CPU-saturated or hung renderers and arbitrary live websites are not covered by these fixture measurements.

## Where the time went

MCP 0.0.85 already navigates to DOMContentLoaded, but subsequently waits up to 5 seconds for `load`. Its input completion helper also waits up to 10 seconds for navigations or 5 seconds for triggered requests. The old companion then runs another MCP call for CAPTCHA detection, including MCP's settle delay. The delayed image and click fixture reproduce those optional waits.

The cloud adapter uses the pinned MCP's exported `Tab`, `BrowserBackend`, and tool handlers. A version guard fails explicitly for a different MCP version; changing the pin requires running the real-browser compatibility suite. No dependency files are patched on disk. `SWARM_BROWSER_FAST=0` in the VM companion environment disables the adapter and restores stock MCP behavior.

Navigation retains URL policy and normal Playwright navigation, with a 3-second DOMContentLoaded deadline. Actions keep the stock 5-second budget (`--timeout-action 5000`): a shorter budget turned slow form submits into timeout errors that invited a second submit. When the input was delivered (Playwright logged that the action was done) but the triggered navigation still has not committed after 5 seconds, the result is not an error: it says the action was performed, the page is still loading, and not to repeat it. A timeout after main-document commit returns a usable partial page with an explicit loading notice. A timeout before commit and connection errors remain errors. The optional full-load wait is removed. Click completion preserves actionability and commit checks, then settles for 150 ms without waiting for background requests. Pending requests and document readiness are reported honestly.

Automatic observations cap accessibility content at 12,000 characters, omit navigation/footer boilerplate and hidden/aria-hidden branches, and retain URL/title plus valid refs. Clicks return a compact delta when it is smaller. Field edits show only the form or first field's parent, capped at 4,000 characters. The region is cut from a full-page capture: capturing only the region would replace the page's ref map, and refs from the previous full snapshot would then fail with "Ref not found". Post-action page reads (state, CAPTCHA check and snapshot) race against modal states, so a dialog that opens after the action settled is reported for `browser_handle_dialog` instead of blocking the Bot's browser. Explicit `browser_snapshot` and `browser_find` remain available. The established Page/Snapshot text format remains compatible with existing recovery detection. The existing CAPTCHA detector shares a page evaluation with readiness instead of invoking a second MCP tool. Desktop screenshots already use JPEG quality 70 at at most 1280 pixels; this PR preserves that path.

After warm navigation p50: navigation 17.5 ms, state/CAPTCHA 6.6 ms, accessibility capture/serialization 52.2 ms, response serialization 1.9 ms, total MCP 79.0 ms, server WebSocket round trip 80.9 ms. After click p50: Playwright action 42.1 ms, settle 150.5 ms, state 2.3 ms, snapshot 20.3 ms. These phase percentiles are individually computed and are not additive. Full phase p50/p95 values are in the after artifact. The server adds response bytes and round-trip time; the companion adds queue, readiness, MCP and total durations. `SWARM_BROWSER_TIMING=1` emits numeric server timing fields only, without URLs, arguments or page text.

Chrome, MCP and the WebSocket were already persistent; they remain so. A VM stays awake only while a running agent job (durable runs parked with `parked_at` included) has used the computer in the last 30 minutes, or while a `computer_job_done` follow-up waits on a background job that is running or ended less than 5 minutes ago. Queued jobs, resumes waiting in the queue and other follow-ups do not keep it awake; the next computer call wakes it. Server leases keep open Chrome/MCP instances warm between job steps. A job-start hook pre-wakes the VM and browser only for user-facing chat turns of Bots that used the computer in the last 15 minutes, only for an existing VM that idle suspend put to sleep (never a manually suspended, archived or missing one), and never counts as computer use. Warm-up recognizes dispatch, persisted computer-use and checkpoint history, and rechecks the drain fence and parked state after VM readiness before starting browser work. No recovery or shutdown logic changes. Prompt guidance prefers `browser_fill_form`, targeted observations and multiple known calls when supported by the CLI. Per-Bot browser calls are serialized; no new batch tool or authorization bypass is introduced.

## Validation

```sh
npm run typecheck
npm run build
node --test --test-concurrency=1 companion/tests/browser-latency.test.mjs companion/tests/multi-browsers.test.mjs companion/tests/multi-idle-close.test.mjs companion/tests/jobs.test.mjs
node --import tsx --test --test-concurrency=1 tests/cloud-computer.test.mts tests/vm-image.test.mts tests/native-computer.test.mts tests/viewer-ready.test.mts tests/browser-recovery.test.mts
node --import tsx --test --test-concurrency=1 tests/durable-runs.test.mts
```

Validation rerun after rebasing onto CB-A #445 at `527110194138e1e0e03c93ff93217feabcaa5ae0`: typecheck and build pass. The companion suite passes 33/33 tests with no skips, including revision reporting without Git. The server suite passes 60/63, compared with 54/57 on an untouched archive of that base; all six added warmth tests pass. The three failures also reproduced on the base are: the login-redirect and browser-RPC-failure recovery tests expect mock browser calls that are not reached, and the background job test expects a missing Activity row. CB-A's durability suite passes 8/8, covering clean drain, crash recovery, verification, resume limits, native CLI and routines. The three new lifecycle tests also pass 3/3 independently, covering automatic/manual resume from checkpoints, persisted computer use, and parking during VM wake. The latency table above retains the original measurements; the rebase follow-up changes warm-up lifecycle handling and probe revision reporting, not the browser adapter.

No sign-in/auth, Composio, recovery, shutdown, voice or flow behavior was edited. The only Dockerfile change copies the probe into the production app image. No deployment or merge was performed.
