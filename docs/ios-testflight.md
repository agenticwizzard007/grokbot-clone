# iPhone app: TestFlight readiness

The iPhone and iPad app (`apple/`, target `Swarm-iOS`) is a native SwiftUI shell around the
live web app at https://swarm-team-app.fly.dev. This page covers the audit, CI, the
TestFlight release workflow, screenshots, the App Review demo account plan and the owner
steps that only the Apple account holder can do.

Each push to `main` that changes `apple/**` or `.github/workflows/ios-testflight.yml`
archives, signs and uploads to TestFlight when all four repository secrets exist:
`APPLE_TEAM_ID`, `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID` and
`APP_STORE_CONNECT_KEY_P8` (base64 of the `.p8` file). A push with missing secrets emits
an `::notice::` naming the missing secrets and skips the archive and upload with a green
job. No secret values are logged. Manual dispatch remains available with `dry_run` on
by default. One upload runs at a time, across all refs, without cancelling an active run.

## Audit

### Project

| Item | Value |
| --- | --- |
| Project type | XcodeGen spec `apple/project.yml`, generated `apple/Swarm.xcodeproj` committed |
| XcodeGen | pinned to 2.49.0 by `scripts/apple-xcodegen.sh` (release workflows regenerate without a committed-project comparison) |
| iPhone target | `Swarm-iOS`, bundle ID `so.swarms.app`, product `Swarm`, display name "Swarm" |
| Devices | iPhone and iPad (`TARGETED_DEVICE_FAMILY = 1,2`), no Mac Catalyst |
| Deployment target | iOS 17.0 (macOS 14.0 for the Mac target) |
| Other targets | `Swarm-macOS` (`so.swarms.app.macos`), `Swarm-iOSTests`, `Swarm-macOSTests`, `Swarm-iOSUITests` (new) |
| Version | `MARKETING_VERSION` in `project.yml` (1.0.0); build number reserved before archive from the run/attempt and the previous reservation/upload high-water marks |
| Team | `DEVELOPMENT_TEAM` is `A77YW376ZH` in `project.yml`; the release workflow overrides it with the `APPLE_TEAM_ID` secret |
| Dependencies | The iOS target uses Apple frameworks only (SwiftUI, WebKit, AuthenticationServices, AppIntents, Network, CryptoKit). The macOS target alone links Sparkle 2.10.1 |
| Entitlements | `com.apple.developer.applesignin` (Default) only |
| Encryption | only standard HTTPS through Apple's networking and WebKit, so `ITSAppUsesNonExemptEncryption = false` |
| Private APIs | None. Computer presentation messages are restricted to the configured server's main frame and an isolated WebKit content world |

### Parity with the live web app

The app loads the same web app and uses the same server, account, computer identifiers
and APIs as desktop web and the Mac app. It creates no iOS-only computers or endpoints.
The shared Computers web/server rollout is required for the new page. The table
separates native integration from features supplied by that shared page.

