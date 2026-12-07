# Swarm for iOS and macOS

The Apple apps share a SwiftUI shell and load the existing Swarm interface in WebKit. They connect to a hosted Swarm server; model keys, SQLite, routines, and bot execution stay on that server. On macOS, [Use this Mac](mac-control.md) can explicitly pair an app-managed companion for local terminal, filesystem, browser and desktop access. Quitting Swarm stops that companion and its owned work; closing its windows alone leaves the menu-bar app and any running control active. Server-side work continues. Development builds are not notarized releases.

Supported platforms: **iOS/iPadOS 17+** and **macOS 14+**. No Electron, Capacitor, CocoaPods, or third-party Swift packages are required. XcodeGen generates two app targets, two policy-test targets and an iPhone UI test target from `apple/project.yml`.

## Run in Xcode

On a Mac with Xcode 15 or newer and its command-line tools selected:

```sh
npm run apple:open
```

The generated `apple/Swarm.xcodeproj` is checked in and can also be opened directly. Install `xcodegen` with Homebrew if you edit `apple/project.yml`; the scripts regenerate the project whenever XcodeGen is available.

Select **Swarm-iOS** and an iPhone/iPad simulator, or **Swarm-macOS** and My Mac, then Run. Set your Apple development team in Signing & Capabilities before running on a physical iPhone. The iOS bundle ID is `so.swarms.app`; the Mac bundle ID is `so.swarms.app.macos`. Change them if your organization uses different identifiers. Keep the callback scheme `so.swarms.app` aligned with `server/src/native-auth.ts`, `SignInAttempt.swift`, and both Info plists if you change it.

From a terminal:

```sh
npm run apple:macos   # compile a development Mac app
npm run apple:ios     # compile for the iOS simulator
npm run apple:test    # run the native URL/authentication policy tests on Mac
```

The scripts use unsigned builds so CI needs no developer credentials. For a runnable Mac development build, run through Xcode with local development/ad-hoc signing. The Mac target is unsandboxed with hardened runtime for optional local computer control; iOS remains unchanged. The resulting apps are under `apple/build/Build/Products/Debug/Swarm.app` (Mac) and `Debug-iphonesimulator/Swarm.app` (simulator). Simulator apps cannot be installed on a physical phone.

The `iOS build` workflow (`.github/workflows/ios-build.yml`) runs only by manual dispatch. It runs `npm run apple:ios`, runs the `Swarm-iOSTests` unit tests on an available iPhone simulator, and uploads the unsigned simulator `Swarm.app` as an artifact. It uses no signing secrets.

The `iOS CI` workflow (`.github/workflows/ios-ci.yml`) runs on pull requests that touch `apple/**`: it checks that the committed Xcode project matches `project.yml` (XcodeGen 2.49.0 via `scripts/apple-xcodegen.sh`), builds, runs `Swarm-iOSTests` and the `Swarm-iOSUITests` launch test, and builds an unsigned Release app. The `iOS TestFlight` workflow archives, signs and uploads to TestFlight. See [ios-testflight.md](ios-testflight.md).

Other automatic native CI builds are paused while app work is deferred. The `Shared app checks` workflow still runs the shared web, voice, authentication and companion checks on Linux. Use the local commands above for native development; the separate `Mac direct download` workflow remains available by manual dispatch.

## Server configuration

The app defaults to `https://swarm-team-app.fly.dev` (a release build can stamp another origin; a server the user already saved in Server settings is kept). Use the native **… → Server settings** menu to point at your own server. It requires an HTTPS origin with no path, query, or embedded credentials. Debug builds additionally accept `http://localhost:8787` (and loopback IPs). Localhost on a physical iPhone is the phone itself; use an HTTPS server reachable from the device.

