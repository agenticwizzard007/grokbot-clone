# Use this Mac

Swarm for macOS can run its own local companion as your signed-in Mac user. The app's built-in server is `https://swarm-team-app.fly.dev`; a release build can stamp another origin, and a server you already chose in Server settings is kept. Open **Settings → Computer**. First launch also opens **Set up Mac access**, and **Set up Mac access...** in the Mac Control menu and menu bar reopens it. In Settings, **Settings → Permissions** contains saved agent action approvals and links to Computer. Native device-access controls appear directly in Computer settings. **Swarm → Computer & Device Access…**, the Mac Control menu, and the menu-bar icon navigate to Computer settings. Native Stop and Disconnect remain available from the menu bar if the website is offline or the main window is closed. iOS does not include local-device control.

The native setup window has four steps: check the signed-in account, review terminal/file/browser/desktop access, enable macOS privacy permissions, and choose **Connect this Mac**. Closing setup leaves it available from the menu; a successful connection remembers completion in UserDefaults. Check the displayed account/server before approving. **Approve all** selects all four native access approvals; it does not grant macOS permissions or connect automatically. All four approvals are required because the companion offers the full desktop protocol. Nothing connects automatically before the first successful, fully consented connection. After that, **Connect automatically when Swarm opens** defaults on for this account and server. A later launch reuses only its saved Keychain grant, never pairs again, and verifies the account, session, server and consents first. Stop suspends this until the next explicit Connect, even if automatic connection remains checked. Closing its windows alone leaves the menu-bar app and any running control active.

The approved account’s bots can run commands, read/change/delete files your user can access, use Playwright, and interact with apps and browsers on the real desktop. The companion runs without privilege elevation. macOS permissions still apply. Screen contents, command results and files used by tasks can reach your Swarm server and configured AI providers.

## Permissions and status

Settings show connection status, the account by email or name, the server origin, errors and live Accessibility, Screen Recording, Full Disk Access and Automation status. Each permission explains what it enables and provides an Enable or Settings action. Protected-file and app-automation guidance is in the macOS permissions rows. The account ID remains internal to the consent and token binding. Running describes the app-managed process; connected also requires the server to report its local connection.

The four access approvals belong to Swarm’s native settings controls; they do not grant Apple’s separate privacy permissions. Terminal and Playwright may start before desktop permissions are granted:

| Permission | Behavior |
| --- | --- |
| Accessibility | Granted / Missing from `AXIsProcessTrusted` and `AXIsProcessTrustedWithOptions` request. Required for desktop input. |
| Screen Recording | Granted / Missing from `CGPreflightScreenCaptureAccess` and `CGRequestScreenCaptureAccess` request. Required for desktop screenshots. |
| Full Disk Access | Granted / Missing / Not determined, using a read-only open of the user TCC database or Safari directory. EPERM or EACCES means Missing; absent paths and unrelated I/O errors mean Not determined. This is a heuristic, not a guarantee that every protected file is accessible. Nothing is read from the database or written to a protected path. |
| Automation | Granted / Missing / Not asked yet (or Not determined for an unexpected OS error). `AEDeterminePermissionToAutomateTarget` checks `com.apple.systemevents` without prompting; Enable requests consent and opens Automation settings. Other target apps need their own approval. |

On the Mac, click each permission row to open its exact **System Settings > Privacy & Security** pane: Accessibility, Screen Recording, Full Disk Access or Automation. Enable Swarm, or the helper macOS identifies. You must approve these yourself; Swarm cannot grant them programmatically. Accessibility and Screen Recording use Apple's own prompts, and Automation requests System Events access. **Input Monitoring is not required**: input is posted through Accessibility, and Stop uses `RegisterEventHotKey`. Status refreshes every second and on app activation. After a Screen Recording request, **Restart Swarm** is offered with a reminder to use it if you changed the grant. macOS may require a quit/reopen after changes. No permission database is edited, no system prompts are bypassed, and no elevated command is used. Signed builds must be exercised on a Mac to verify permission attribution to the app and its child tools.

Withdrawing an already granted Accessibility/Screen Recording permission while running stops control and resets the native approvals when the status check detects it. The companion also relies on macOS enforcement for screen/input and Apple Events operations. Full Disk Access and Automation failures remain visible as task failures. Their displayed checks cover the protected-path heuristic and System Events target only, not every protected file or app.

