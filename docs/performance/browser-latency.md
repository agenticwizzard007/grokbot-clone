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

Both remote modes require an explicit `--user` and an exact ID match in the comma-separated `SWARM_BROWSER_PROBE_USERS` allowlist. Emails and wildcards do not match. The allowlist is passed with command-scoped `env`, not stored as a Fly secret. The probe reads the selected VM mapping using a read-only database connection, checks the Fly machine's `swarm_user` metadata, then wakes the VM before launching anything. It never creates, resizes or deletes a machine.

### Live companion fallback, recommended behind the VM firewall

```sh
fly ssh console -a swarm-team-app -C "env SWARM_BROWSER_PROBE_USERS=TEST_USER_ID node /app/scripts/browser-latency-probe.mjs --user TEST_USER_ID --live --cold --iterations 20 --cold-iterations 5 --output /tmp/browser-latency-live.json"
```

The app must contain the probe bridge from this follow-up. Run the command on the app machine that owns the test VM's companion WebSocket. The lease module starts a host-local Unix socket in the production app process; it is not a public HTTP route. Both the socket and the per-run lease capability are mode 0600. Each request validates the user, capability, expiry and a fixed action list. The CLI never imports the production server into its own process and never replaces its companion connection.

Calls go through the running app's `localProvider`, existing companion WebSocket, MCP and Chrome. Each run uses fresh `probe_<random-run-id>_*` browser profiles, without creating Bot, pairing, job or dispatch rows or touching an existing Bot's browser. The only page is `https://example.com/`; requests cannot supply another URL, Bot ID, script, click or form action. The report includes navigate, snapshot, browser screenshot and desktop screenshot p50/p95. It explicitly lists click/type/fill_form and heavy-page cases as omitted. These read-only page measurements are not interchangeable with the local fixture table below. End-to-end latency includes the local IPC hop; browser results also retain server WebSocket/MCP phase timings. Closing a probe closes its screens through the existing companion; normal closed Chrome profiles remain on disk.

### Isolated fixture mode and connection diagnostics

Without `--live`, the probe launches a separate companion and fixture server. It prefers `/var/lib/swarm/companion.mjs`, matching the VM entrypoint's refreshed runtime, with `/opt/swarm/companion.mjs` as its fallback. It checks that script before launching it and uses a unique `/tmp/swarm-browser-probe-*` directory, token and profiles. It reads the remote combined stdout/stderr log on failure, bounds/redacts it, and includes it in the error before removing the directory.

The original production connection failure is explained by [the VM firewall](../../infra/vm-image/entrypoint.sh): it rejects new outbound connections to Fly's `fdaa::/16` network. The isolated companion was pointed at a new HTTP/WebSocket fixture port on the app's private IPv6 address. Waking the VM does not bypass that rule. The previous error showed empty logs because it only collected local child stderr, not the remote log. Isolated mode now reports a connection failure after 15 seconds with remote diagnostics and the `--live` fallback instruction. The firewall is unchanged. Isolated mode remains available for local CI and environments where the fixture is reachable.

### VM state and cleanup

`--cold` suspends only the selected test VM before starting it. Otherwise an asleep VM is resumed and an awake VM stays awake. The report separates initial measurement state, wake time, companion connection time and first-navigation total (`n=1`). Repeat invocations for Fly cold percentiles.

Cleanup restores the VM to its original stable state on both success and failure: suspended VMs return to suspended, stopped VMs to stopped, and initially running VMs remain running. Partial start failures, missing companion scripts, connection timeouts, action errors and report-file errors all take the cleanup path. SIGINT/SIGTERM request cancellation and use the same cleanup. Remote-process cleanup errors do not skip VM restoration. Restoration errors are reported alongside the original failure. No database status rows are rewritten.

A renewable host-local lease under `browser-latency-probes/` beside the database prevents idle suspension during measurement. Cleanup removes it immediately, even when restoration reports an error. Its 20-minute expiry is a crash backstop, not the normal failure path. The slim app image uses its release manifest to report the build revision when Git is unavailable.

No production measurements were taken for this follow-up. The historical local data below does not replace production p95 measurements.

## Results

Baseline: `origin/main` at `5f9677b6c010d7ae72689a1a5549c285c1c3ce75`, using an untouched source archive. After: re-measured for fix round 7, including the closed-page submit handling, the animation-frame check before each page tool and the result for a submit whose page or browser is gone, on the cb-browser-fix3 adapter, with the artificial load used for the browser test evidence paused (load average about 4 from other sandbox work), on the same local fixture and harness. The after artifact records `companionSha256` (the exact companion file measured) and `adapterSha256` (the adapter code and its MCP flags, from `cloudAdapterSha256()` in the companion). `companion/tests/browser-adapter-fixes.test.mjs` fails when the committed artifact's `adapterSha256` no longer matches the shipped adapter, so adapter changes must re-measure. Other companion edits change `companionSha256` but not the adapter. All numbers are from a local fixture on a development sandbox, not production, and the before and after runs were taken on different days on comparable sandboxes. The before suspension samples were collected separately with `--cold-only` using the same baseline source.