Build and deploy **this version of the server and web app together** before using native Google sign-in or the new phone layout. Set `APP_URL` and `SERVER_URL` to that same public origin. A production server should have `DEV_LOGIN=0`. Keep the usual model and Composio keys on the server, never in the Apple project. The apps require connectivity and do not bundle or start the Node server. Packaged Mac builds include a local companion and its runtime, launched only from the native consent controls; ordinary development builds can omit that payload.

For local development, run `npm run build`, start the API, and connect the Debug app to `http://localhost:8787`. The API serves the built web interface. When developing Google authentication, use one publicly reachable HTTPS origin for both app and API so browser cookies and callbacks stay on the same host.

## Authentication and connected apps

Apple, Google, and phone are supported across all clients. [Configure Sign in with Apple](apple-sign-in.md) for the native Apple sheet, web authorization, account linking, and deletion/revocation. The confirmed signing team is `A77YW376ZH`.


Phone-code sign-in runs inside WebKit and retains its HttpOnly session cookie in WebKit's persistent data store. Google sign-in uses `ASWebAuthenticationSession`, avoiding embedded-browser OAuth restrictions:

1. The native app creates a random verifier and state, keeping both in memory, and sends an SHA-256 challenge to `/api/auth/native/start`.
2. The server binds that attempt to the system browser using an HttpOnly cookie. Google's existing browser-bound callback verifies the account.
3. The browser returns `so.swarms.app://auth` with a one-use code and matching state. The code expires in 60 seconds. No session token is placed in a callback URL.
4. The native app validates the callback and sends the code and verifier to `/api/auth/native/exchange`. The server verifies PKCE, consumes the code, and sets the HttpOnly session cookie. The app copies that cookie into WebKit and loads Swarm.

Pending attempts expire after ten minutes. Expired, reused, malformed, mismatched, or unverified codes cannot establish a session. Arbitrary app deep links cannot sign in: authentication callbacks are accepted only by the live system-browser session. Browser login continues to work as before.

Connected-app authorization opens in the default browser. Native requests receive a signed callback bound to the account, app, bot, transcript card, and a fifteen-minute expiry. This allows a callback to confirm the right connection even if the browser is signed in to another Swarm account. The browser keeps **Return to Swarm** and **Open in browser** links visible. Returning to the native app requires a click and opens separately, preserving the fallback page if the browser cannot open the app. There is no automatic custom-scheme navigation. The link carries the configured server origin and, when known, the initiating chat's ID-based route. The app keeps its saved server, returns to the chat without reloading an open page, and refreshes connections and messages. A cold launch loads the saved server before opening the chat. Loads check `/api/version` with a six-second timeout and stop waiting for the main page to commit after twelve seconds. Any same-origin HTTP response counts as reachable, including a development server without a release manifest. Both checks stop when the main page commits. A failed load clears the queued chat destination; **Try again** repeats the checks, and **Server settings** opens with the current address. On Mac, a connection link that starts a second copy hands off only to a running copy with a readable numeric build version at least as new as its own. The highest build wins; equal builds prefer the earlier process. Unknown or older builds keep this copy open, and failed forwarding or an exited target does not terminate it. Return links reopen the main window even when it was closed and only the menu bar remained. No native login session is created by that callback.

**Clear local sign-in data** removes this app's WebKit cookies and local website settings for every server. On Mac it also stops local computer control and removes its pairing grants from Keychain. It does not delete accounts, bots, or conversations on the server. Use the web app's Log out action to revoke the active server session.

## Native behavior

- The Mac uses a native window and menu commands; the iPhone and iPad use native navigation and respect safe areas and the keyboard.
- The shared interface has a phone drawer for bots, full-width chat/details, and scrollable settings and dialogs.
- Navigation stays within the configured server origin. External links open in the system browser; the app exposes no JavaScript-to-native bridge.
- Microphone requests from the server's main frame prompt for permission. Camera and foreign-frame capture are denied. Voice calls need the app in the foreground; no background-audio entitlement is requested.
- Downloads use the Mac save panel or the iOS share sheet. File uploads use WebKit's picker (with an explicit open panel on Mac).
- Native connection errors offer retry and server settings. Returning from the background resynchronizes messages and connected apps without discarding drafts.
- The Mac has native **Use this Mac** controls and a menu-bar running/stopped indicator, Stop, and Disconnect. Four explicit approvals bind local access to the current account and server; native OS privacy controls gate protected desktop actions. The app manages a bundled companion as the signed-in OS user, with a Keychain token and no generic JavaScript-to-native shell bridge. See [Mac control and packaging](mac-control.md).