## Mac or cloud computer

The choice is per account: all of an account's Bots use one computer, and each Bot gets its own browser on it. **Connect this Mac** in the Mac app selects your Mac. While it is selected, web **Settings → Computer** shows **Your Mac** (the computer Bots use now, with its connection state) and the **Cloud computer** row with **Use cloud computer**. Switching there does the same as Disconnect in the Mac app (`DELETE /api/computer/local`): it revokes this Mac's pairing, and new actions go to the cloud computer. An action that started on the Mac cannot continue on the cloud computer; it fails with "selected computer changed" and the Bot starts again on the selected computer. While the Mac is selected but offline, actions report "Your Mac is offline" and never move to the cloud computer. There is no per-Bot computer switch.

## While an agent uses your Mac

- **Indicator.** A small floating panel at the bottom right of the main display shows which Bot is acting ("Researcher is using your Mac", or how many Bots) and a **Stop** button. It appears when a Bot clicks, types, presses keys, takes a screenshot, opens an app, runs a shell command or uses a browser on the Mac, stays while that Bot's turn continues, and hides about five seconds after the turn ends (or a minute after its last action). The panel never activates Swarm or takes keyboard focus, and only its own small frame receives clicks; you can drag it elsewhere. Bots are told about it and not to click it.
- **How the indicator learns about activity.** The server sends `{event: 'agent-activity', botId, name, active}` to the Mac companion when a Bot starts and finishes acting. The companion keeps a small JSON status (connection state, acting Bot ids and names, and a stop reason) in a file inside a private `0700` folder that the app creates for each run and passes as `--status-file`. The app reads it twice a second and deletes the folder on Stop. The file holds no credentials and no task data. Entries expire on their own after six minutes without a refresh, so a lost "done" event cannot pin the indicator.
- **Stop shortcut.** Press **Control+Option+Command+Esc** (⌃⌥⌘⎋) anywhere. It is a Carbon global hot key (`RegisterEventHotKey`), so it needs no Accessibility permission, and it is registered only while Mac control is starting or running. It does the same as Stop in the Mac Control menu, the menu-bar menu and the indicator: it ends the companion and its owned work, including in-flight clicks, typing, shell commands and browser actions, and cancels any pending restart. The shortcut is shown in the Mac Control menu and on the indicator.
- **Apps.** Bots can open an app or bring it to the front with `open_app` (by name, through `/usr/bin/open -a` with the name as a single argument; names with quotes, shell syntax, slashes or a leading dash are refused) and see running and installed apps with `list_apps`. These tools are offered only when the account's computer is this Mac.
- **Files from Swarm.** Attachments and Library files live in Swarm, not on the Mac. `copy_file_to_mac` copies one (up to 10 MB) into `~/Downloads/Swarm`, never overwriting an existing file (a numbered copy is made) and never following links.
- **Approvals.** Computer tools run without asking by default, as on the web. With **Ask before computer use** on, clicking, typing, keys, opening apps, copying files, shell commands and browser actions on the Mac ask first, worded for your Mac ("Computer: use your Mac", "Shell: run commands on your Mac", "Browser: use a browser on your Mac"). Screenshots and listing apps never ask.

## Sleep, wake and reconnecting

When the Mac sleeps, its connection to the server dies. The companion notices the clock jump after wake and reconnects at once instead of waiting for the server's ping. The app also observes `NSWorkspace.didWakeNotification`: it allows 45 seconds for that reconnection before judging the connection, and shows "Reconnecting". A connected companion that loses its connection for any other reason (network loss) has 90 seconds to reconnect before control stops. While control runs, a network error during the app's own account check gets the same grace and keeps the identity and saved grant; a rejected session still stops control at once.

If the companion exits unexpectedly, the app restarts it automatically, but only when all of these hold: you chose **Connect this Mac** in this app session or this session restored an eligible saved grant, the Keychain grant is still saved, and the account, server, session and consent checks that Connect performs still pass. A restart reuses the saved grant and never pairs again. It waits 2, 5 and then 15 seconds, at most three times; the count resets after the companion stays connected for a minute. Settings and the menu show "Restarting" with the attempt number, and Stop cancels it. A revoked or rejected pairing, a newer companion for the same account, or a configuration error (exit status 2) is never restarted. A normal Quit preserves the saved preference. The native app asks its companion to shut down without setting the server Stop latch, waits briefly for a private status acknowledgement, then completes supervisor cleanup. Relaunch uses `--restarted` and `resume: false`, so it never clears a phone Stop. If shutdown could not be acknowledged, Stop remains the safe fallback and another explicit Connect may be needed.

