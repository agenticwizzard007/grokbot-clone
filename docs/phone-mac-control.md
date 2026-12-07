# Control your computers from any device

The Swarm iPhone app can see and control the Swarm Mac app, open apps and pages on the Mac, and start and stop agents that run on the Mac with the Mac's own Claude Code or Codex plan. Everything goes through the Swarm server, over connections both devices already have.

## Architecture

```
iPhone app (WebView, signed in)            Swarm server                         Mac app + companion
  Your Mac section  --HTTPS /api/mac/*-->  mac-control/routes.ts  --existing ws-->  swarm-companion.mjs
  live screen       --wss /api/bots/__desktop/screen (RFB)-->  local.ts viewer  <--screencast--
                                           cli/bridge.ts  <--wss /api/cli-bridge--  cli-bridge.mjs (in the companion)
```

- No LAN pairing, no open ports, no direct device links. The phone talks only to the server; the Mac keeps its one outbound companion websocket (`/api/companion/local`).
- The live screen is the same RFB (noVNC) viewer Bots' screens use, with the reserved id `__desktop` for the whole Mac desktop. noVNC letterboxes the picture and maps touch: tap clicks, drag drags, two fingers scroll. The keyboard button sends text and special keys through `POST /api/mac/input`.
- Relay endpoints (a signed-in session plus the account's own, unrevoked linked device): `GET /apps`, `POST /open-app`, `POST /open-url`, `POST /input`, `GET|POST /runs`, `POST /runs/:botId/stop`, `POST /takeover/done`, `POST /stop`, `GET|POST /cli`, `POST /cli/login`, and the full-desktop socket `/api/bots/__desktop/screen`. Anything else is 401 without a session and 403 without that device (`device_required`, `wrong_account`, `device_revoked`).
- Session-only endpoints, which never act on the Mac: `GET /status` (reports `linked: true` only for the account's own device), `POST|DELETE /link`, `GET|POST /devices`, `DELETE /devices/:id`, `GET /audit`, `PUT /preferences`. `POST /link/exchange` is the signed-out code exchange. `tests/phone-mac-control.test.mts` checks that this list matches every registered route.
- `POST /runs` needs a `submissionId` (`[A-Za-z0-9_-]{1,128}`, one per Start tap and reused on retries, like the main message route). A repeat with the same ID returns the original job (`replayed: true`); the same ID with different text is 409 `submission_conflict`.
- Code: `server/src/mac-control/` (store, rate limits, routes), `server/src/computers/local.ts` (halt latch, desktop viewer, device hooks), `companion/swarm-companion.mjs` and `companion/mac-cli.mjs`, `apple/Swarm/MacControl*.swift`, `web/src/components/mac/`.

## Security model

- **One account.** Only devices registered to the signed-in account can control its Mac. Every relay request and every viewer input event checks the device row (account, not revoked) against the session's user. A device credential presented with another account's session gets 403 and an audit row in both accounts.
- **Device credential.** Linking issues a random `swd_` credential in an `HttpOnly`, `SameSite=Lax` cookie (`swarm_device`). The server stores only its SHA-256 hash.
- **Link codes.** A code made on the Mac (Settings > Phone) is a high-entropy `sml_` token (in the QR and the link) plus an 8-character short code from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`. Both are stored hashed, expire after 5 minutes, work once (atomic consume), and are bound to the account and to that Mac's companion pairing: if the Mac disconnects, the code stops working.
- **Brute force.** Wrong short codes are limited per IP and per account (10 per 10 minutes, then a 15 minute lockout) and globally (300 per 10 minutes). Locked-out attempts get 429 with `retryAfter`.
- **Origin checks.** All `/api/mac/*` writes go through `requestBoundary` (Origin and `sec-fetch-site`). The viewer socket keeps the existing Origin and cross-site checks.
- **Revocation.** Unlink from the phone (Your Mac), the Mac (Settings > Phone or Computer) or the web. Revoking ends live control at once (viewer sockets close with 4403), and ends the session the link issued.
- **Stop.** The Stop latch persists across server restarts. Stop on the phone halts the Mac's companion (exit reason `halted`; the Mac app does not restart it) and stops running agents. Stop on the Mac (the indicator, Control+Option+Command+Esc, or Disconnect) always wins: the companion tells the server first, every phone session ends, and phone input and agent computer actions are refused until the user chooses Connect this Mac on the Mac. Automatic restarts by the Mac app pass `--restarted` and never lift a Stop.
- **Audit.** `mac_control_audit` records link create, exchange and revoke, pairing, cross-account attempts, live screen opens, remote input (at most one row per device per minute), opened apps and page hosts, runs, Stop, local Stop, computer selection, explicit cloud wake, remote control changes, hand back, CLI connect and sign-in. It never stores typed text, keys, full URLs, screenshots, codes, tokens or credentials. Recent entries show in Settings > Phone, Settings > Computer and Your Mac.
- **Rate limits** (per device and per account): input 400 and 800 per 10 seconds, open app or URL 10 and 20 per minute, live screen sessions 20 and 40 per minute, runs 10 and 20 per minute, link codes 10 per minute. Errors are 429 with a plain message such as "Too many apps or pages opened. Try again in 12 seconds." Stop is never limited.

### Sign-in change (flagged)

Exchanging a link code on a phone that is not signed in creates a normal Swarm session for the Mac's account, for that device only (`createSession` now returns the session hash so the device row can revoke it). `/api/mac/link/exchange` is the only `/api/mac` route reachable without a session. Google, Apple, phone and Composio sign-in are unchanged.

## Setup

1. Install the direct-download Mac app (https://github.com/agenticwizzard007/grokbot-clone/releases/download/mac-latest/Swarm-macOS.dmg). Its first-run **Set up Mac access** window checks sign-in, asks for four agent consents, shows each macOS permission, and offers **Connect this Mac**. Reopen it from the Mac Control menu or menu bar. App Store/TestFlight Mac builds stay sandboxed and do not offer full-device control.
2. On the Mac: Settings > Phone shows a QR code, a short code, a copyable link and a countdown. New code replaces the old one.
3. On the iPhone: open Swarm and choose Link another computer (also on the sign-in screen as Link to your Mac). Scan the QR code, enter the code, or paste the link (`https://<server>/link#t=...` or `so.swarms.app://link?t=...`). Confirm, and the phone is linked and signed in.
4. Already signed in on the phone with the same account? Your Mac > Use this device without a code pairs it after an explicit confirmation.

## What the owner must approve on the Mac

| Permission | Live status and owner action |
| --- | --- |
| Accessibility | Granted / Missing. Enable Swarm in Accessibility settings for clicks and typing. |
| Screen Recording | Granted / Missing. Enable Swarm in Screen Recording settings to share the display. Use Restart Swarm if macOS needs a relaunch. |
| Full Disk Access | Granted / Missing / Not determined. Enable it for protected files. The read-only TCC/Safari path probe is a heuristic, not a global grant API. |
| Automation | Granted / Missing / Not asked yet, with Not determined for unexpected errors. Enable requests Apple Events permission for System Events and opens Automation settings. Other apps ask separately. |

These controls open the exact Privacy & Security panes. Status refreshes on activation and every second. macOS cannot grant these permissions programmatically. No Input Monitoring permission is required; desktop input uses Accessibility and Stop is a Carbon hot key.

After the first successful fully consented connection, **Connect automatically when Swarm opens** defaults on, scoped to that account and server in Keychain. It reuses the saved grant and never pairs anew. Stop from either device prevents automatic restart; choose Connect explicitly to resume. Ordinary Quit goes offline and preserves reconnect eligibility. A saved-grant relaunch never clears a server Stop latch. **Open Swarm at login** is a separate Login Items setting and may require approval on the Mac.

**Keep Mac awake while Swarm is on** defaults off. While connected, it prevents idle system sleep without preventing display sleep. Turning it off, losing the connection, Stop, Disconnect and Quit release the assertion. A closed lid on battery still sleeps.

**Allow control from my phone** appears in setup, Settings > Computer and the menu bar, defaults on, and is saved with the scoped grant. Off immediately aborts phone work and refuses new phone input locally, while leaving agent tasks available. Hello includes `remoteControl: boolean`; the companion also sends `{ "type": "remote-control", "allowed": boolean }` immediately after hello and after every local change. The server closes live viewers when disabled; the local guard also protects against older servers. The full-desktop RPC namespace is `__desktop`; `input` and requests marked `remoteControl: true` are also guarded. Cleanup operations remain allowed. Cloud computer behavior is unchanged.

A distinct phone icon and **Controlled from <device name>** label identify remote viewing/control in the menu bar. Its menu reports Remote control On/Off, the controller, and **Stop now**.

## iPhone app entry points

All native iOS code for this is in `apple/Swarm/iOS/` (see `docs/ios-testflight.md`, Extension point: Link a Mac):

- App menu (the ellipsis): **Link a Mac** opens Link another computer; **Your Mac** opens the Mac section (`IOSAppMenuItems`).
- Server settings: a **Mac and phone** section with the linked Mac, its status, Control your Mac and Unlink this phone (`IOSSettingsSections`).
- `so.swarms.app://link?t=...` links are handled in `IOSShell` and open the server's /link page, which asks to confirm.
- The camera scanner (`LinkScannerView.swift`, AVFoundation) opens from "Scan a QR code" on /link through one narrow message (`swarmScanner`) accepted only from the server's own /link page in the main frame. Scanned codes for another server are ignored.

## Your Mac on the phone

Status (online or offline, who is in control, which agents are working), the live screen with Take over, the keyboard, Open app (from the Mac's app list) and Open URL, agents with Start and Stop, the Mac's CLI plans, recent activity, and a large Stop that stays on screen. Works at 390 px, portrait and landscape, light and dark.

## Agent runs on the Mac with your CLI plan

- The Mac app detects Claude Code and Codex (`command -v`, `--version`, `claude auth status --json`, `codex login status`): installed, signed in, version, and the plan when the CLI reports one (for example Claude Max, or a ChatGPT plan for Codex). An API key is shown as signed in, not as a plan.
- Sign in runs the CLI's own official login (`claude auth login` or `codex login`) in Terminal on the Mac. Swarm never reads, copies or stores the plans' credentials; it only reads the status commands' printed result.
- Run agents with your Mac's plans: the server issues a CLI bridge pairing and sends it over the Mac's authenticated companion connection; the companion runs the existing CLI bridge (`companion/cli-bridge.mjs`) in-process. Agent turns then run on the Mac with the user's plan, and output, tool calls and approvals stream to the phone through the normal app. Usage meters come from the Mac's plan status. The pairing is renewed each time the Mac connects and revoked when turned off.

## Offline behaviour

- The phone shows "Your Mac is offline" with a choice for agent runs: **Wait for my Mac** (default; a computer action waits up to 30 seconds, `MAC_OFFLINE_WAIT_MS`, then stops with a clear message) or **Use cloud computer** (actions use the cloud computer until the Mac is back). Nothing hangs.
- Relay calls that need the Mac return 409 `mac_offline`; after a Stop they return 409 `mac_stopped`.

## Tests

- `tests/phone-mac-control.test.mts`: link single use, expiry, account and Mac binding, wrong account, brute-force lockout, signed-out exchange and session revocation, own and other-account and revoked devices (including mid-session on the viewer), input mapping and relay, Stop precedence and resume, rate limits, audit contents, the CLI bridge offer and a streamed CLI run, offline wait and cloud, and the real router's sign-in gate.
- `companion/tests/phone-control.test.mjs`: CLI status parsing, login command, the indicator's controller name, phone Stop (`halted`, exit 3), `--restarted`, and the local Stop report.
- `tests/phone-mac-control-ui.mjs`: the web UI with a mocked relay and a fake RFB server: online and offline, Take over (a tap reaches the Mac at the letterboxed position), keyboard, Stop, the Link page, Settings > Phone. Screenshots in `docs/screenshots/phone-mac-control/`.
- `apple/SwarmTests/MacControlPolicyTests.swift`: "Controlled from" on the indicator, phone Stop is never restarted, restarts pass `--restarted`.


## Shared Computers page

Open **Computers** from the app menu, Settings, or Settings > Computer. The canonical URL is `/#computers` (`#settings/computers` also resolves here). Desktop web, the Mac WebView and the iOS WebView render the same page, with the same account and backend. No mobile-only VM, API or user-agent gate is used.

- **Your Mac:** name, Online, Offline, Stopped or Remote control off, and who is controlling it. Open Mac controls for the live screen, Take over, keyboard, apps, runs and Stop. Full Mac control requires the direct-download Developer ID app. The App Store build remains limited and sandboxed.
- **Cloud computer:** Running, Asleep or Starting, with each Bot's existing screen and its status. Watch and Take over use `/api/bots/:id/screen?computer=cloud`, even while agents are assigned to the Mac. Start in chat selects cloud and opens the normal Bot conversation. No extra computer is provisioned for a phone.
- **Agents run here:** one account-wide choice via `PUT /api/computers/selection` with the current revision. Switching preserves the Mac's consent grant, pairing and connected companion. A Mac must have completed an accepted desktop connection after consent; a stopped Mac cannot be selected from the phone. Stale revisions and cached agent screen actions return 409, "Your selected computer changed". Only the Mac's explicit Connect clears Stop. Chat shows the actual execution target, including an explicitly configured offline cloud fallback.
- **Wake:** an explicit tap calls `POST /api/computers/cloud/wake`, using the account's existing VM and the normal ensure path. Three requests per account per minute, then 429 with Retry-After. Wake resets the normal computer idle clock. Inventory and viewers never create, wake or keep a VM awake.
- **Approvals:** the same pending approval cards and decisions as chat, grouped by the computer recorded when the request was created. Mirrored approvals appear once. Older cards fall back to the current execution target.
- **Hand back:** Mac "I'm done" calls the device-protected `POST /api/mac/takeover/done`. It resumes only this account's Bots waiting on Mac takeovers, and names the resumed Bots. Cloud screens use the existing Bot takeover/done route with a cloud filter. The shared `/api/needs-you` feed includes waiting takeovers and removes them when resolved.

The shared inventory route is `GET /api/computers`. All three Computers routes require the existing session and derive ownership from it. Device-only Mac relay routes keep their device checks. Cross-account body fields never select another account's VM or Mac.

`GET /api/computer/local` and `GET /api/mac/status` report `granted` for the retained consent and pairing, `selected` as `mac` or `cloud`, and the legacy `enabled` field as an alias for `granted`. Picking cloud must not make an older Mac app stop or pair again. Explicit cloud viewers keep their input bound to that cloud screen across selection changes. New takeover cards record their computer and always open that screen.

## Risky actions on your Mac

Sensitive Mac actions ask for approval even with **Ask before computer use** off. Always allow on these cards allows only that request and never saves a standing grant. Saved blocks still apply. Cloud computer policy is unchanged.

The pure `isRiskyMacAction` classifier covers destructive commands, indirect shell execution, downloaded scripts, sensitive system and account commands, forced git pushes, writes outside `~/Downloads/Swarm`, dotfile writes, and sensitive apps such as Terminal and System Settings. The Mac shell starts at home, so relative file paths ask too. It is conservative for uncertain paths and is an approval classifier, not a shell sandbox.

Inline interpreter code, shell or Python script files, hard git resets, git clean, in-place edits, FileVault and system security commands also ask. Opening Ghostty, Warp or Visual Studio Code asks because those apps can run commands.

Desktop typing, including typing into Terminal with `computer_type` or `computer_key`, is covered by **Ask before computer use** in Settings > Permissions.

## Remote control switch contract

The companion can include `remoteControl: false` in hello, and sends `{ "type": "remote-control", "allowed": false }` after hello or when changed. Missing means allowed for older companions.

When off, phone input, app and URL opening, and starting a Mac run return 409 with `error: "remote_off"`. Watch and control desktop sockets close immediately with 4403, "Remote control is off on your Mac". New sockets get the same close. Status reports `remoteControl: false`; the page says "Remote control is off on your Mac. Turn it on in the Swarm Mac app."

Turning off phone control blocks the live screen and remote actions. Chatting with Bots from your phone still uses the selected computer. Use Stop to halt everything. Stop stays available without rate limits. Remote control does not change consent, pairing or the selected execution target.

## Native viewer DOM contract

Cloud fullscreen uses `.viewer:not(.is-mini)` and `.viewer__screen`. Mac fullscreen uses `.viewer.mac-fullscreen` and `.mac-screen`; the inline Mac view uses `.mac-screen`. Native shells may hide chrome while a fullscreen viewer exists. Fullscreen uses dynamic viewport height and safe areas. Touch interception stays on the screen canvas, leaving page scrolling available outside it.

## Phone parity sweep

| Capability | Desktop | Phone at 390 px | Fix or existing alternative |
| --- | --- | --- | --- |
| Computers, target picker, Wake | Shared page | Same account, statuses and actions | New shared page and parity assertions |
| Mac and cloud live control | RFB viewers | Same viewers, fullscreen, touch and keyboard | Mac fullscreen and computer-specific hand back |
| Approval decisions | Chat and Computers | Same cards and buttons | Recorded execution target, shared needs-you takeovers |
| Bots and group creation | Heading actions | Phone create and group buttons | Existing alternatives retained |
| Group rooms | Room list and tile icon | Same room list and actions | Hidden `.pb-room-tile` is only an aria-hidden decorative icon |
| Bot details and settings | Tabs and Settings tab | Tabs and settings gear | Existing phone gear and save footer retained |
| Tasks and routines | Toolbar add buttons | End-of-list add buttons | Existing alternatives retained |
| Dashboards and tables | Column headers | Stacked cells with field labels | `.dashboard-table-field` becomes visible in narrow containers |
| Usage and CSV export | Filter and footer controls | Full-width footer download | Existing CSV download retained |
| Chat, files, setup, apps and account settings | Routes and menu | Phone navigation and scrollable settings | Full route sweep at 390 px, light and dark |
| Loops, handoffs, outputs and artifact parts | Deep links | Same routes | Full route sweep at 390 px, light and dark |

Tests added in `tests/mac-risk.test.mts`, `tests/cloud-computer.test.mts` and `tests/phone-mac-control.test.mts` cover classification, saved policies, consent-preserving selection, revisions, account isolation, explicit wake, Stop persistence, remote control and hand back. `tests/phone-mac-control-ui.mjs` compares identical mocked inventories at desktop and 390 px, and exercises portrait and landscape in both themes. Screenshots are in `docs/screenshots/phone-mac-control/`.