| Area | How it works in the app | State |
| --- | --- | --- |
| Chat, bots, tools, jobs, tasks, usage, settings | Web app in WKWebView, same server session | Works (same code as the web) |
| Computers page | App controls > Computers and `so.swarms.app://computers` open `/#computers` on the configured server | Same top-level page and inventory as desktop; Your Mac remains available beside it |
| Computer online/offline status | Shared inventory and screen connection state, with a separate native banner when the phone itself loses its network | No native status override or alternate computer list |
| Cloud live screens and bot execution | The shared page selects the same cloud computer and bots; noVNC connects to `/api/bots/:id/screen` over `wss` on HTTPS | No native relay or separate cloud pool. Existing web viewer and authorization apply |
| Mac live screen | The shared Mac screen uses the same server relay and selected Mac. Inline view keeps native chrome; `.viewer.mac-fullscreen` hides it | Full control requires the direct-download Developer ID Mac app. The sandboxed Mac App Store target remains limited |
| Take over and I'm done | Existing shared takeover and completion actions, including `takeover/done`, run in the page | Native code changes only presentation and gestures, never takes or returns control itself |
| Approvals and waiting takeover | Existing `/api/needs-you` poller wakes in the foreground, presents allowed local notifications and opens the matching bot/card | Native decoding, dedupe and routing cover both types. Waiting takeover delivery requires the shared feed addition in the Computers rollout; no iOS feed is added |
| Wake | The same explicit Wake action and server policy as desktop | Opening or rotating a viewer never wakes a machine. Native code calls no Wake endpoint |
| Full-screen viewer | Native navigation/status chrome hides for the shared full viewer and returns on close or minimize. Both landscape orientations are supported | DOM tests cover cloud and Mac full-screen transitions. Simulator/device validation remains required |
| Connected apps (Composio connect) | Page calls `window.open` with the Composio URL; the app opens it in Safari. The server's done page links to `so.swarms.app://connected`, which brings the app back and refreshes | Works. Unchanged |
| Sign-in with Google and OpenRouter | Intercepted and run in `ASWebAuthenticationSession` (PKCE, `so.swarms.app://auth` callback) | Works. Unchanged |
| Sign-in with Apple | Native `ASAuthorizationAppleIDProvider` sheet, verified by the server | Works once `APPLE_IOS_CLIENT_ID` and the Apple key are set on Fly (owner step). Unchanged |
| Phone sign-in | Web form | Works |
| File downloads | Attachment responses become a `WKDownload`, then the share sheet | Works. Added `NSPhotoLibraryAddUsageDescription` so "Save Image" in the share sheet does not fail |
| Uploads, camera, photos | WKWebView's own file picker (Photo Library, Take Photo or Video, Choose File) | Fixed: added `NSCameraUsageDescription` (choosing Take Photo crashed the app without it) and `NSPhotoLibraryUsageDescription` |
| Voice and dictation | `getUserMedia` microphone, allowed only for the server's main frame | Works. `NSMicrophoneUsageDescription` present |
| "Talk to Swarm" shortcut | App Intent opens the app and starts voice with the main agent | Works |
| `target=_blank` and popups | Same server: opens in the app. Other sites: Safari | Works |
| External links | Opened in Safari (http, https, mailto, tel, sms only) | Works |
| Pull to refresh | New: pull down refreshes the page's data without losing drafts, or reloads when the page did not load | Fixed |
| Offline | Reconnect screen existed. New: an "You're offline" banner and automatic retry when the connection returns | Fixed |
| Safe areas | Page uses `viewport-fit=cover` and `env(safe-area-inset-*)`. The web view now extends under the home indicator so the page pads itself | Fixed |
| Keyboard and viewer gestures | SwiftUI keeps keyboard avoidance; the full viewer uses `visualViewport` height and offset. Remote control surfaces suppress browser touch zoom, while page zoom elsewhere stays available. Back-swipe and pull-to-refresh pause only while the full viewer is open | DOM tests cover viewport resizing and gesture scope; physical keyboard, rotation and WebKit device checks remain required |
| Notifications | Existing needs-you local notification path, subject to the account flag, user preference and OS permission | Foreground polling works without APNs. Background remote push remains an owner setup item |
| Deep links | Existing custom-scheme routes plus `so.swarms.app://computers`, always using the configured server | Universal links require owner signing/server setup; no entitlement change here |
| Launch screen and icon | New launch screen (background color asset and logo). Full bleed 1024 icon with no alpha | Fixed |

### Gaps that remain

* **Universal links**: links to `https://swarm-team-app.fly.dev/...` open Safari, not the app.
  Needs an `apple-app-site-association` file on the server and the Associated Domains
  entitlement. Not needed for TestFlight.
* **Remote push notifications**: foreground local needs-you notifications are implemented.
  APNs credentials on the server and the required signed push capabilities are owner setup
  items. This change adds no keys or entitlements and does not promise background delivery.
* **iPad screenshots**: the app supports iPad. TestFlight does not need screenshots, but an
  App Store submission needs 13 inch iPad screenshots too (or set `TARGETED_DEVICE_FAMILY`
  to `1` to ship iPhone only).
* **Computer device validation**: this Linux workspace has no Xcode or simulator. Run
  unsigned simulator tests on a Mac, then check live RFB input, hardware keyboard,
  on-screen keyboard, rotation, reconnect, foreground notification taps and hand-back
  against the shared Computers rollout. No workflow or TestFlight run is dispatched for
  this iOS presentation change.

### Extension point: Link a Mac

Implemented: see `docs/phone-mac-control.md` (iPhone app entry points) and `apple/Swarm/iOS/MacLinking.swift`.