**Open Swarm at login** uses `SMAppService.mainApp`. Its row reports On, Off, or a pending Login Items approval and opens the appropriate settings. The owner may need to move Swarm to Applications and approve it in Login Items. Login startup does not bypass the saved-grant and Stop checks.

**Keep Mac awake while Swarm is on** defaults off and is saved in UserDefaults. While enabled and the companion is connected, Swarm holds `kIOPMAssertionTypePreventUserIdleSystemSleep`. It releases that assertion on connection loss, Stop, Disconnect, Quit or turning the toggle off. Display sleep remains allowed. A closed lid on battery still sleeps, and this setting does not bypass shutdown, low battery or OS sleep policies.

**Allow control from my phone** defaults on and is stored with the Keychain grant for this account and origin. It appears in setup, Settings > Computer and the menu bar. Before the first pairing, a choice is kept in memory and saved with the new grant. Turning it off aborts phone commands, clears queued viewer input and stops the full-desktop stream locally. The companion announces `remoteControl` in hello and sends `{ "type": "remote-control", "allowed": false }` immediately after hello and on changes. The server ends live viewers; even an older server cannot make the companion accept new phone RPCs while it is off. Agent tasks remain enabled. The menu bar displays a distinct phone icon and **Controlled from <device name>** while a phone is viewing or controlling, plus Remote control On/Off and **Stop now**.

## Stop and Disconnect

**Stop** terminates the companion and its owned work. Your account’s local computer preference and accepted pairing remain; tasks stay local and offline until you explicitly start again. Swarm does not silently switch to a cloud computer when stopped or quit.

**Disconnect** stops the process, calls `DELETE /api/computer/local`, removes the local Keychain grant, and returns only this account to the server’s default computer. It revokes that account’s local-device tokens, leaving cloud tokens alone. A failed DELETE is reported explicitly; retry after restoring connectivity. Stopping or deleting the local token alone cannot confirm server-side revocation.

The app also stops on logout/session-cookie changes, an account or server change, clearing local website data, a failed periodic account/server verification, permission withdrawal where detectable, and app quit. An unexpected child exit stops control and then follows the bounded restart rules above. A native observer watches WebKit cookies; identity/status is rechecked every three seconds, and native permissions every second. Network verification has a ten-second timeout.

The bundled native supervisor gives the companion up to two seconds to finish graceful cleanup on Stop or Quit. If the companion hangs or exits with work left over, the supervisor stops its observed descendants, including detached shell and MCP processes, after verifying each PID, OS user and process birth time. External browsers attached through CDP are not owned descendants and remain open. Native Quit waits for supervisors that are already stopping, with a four-second outer deadline before hard termination. Supervisor parent monitoring and the companion’s parent-PID check also trigger cleanup if the app exits unexpectedly. Completed effects cannot be undone; services deliberately launched outside the observed process tree remain subject to normal OS behavior.

## Authentication and tokens

Native API requests read the existing HttpOnly `swarm_session` from `WKHTTPCookieStore`; no token is requested from web JavaScript. Requests accept only the configured origin, refuse redirects, do not use the shared URLSession cookie jar, and recheck the cookie after responses. `/api/auth/me` identifies the current account before pairing and again after a new grant. Native approval binds to origin, account ID, and the in-memory session fingerprint.

The remembered pairing grant and consent are stored together in Keychain, scoped by normalized origin and account ID, accessible only while this device is unlocked. They are never stored in UserDefaults, URLs, logs, or process arguments. A random directory with mode `0700` contains a single exclusive mode-`0600` token file for the child handoff. The child may unlink it after reading; the app removes it after connection, Stop, or exit. Clearing website data deletes the Mac-control Keychain entries as well. Context/session changes discard the currently scoped local grant. App quit preserves an accepted grant and its scoped reconnect, Stop and phone-control choices. The first observed connection enables automatic relaunch by default; old or never-accepted grants do not. Credentials never enter UserDefaults. A nonsecret global Stop fallback prevents automatic relaunch if Keychain cannot save a Stop.