| Action / state | n | Before p50 / p95 (s) | After p50 / p95 (s) |
| --- | ---: | ---: | ---: |
| navigate (cold-browser) | 5 | 1.262 / 1.315 | 0.839 / 0.874 |
| navigate (warm) | 20 | 0.269 / 0.322 | 0.079 / 0.084 |
| click (warm) | 20 | 5.565 / 5.587 | 0.226 / 0.233 |
| type (warm) | 20 | 0.178 / 0.190 | 0.031 / 0.034 |
| fill_form (warm) | 20 | 0.203 / 0.222 | 0.046 / 0.049 |
| snapshot (warm) | 20 | 0.192 / 0.206 | 0.027 / 0.031 |
| browser_screenshot (warm) | 20 | 0.094 / 0.109 | 0.067 / 0.083 |
| computer_screenshot (warm) | 20 | 0.087 / 0.097 | 0.037 / 0.043 |
| navigate-heavy (warm) | 20 | 5.280 / 5.293 | 0.069 / 0.076 |
| navigate-blocking (warm) | 20 | 12.268 / 12.287 | 3.058 / 3.071 |
| navigate (local-suspended-processes) | 5 | 1.296 / 1.339 | 1.075 / 1.084 |

Artifacts: [before](browser-latency-before.json), [after](browser-latency-after.json). Warm navigate/click/type meet p50 <= 2 seconds and p95 <= 5 seconds on these fixtures. Field edits (type, fill_form) are about 5 to 10 ms slower than the first CB-B measurement because their observation now captures the whole page to keep refs valid (see below). CPU-saturated or hung renderers and arbitrary live websites are not covered by these fixture measurements.

## Where the time went

MCP 0.0.85 already navigates to DOMContentLoaded, but subsequently waits up to 5 seconds for `load`. Its input completion helper also waits up to 10 seconds for navigations or 5 seconds for triggered requests. The old companion then runs another MCP call for CAPTCHA detection, including MCP's settle delay. The delayed image and click fixture reproduce those optional waits.

The cloud adapter uses the pinned MCP's exported `Tab`, `BrowserBackend`, and tool handlers. A version guard fails explicitly for a different MCP version; changing the pin requires running the real-browser compatibility suite. No dependency files are patched on disk. `SWARM_BROWSER_FAST=0` in the VM companion environment disables the adapter and restores stock MCP behavior.

Navigation retains URL policy and normal Playwright navigation, with a 3-second DOMContentLoaded deadline. Actions keep the stock 5-second budget (`--timeout-action 5000`): a shorter budget turned slow form submits into timeout errors that invited a second submit. Every way of submitting a form gets the same handling: a click, `browser_type` with `submit`, and `browser_press_key Enter`. Keyboard submits return before their navigation commits, so the adapter waits for the main-frame navigation the action started, using the rest of the 5-second budget, exactly as Playwright does for a click. If the input was delivered but the new page has not committed after 5 seconds, the result is not an error. The adapter knows the input was delivered when Playwright logged that the action was done, or when the action already sent its main-frame navigation request. The result says the action was performed, gives the loading URL, says the page is still loading and says not to repeat it. The old document is not read meanwhile, because reads block until the new document replaces it and then fail. A navigation request that ends without a new page, such as a download or a 204 response, is not reported as loading. If the page closes or its document is replaced while it is read after a submit (a checkout popup that closes itself, a tab closed while its form is in flight), the result still reports the submit with its URL and shows the tab that is now current, never "Target closed" or "Execution context was destroyed". If the whole browser dies during a submit, the result still reports the submit and says no page is open; it is never empty. Each screen's Xvfb must own its display's X lock and every listener on the display's abstract X socket, which is shared even with X servers whose /tmp is private (a container on the same host). It runs with `-nopn`, so two companions on one machine never share an X server. Screens use display numbers 100 to 299 (`SWARM_DISPLAYS` changes the range), starting at a random number and skipping any number with an X socket, lock file or abstract socket listener. Low numbers belong to the machine's own desktops and agent seats, and a seat manager stops any X server it finds on its number when it rebinds, so a screen there could lose its X server in the middle of a call. Chrome chooses its own free DevTools port (`--remote-debugging-port=0`); the companion reads the port and browser id from that Chrome's own startup line and only accepts DevTools answers carrying that browser id. A fixed port per display could be taken by another program on a shared machine, and Playwright would then drive that program's browser. Playwright is restarted when a restarted Chrome has a new port. Before each page tool, the adapter checks that the current tab is visible and draws an animation frame within 500 ms. A tab that does not (a popup or a late startup tab is in front, or Chrome stopped drawing it) is brought to the front: a tab without animation frames gets no key presses and never passes Playwright's "stable" check, so clicks would time out and Enter would submit nothing. The check waits for one frame, about 0.8 to 11.2 ms p50 per call in this measurement. If the page is read while a submitted form replaces its document, the adapter waits for the new document and reads it again; if that is still not possible, the result names the submitted page as the loading URL. A Chrome that died between calls is started again by the next call. A running Chrome that is slow to answer (a busy machine) is waited on for a full window, about 20 s, before it is restarted, because a restart closes every tab; a Chrome being replaced is stopped by its own pid. A call that finds its screen's X server gone runs on a reopened screen, because nothing ran on the page yet. A submit whose page or browser is gone afterwards reports the submit with the submitted page as its loading URL, never an error. The companion logs every unexpected Chrome or X server exit with its exit code or signal. Xvfb exits with code 0 only on SIGTERM or SIGINT, so for a screen the companion did not close, the log says another process stopped it, lists the other X servers on the machine that stopped within the same 5 s (a machine-wide cleanup such as `pkill Xvfb` stops them too), and names any kill command still running. A form counts as sent once its main-frame navigation request has left the browser, so a page or browser lost after that point is reported as the submit with its URL, never as an error. The first browser call after Chrome or its screen restarted starts with a note saying so, and that pages open before were closed. If Chrome restored tabs and its current tab is the blank startup tab, the restored tab holding the Bot's last page is selected first. Every Playwright restart is logged with its reason. A timeout after main-document commit returns a usable partial page with an explicit loading notice. A timeout before commit and connection errors remain errors. The optional full-load wait is removed. Click completion preserves actionability and commit checks, then settles for 150 ms without waiting for background requests. Pending requests and document readiness are reported honestly.