The phone control effort adds native iOS screens to link the phone to a Mac (scan the QR code
the Mac shows, or type its code) and to control the linked Mac. Hooks prepared for it:

* `IOSAppMenuItems` in `apple/Swarm/iOS/IOSShell.swift`: entries in the app controls menu
  (the ellipsis button). Add the "Link a Mac" button here; the shared menu in
  `SwarmApp.swift` already includes this view on iOS.
* `IOSSettingsSections` in the same file: sections in the native Server settings sheet
  (for example a "Linked Mac" status and unlink section). It shows the app version today.
* `NSCameraUsageDescription` is already declared for QR scanning.
* Put new iOS only files in `apple/Swarm/iOS/` (wrapped in `#if os(iOS)`); XcodeGen picks
  them up for the iPhone target. Run `scripts/apple-xcodegen.sh` and commit the project.

### App Store review items

* Usage descriptions: camera, photo library, photo library add, microphone. Each names Swarm
  and says when it is used. A unit test checks them.
* `PrivacyInfo.xcprivacy` is in the app bundle (checked by the archive verification). No
  tracking, no tracking domains. Required reason APIs: UserDefaults (`CA92.1`) and file
  metadata (`C617.1`, the startup log file size check).
* App Transport Security: Debug builds keep `NSAllowsLocalNetworking` so they can load a
  local server. Release builds remove it before signing (`scripts/apple-ios-release-plist.sh`),
  so the shipped app has no ATS exceptions. Release builds also refuse `http://` servers.
* Debug only test hooks (`apple/Swarm/iOS/UITestLaunch.swift`) are compiled out of Release,
  and CI fails if their strings appear in the Release binary.
* Sign in with Apple is offered next to Google (guideline 4.8) once the server has the iOS
  client configured (owner steps).

## Native checks and project generation

There are no pull request CI checks. `ios-build.yml`, `ios-ci.yml` and `mac-build.yml`
are being disabled and are not part of this release pipeline. `staging.yml` is unchanged.
The TestFlight workflow regenerates the project from `apple/project.yml` with the pinned
`scripts/apple-xcodegen.sh`; it does not require the committed project to match. On a Mac,
run that script and commit the regenerated project after changing the spec.

## Release: `.github/workflows/ios-testflight.yml` ("iOS TestFlight")

**Automatic run**: push a matching change to `main`. **Manual run**: Actions > iOS TestFlight > Run workflow. Inputs:

* `dry_run` (default on): unsigned `xcodebuild archive` for `generic/platform=iOS`, archive
  checks, and the zipped archive uploaded as the `Swarm-iOS-unsigned-xcarchive` artifact.
  A notice lists which signing secrets are present and missing (names only).
* `build_number_offset` (default 0): a lower bound of run number plus offset. The allocator
  chooses the maximum of that bound, `run_number * 100 + run_attempt`, the previous
  reservation plus one, and the highest uploaded App Store Connect build plus one.
  A real release reads every page of the app's uploaded builds and fails closed if the
  API is unavailable. Existing non-integer build versions require an allocator migration.
  Before archiving, the serialized job saves `ios-build-number-<run id>-<attempt>` as a 90-day reservation
  artifact, including dry runs. Failed or uncertain uploads consume their number, so
  reruns and removal of an offset cannot reuse it while Apple is still processing.
  Each attempt has its own artifact; saving a new reservation never deletes the old one.
  Do not delete the newest reservation. An expired/unreadable reservation stops the job;
  recover its high-water mark before retrying. App Store Connect also protects against
  already uploaded builds if older reservation artifacts have been removed.

Real run (a push, or manual `dry_run` off):

1. Checks the four repository secrets. A push with missing secrets skips cleanly with a
   notice listing only names. A manual real run with missing secrets fails immediately.
2. Decodes `APP_STORE_CONNECT_KEY_P8` to a temporary `AuthKey.p8` with owner-only
   permissions, never prints it, and deletes it in an `always()` cleanup step. Native tool
   output is redacted before it is printed or saved as a log.
3. The shared manual signing bootstrap validates existing App IDs/capabilities and
   creates or reuses an Apple Distribution identity in the dedicated CI keychain.
   It creates/reuses an owned App Store profile per app/extension target. Archive
   uses manual signing, the exact certificate fingerprint and per-target profiles,
   with no provisioning-update or API flags. No development certificates are used.