`POST /api/computer/local/pair` sends `{ "desktop": true }` and explicitly selects local mode for the signed-in account. Unused grants expire after ten minutes; a grant accepted by a first companion connection remains valid until revoked. Pairing may return HTTP 409 while computer tasks are running; wait for them to finish. GET `/api/computer/local` provides the selected preference and connection/capability status. The companion receives `--desktop --local-device` and connects through `/api/companion/local`, separately from the cloud computer transport.

No generic JavaScript-to-native shell bridge or inbound remote-control listener is installed. An isolated WebKit content world reports only the native settings surface's placement; page JavaScript cannot access that handler, grant consent, pair, start a process or read tokens. Placement accepts only the configured server's main frame and hides on navigation or overlaid web dialogs. Older hosted Computer settings pages receive the same inline native controls without requiring a server update. Permissions never places native controls, including when an older page still supplies a placement slot. Explicit CDP attachment uses the companion’s private loopback relay to pin its approved upstream endpoint. Only explicit native Connect or a verified, previously consented saved-grant relaunch starts the companion. An inherited stdin pipe accepts only bounded phone-control booleans and orderly Quit; it is not a web bridge and cannot run arbitrary commands. It receives an explicit environment with the real OS user’s HOME and login shell, its bundled Node in PATH, and no inherited Node/DYLD injection options or app credentials. Companion stdout/stderr are discarded so tokens and task data are not written to app logs; native settings report exit status and recovery guidance.

## Browsers

For managed browser mode, install Google Chrome or Chromium in `/Applications` (Chrome may also be in `~/Applications`). The app checks this requirement before pairing; explicit CDP attachment does not require another local Chrome installation. Playwright uses a separate persistent managed Chrome profile; it does not copy cookies from your everyday profile or reopen it behind your back. Desktop permission and the native browser approval allow bots to interact with whatever browser you have visibly open, including signed-in websites.

The native **Use an existing browser** section accepts an optional CDP endpoint and requires a separate explicit approval for that browser and its signed-in tabs. An empty field keeps managed Chrome. The endpoint must use http(s) or ws(s) on literal `127.0.0.1`, `[::1]` or `localhost`, without credentials, query, fragment, whitespace or backslash. Native validation pins localhost to `127.0.0.1`; the companion validates the discovered WebSocket endpoint and refuses redirects. Native additionally rejects port zero and noncanonical loopback aliases.

Only an explicitly entered, approved endpoint is passed as `--browser-cdp`. Endpoint and attachment approval stay in memory and are cleared on account/session/server changes. Changing them stops in-flight control. The user must supply an already-running debuggable browser; Swarm does not enable debugging, start/restart that browser, or copy its profile. Stop detaches Playwright and leaves the external browser open. Keep debugging endpoints private because they expose browser control. Playwright dependencies are bundled, and no `npx` or dependency install occurs when a bot calls a browser tool.

## Build an installable Mac app

The native settings bundle the OFL-licensed Instrument Sans font at weight 550, matching the Paper brand guidelines. The checked-in Xcode project and XcodeGen sources both include the font and license.

The `Swarm-macOS` target is an unsandboxed, hardened-runtime app for direct Developer ID distribution. It is not a Mac App Store sandbox build. The iOS target, entitlements, authentication, App Intent, and voice behavior remain unchanged.

Normal builds and policy tests stay offline:

```sh
scripts/apple.sh macos
scripts/apple.sh ios
scripts/apple.sh test
```

Those development builds need no staged payload. If the complete runtime is absent, **Connect this Mac** reports an actionable missing-runtime error; chat, authentication and voice remain usable.

Packaging requires a build machine with Node 22+, npm, Xcode and its command-line tools. XcodeGen is optional when using the checked-in project. Run from the repository root:

```sh
# Explicit network step; supports --arch arm64 or --arch x64 too.
scripts/package-apple-mac.sh stage --arch universal

# Later staging may reuse both downloaded runtime archives and npm’s cache.
scripts/package-apple-mac.sh stage --arch universal --offline

# This step uses the staged payload and does not download dependencies.
scripts/package-apple-mac.sh build universal
```