## iPhone Action Button: Talk to Swarm

The iOS app publishes **Talk to Swarm** as an App Shortcut. On an iPhone with an Action Button, open **Settings → Action Button → Shortcut → Choose a Shortcut → Swarm → Talk to Swarm**. iOS requires the user to make this assignment; apps cannot reassign the hardware button themselves. The shortcut also works from Shortcuts, Siri, and the app’s **… → Talk to Swarm** menu.

Press and hold the Action Button to bring Swarm forward, open the agent marked `isPrimary`, and start its existing realtime voice conversation. It uses the agent’s saved voice settings and keeps the chat history. An existing main-agent call is reused and unmuted; a call with another agent is ended before starting the main one. It never falls back to another agent just because that chat was last open.

The device must be unlocked, Swarm must be signed in, and microphone permission must be allowed. A shortcut invoked during startup or sign-in waits for the interface and bot roster. Pending requests can be cancelled and expire after five minutes; switching servers or clearing local sign-in data cancels them. The native app delivers a one-way, same-origin request to the web interface, with no new JavaScript-to-native privileges or authentication bypass. Browser-only visits do not install the native shortcut entry point.

After installing a new native build, open Swarm once so iOS can discover the shortcut. A hosted web update alone cannot add an App Intent to an older native binary. Verify the physical Action Button, device unlock, microphone prompt, and audio playback on an iPhone before release; Simulator and automated tests do not exercise the physical button.

## Validation

```sh
npm run typecheck
npm run build
npm run test:native-auth
npm run test:mobile
npm run test:voice-shortcut
npm run apple:ios
npm run apple:macos
npm run apple:test
```

The server authentication tests use an isolated temporary database and a simulated already-verified Google callback, with no provider calls. The browser tests serve the built frontend and mock API responses and exercise phone navigation, details, creation dialogs, settings, and draft-preserving resume at 320, 390, 844, and 1440 pixels. They use installed Chrome (`CHROME_PATH` can override its path). Native policy tests cover URL boundaries, authentication callbacks, Mac-control consent/account/session boundaries, local-only process arguments, and token-file privacy/cleanup.

Before shipping, also exercise real Google sign-in (success/cancellation), phone sign-in, app connections, microphone permission and voice, authenticated downloads/uploads, switching servers, offline recovery, and background/resume on a physical iPhone and a signed Mac build. Automated code-exchange tests do not establish that a particular production Google/Composio project is correctly configured.

## Distribution

Choose your Apple development team, signing identities and provisioning profiles, then archive the appropriate app target in Xcode. Use TestFlight/App Store Connect for iOS. The unsandboxed Mac control target uses direct Developer ID signing and notarization; it is not a Mac App Store sandbox target. Follow the [Mac packaging steps](mac-control.md#build-an-installable-mac-app) to stage verified Node runtimes and pinned Playwright dependencies, build a complete app, then sign and notarize it. This repository does not include signing credentials, a paid Apple Developer account, or an automatic update service.

The privacy manifest declares the app's local UserDefaults use and the account, conversation, attachment, audio, and usage data the hosted product can process for app functionality. Review those declarations and the App Store privacy answers against your deployed providers and retention policy. Supply your privacy policy, support URL, screenshots, reviewer access, and any required sign-in options before submission. Apple still reviews the complete product, including minimum functionality and account-deletion requirements; building the app is not App Store approval. Push notifications, offline chat, and background voice are not implemented.