4. Verifies the archive (`scripts/apple-ios-verify-archive.sh`): bundle ID, version and
   build, minimum iOS 17, icon, launch screen, privacy manifest, usage strings, URL scheme,
   no ATS exceptions, no test hooks. The shared signing verifier additionally checks
   distribution identity, team, application identifier, profile UUID and no debugger access.
5. `xcodebuild -exportArchive` uses `method=app-store-connect`, `destination=export`,
   manual signing and a per-bundle profile map without changing the reserved build.
   The `.ipa` uploads with altool, or iTMSTransporter if altool is unavailable. An
   uncertain upload is never retried through another tool.

See [Apple release runner](apple-release-runner.md) for the persistent CI keychain,
exact profile cleanup, stale-state recovery and cache inspection/reset instructions.
The default/login/system keychains are never modified, and no Apple certificates
or profiles are revoked/deleted.

The build then appears in App Store Connect > TestFlight after Apple's processing (usually
10 to 30 minutes). Internal testers can install it right away; external testers need a
Beta App Review the first time.

Pull requests do not trigger this workflow. Push Notifications and APNs are not added by
this release pipeline. TestFlight delivery still depends on Apple processing and tester approval.

## Screenshots

The existing screenshot tooling (outside this release pipeline) captures the main screens on **iPhone 16 Plus** (6.7 inch,
1290 x 2796) and **iPhone 16** (6.1 inch, 1179 x 2556) and uploads them as the
`ios-screenshots` artifact. Screens: sign-in, chat home (the Coordinator conversation with the composer), a chat with
its run log open (web search, browser and shell steps), bots, jobs and tasks, computer, connected apps, settings, usage.

How it signs in without a real account:

1. `scripts/apple-screenshot-server.mjs` seeds a throwaway SQLite database with
   `tests/fixtures/ios-screenshots.seed.mts` (invented demo account "Alex Demo" with four
   bots, chats, tasks, routines, jobs and two weeks of usage) and serves the built web app
   on `http://127.0.0.1:8787`. Its environment is built from scratch, every outbound
   request to another host gets an empty response, and the Google and Apple values are
   placeholders that only make the sign-in buttons visible.
2. The Debug app is launched with `-serverAddress http://127.0.0.1:8787` (Debug builds
   accept localhost), the seeded demo session and a hash route per screen.