`apple/MacControl/node-runtimes.json` pins official Node 22.23.4 Darwin archives and their SHA-256 checksums for Apple silicon and Intel. The staging script downloads only from `https://nodejs.org/dist`, refuses redirects, and verifies the committed checksum before extraction, including on cache reuse. Review official SHASUMS and update both pins deliberately when upgrading Node. `apple/MacControl/package-lock.json` pins `@playwright/mcp` 0.0.85 and its dependency integrity hashes. Staging uses `npm ci --ignore-scripts`; browser downloads are disabled. No dev toolchain is required on the installed Mac.

The payload goes under the gitignored `apple/build/MacControlPayload`, and the resulting app is `apple/build-distribution/Build/Products/Release/Swarm.app`. `build` checks runtime/source/lockfile consistency, copies the payload into app resources, and compiles a small supervisor for each architecture that launches the companion and performs bounded cleanup of its observed descendants. Missing cache, checksum mismatch, npm failure, stale source, missing browser, runtime launch failure and backend/API incompatibility are reported explicitly.

For a review build, an Apple Development identity can sign the known Node/launcher executables and the main app with the same entitlements; that build is only for local development. The production signing command deliberately requires Developer ID. Before distributing, sign the complete app with your own Developer ID identity:

```sh
scripts/package-apple-mac.sh sign \
  apple/build-distribution/Build/Products/Release/Swarm.app \
  'Developer ID Application: Your Organization (TEAMID)'
```

The script signs the bundled Node binaries with JIT entitlements, signs the launcher, signs/seals the main hardened app, verifies signatures, and produces a zip. The main app retains Apple sign-in and microphone entitlements and declares Apple Events usage. Supply any provisioning profile needed by your Apple sign-in configuration. Credentials and profiles are not included.

Submit the zip with your own `xcrun notarytool submit --keychain-profile ... --wait`, staple the accepted app with `xcrun stapler staple`, and recreate the final zip with `ditto -c -k --keepParent`. Validate Gatekeeper with `spctl --assess --type execute --verbose=2`. Run the installed signed app from Applications and validate its privacy prompts. No signing, notarization, installation or publication occurs automatically.

## Validation

`node --test tests/mac-phone-control.test.mjs` checks direct-build UI wiring and App Store guards. `node --test companion/tests/remote-control-gate.test.mjs companion/tests/phone-control.test.mjs` exercises live hello/update messages, local refusal, cancellation, ordinary Quit and Stop. Native XCTest covers scoped preferences, legacy grants, permission status mapping and power assertion release. macOS permission attribution, Login Items registration and SwiftUI windows still require a signed Mac build.

Native policy tests cover the status file format and its private folder, the restart policy (explicit or saved-grant session, persisted Stop and opt-out, backoff, limit, never after a rejected or replaced pairing), the read-only FDA probe and Automation status mapping, an injected idle-sleep assertion lifecycle, the stop shortcut, the default origin, all four consent gates, explicit CDP attachment approval and endpoint rejection, origin/account/session boundaries, pairing-origin rejection, local-only child flags and token-file handoff, invalid tokens, private directory/file modes, and cleanup. Packaging can be checked without downloads using:

```sh
node --check scripts/stage-apple-mac.mjs
bash -n scripts/apple.sh scripts/package-apple-mac.sh
node scripts/stage-apple-mac.mjs --check --arch universal
```

Companion tests (`node --test companion/tests/*.test.mjs`) cover app name validation, `open -a` arguments, the Downloads/Swarm file rules, agent activity status, and a real sleep and wake (the companion process is paused past the wake threshold) that reconnects at once. Server tests (`tests/native-computer.test.mts`) cover routing every Bot's actions to the selected Mac, activity events, switching back to the cloud computer, "Mac is offline" without fallback, and approval wording.

Before release, run both platform builds and Mac policy tests, then test a signed packaged app: the indicator appearing and hiding without taking focus, its Stop button and ⌃⌥⌘⎋ while another app is in front, sleep and wake while connected, killing the companion process to see a restart, terminal/Playwright before desktop approval, each OS privacy prompt, screenshot/click/typing, managed browser persistence, explicit attachment to a separately started loopback browser and detach without closing it, Stop during a running command, Disconnect, logout, account switch, server switch, clear data, permission withdrawal, network loss and quit. Also repeat Apple/Google/phone sign-in and voice on Mac and the existing iPhone Action Button flow on device. Cloud static checks cannot establish macOS TCC behavior, Xcode compilation or notarization.