Automatic observations cap accessibility content at 12,000 characters, omit navigation/footer boilerplate and hidden/aria-hidden branches, and retain URL/title plus valid refs. Clicks return a compact delta when it is smaller. Field edits show only the form or first field's parent, capped at 4,000 characters. The region is cut from a full-page capture: capturing only the region would replace the page's ref map, and refs from the previous full snapshot would then fail with "Ref not found". Post-action page reads (state, CAPTCHA check and snapshot) race against modal states, so a dialog that opens after the action settled is reported for `browser_handle_dialog` instead of blocking the Bot's browser. Explicit `browser_snapshot` and `browser_find` remain available. The established Page/Snapshot text format remains compatible with existing recovery detection. The existing CAPTCHA detector shares a page evaluation with readiness instead of invoking a second MCP tool. Desktop screenshots already use JPEG quality 70 at at most 1280 pixels; this PR preserves that path.

After warm navigation p50: front check 11.2 ms, navigation 12.6 ms, state/CAPTCHA 5.6 ms, accessibility capture/serialization 44.1 ms, response serialization 1.3 ms, total MCP 76.0 ms, server WebSocket round trip 77.8 ms. After click p50: front check 1.2 ms, Playwright action 34.3 ms, settle 150.4 ms, state 1.7 ms, snapshot 15.9 ms. These phase percentiles are individually computed and are not additive. Full phase p50/p95 values are in the after artifact. The server adds response bytes and round-trip time; the companion adds queue, readiness, MCP and total durations. `SWARM_BROWSER_TIMING=1` emits numeric server timing fields only, without URLs, arguments or page text.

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

### Production probe follow-up validation

Against base `d7aff092`, typecheck and build pass. The probe regression suite passes 12/12, the existing companion suite passes 33/33, and a compiled-server local smoke run completes all 11 samples. The server suite passes 60/64, versus 61/64 on an untouched archive of the base. Both revisions reproduce the three existing login-redirect, browser-RPC-failure and missing Activity-row failures. The additional access-monitor timeout passes 1/1 on a focused rerun; that test has a 1-second deadline. No browser adapter or recovery code was changed in this follow-up.

```sh
npm run typecheck
npm run build
node --import tsx --test --test-concurrency=1 companion/tests/browser-probe.test.mjs tests/browser-probe-live.test.mts
node --test --test-concurrency=1 companion/tests/browser-latency.test.mjs companion/tests/multi-browsers.test.mjs companion/tests/multi-idle-close.test.mjs companion/tests/jobs.test.mjs
node --import tsx --test --test-concurrency=1 tests/cloud-computer.test.mts tests/vm-image.test.mts tests/native-computer.test.mts tests/viewer-ready.test.mts tests/browser-recovery.test.mts
node --import tsx --test --test-name-pattern='access monitoring ignores errors' tests/browser-recovery.test.mts
node scripts/browser-latency-probe.mjs --local --built-server --iterations 1 --cold-iterations 1 --output .context/probe-built-smoke.json
```