3. The UI test `testCaptureScreenshots` waits for each screen's expected text (and opens the
   run log on the tool call screen), then asks a watcher in the job for a capture. The watcher
   saves the simulator framebuffer with `xcrun simctl io screenshot`, which gives the exact
   App Store sizes (XCUITest's own capture of the iPhone 16 is one pixel narrow). The status
   bar is overridden to 9:41 with full battery. The job fails unless every device has 9
   images of exactly 1290 x 2796 (iPhone 16 Plus) or 1179 x 2556 (iPhone 16).

It never touches the live app or its database. The connected apps screen shows "No
connections" because no Composio account is used.

The disabled iOS CI workflow is not re-enabled by this release pipeline. Its screenshot
tooling can be run separately on a Mac when preparing an App Store submission.

## App Review demo account (plan only)

App Review must be able to sign in. Do not use a real person's account. Plan:

1. Create a dedicated account on the live app with **phone sign-in** on a number the team
   controls, for example a virtual number, named "App Review Demo". Phone sign-in avoids
   giving Apple a Google password or two factor prompts.
   *If phone codes cannot be shared with reviewers*, ask for a server side review login
   (an allow-listed email and one time code that only works for this account) before
   submitting. Do not enable `DEV_LOGIN` on the live server.
2. Seed it by hand with safe content: a primary bot ("Coordinator"), two helper bots, one
   chat that shows a tool call and an inline chart, one routine, no connected personal
   apps, a low monthly API allowance so it cannot run up cost.
3. Put the sign-in steps and the number in App Store Connect > App Review Information, not
   in this repository.
4. Rotate or disable the account after review.

**App Review notes** (paste into App Store Connect, filling in the bracketed part):

> Swarm is a workspace for AI teammates ("bots") that chat, use tools and work on tasks for
> you. Sign in on the first screen with "Continue with phone" using [number], then enter
> the code [how the reviewer gets the code]. Sign in with Apple and Google are also offered.
> After signing in, open the Coordinator chat to see a completed task with tool steps and a
> chart. Settings > Usage shows usage. The camera and photo library are used only when you
> attach a photo in a chat. The microphone is used only when you start a voice chat or
> dictation. The app needs an internet connection; all data stays on the Swarm server.

**TestFlight "What to test"**:

> Thanks for testing Swarm for iPhone.
> 1. Sign in with Apple, Google or your phone number.
> 2. Open a bot's chat and send a message. Watch the run log as it works.
> 3. Attach a photo (camera and library) and download a file the bot made (share sheet).
> 4. Try voice: tap the microphone in a chat, or use the "Talk to Swarm" shortcut.
> 5. Connect an app in Settings > Connected apps. It opens Safari and returns to Swarm.
> 6. Pull down to refresh, turn on Airplane Mode and back off, rotate the phone.
> Report anything that looks wrong with a screenshot from the TestFlight app.

## Owner steps (Apple account holder)

1. **Apple Developer Program**: make sure the membership is active and the latest Program
   License Agreement is accepted at https://developer.apple.com/account. Apple blocks
   signing until it is.
2. **Team ID**: developer.apple.com/account > Membership details > Team ID (10 characters;
   the project uses `A77YW376ZH`).
3. **Bundle ID**: Certificates, Identifiers & Profiles > Identifiers. Register (or confirm)
   the App ID `so.swarms.app` with the **Sign in with Apple** capability enabled (Primary
   App ID). CI requires an existing App ID and never creates or changes its capabilities.
4. **App record**: App Store Connect > Apps > + > New App: platform iOS, name "Swarm" (or an
   available variant), primary language, bundle ID `so.swarms.app`, SKU of your choice.
5. **API key**: App Store Connect > Users and Access > Integrations > App Store Connect API >
   Team Keys > Generate. Use the **Admin** team key with access to Certificates,
   Identifiers & Profiles for the shared manual-signing bootstrap. Download `AuthKey_<KEYID>.p8`
   once and note the Key ID and the Issuer ID.
6. **Sign in with Apple for the live app**: on the Services ID used for web sign-in
   (`so.swarms.app.web`), add the domain `swarm-team-app.fly.dev` and the return URL
   `https://swarm-team-app.fly.dev/api/auth/apple/callback`.
7. **Fly secrets** for the live app (they enable the native Apple button on iPhone):
   `APPLE_IOS_CLIENT_ID=so.swarms.app`, plus `APPLE_TEAM_ID`, `APPLE_KEY_ID` and
   `APPLE_PRIVATE_KEY` (the Sign in with Apple key, not the App Store Connect API key) if
   they are not already set. See [apple-sign-in.md](apple-sign-in.md).
8. **GitHub secrets**: github.com/agenticwizzard007/grokbot-clone > Settings > Secrets and
   variables > Actions > New repository secret:
   * `APP_STORE_CONNECT_KEY_ID`: the Key ID
   * `APP_STORE_CONNECT_ISSUER_ID`: the Issuer ID
   * `APP_STORE_CONNECT_KEY_P8`: output of `base64 -i AuthKey_<KEYID>.p8` (one line)
   * `APPLE_TEAM_ID`: the Team ID
9. **Run**: push an Apple app change to `main`, or use Actions > iOS TestFlight > Run
   workflow on `main` with `dry_run` unchecked. Then in
   App Store Connect > TestFlight add internal testers, or fill in "What to test" and
   submit for Beta App Review for external testers. Export compliance is already answered
   by `ITSAppUsesNonExemptEncryption = false`.

## Privacy policy before submission

The owner must review `docs/privacy-policy-draft.md`, complete its deployment-specific
items, and approve and publish the policy at an owner-controlled HTTPS URL. The draft
is not served as a live policy. Set `PRIVACY_POLICY_URL` on the public server to the
approved URL and enter that same URL in App Store Connect. In a platform deployment,
set it on the public platform service; set it on standalone servers for standalone use.

The optional `privacyPolicyUrl` in public `/api/version` metadata supplies the links on
the signed-out screen, web Settings and iOS Server settings > About this app. Invalid,
non-HTTPS, credential-bearing or unset URLs hide the links. No new feature flag is
introduced. Verify all three links before submission, including on an iPhone. Completing
this owner step is still required for ios-3 launch readiness.
