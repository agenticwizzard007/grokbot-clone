# Mac TestFlight

The `Mac TestFlight` workflow builds the sandboxed `Swarm-macOS-AppStore` scheme for
`so.swarms.app.macos`. App Store Connect record: **Swarm for Mac: AI Teammates**,
Apple ID **6843963703**, SKU **swarm-macos**.

This lane is separate from `release-mac.yml`. The direct-download target, Developer ID
DMG/ZIP publication, notarization, Sparkle keys and appcast are unchanged. App Store
builds use TestFlight/App Store updates and contain neither Sparkle nor its menu/feed.

## Running it

Pushes to `main` affecting `apple/**`, the workflow or its release helpers upload when
all four repository secrets exist. A push with missing secrets reports a skipped
release. A manual non-dry run with missing secrets fails before building.

Manual dispatch defaults to `dry_run=true`: no Apple API key is written, no Apple API
is called, and no upload to Apple occurs. It archives an unsigned universal app,
verifies it and uploads `Swarm-macOS-AppStore-unsigned-xcarchive` as a GitHub artifact
for 14 days. Set `dry_run=false` to sign and upload. `build_number_offset` is an optional
nonnegative minimum offset, with the same semantics as the iOS lane.

The archive job uses `APPLE_RUNNER` when set, otherwise `macos-15`. It has a
60-minute limit and uses the `mac-testflight-upload` concurrency group. The whole
job is serialized without
canceling an upload already in progress.

## Signing

Use the same Admin team API key as iOS. No P12, installer certificate secret,
Developer ID profile or Sparkle seed is required for this lane.

| Repository secret | Value |
| --- | --- |
| `APP_STORE_CONNECT_KEY_ID` | App Store Connect API key ID |
| `APP_STORE_CONNECT_ISSUER_ID` | Team API issuer ID |
| `APP_STORE_CONNECT_KEY_P8` | Base64 encoding of the complete `.p8` PEM file |
| `APPLE_TEAM_ID` | Ten-character Apple Developer Team ID |

Xcode receives `-allowProvisioningUpdates`, the three API authentication arguments,
`DEVELOPMENT_TEAM` and automatic signing. The archive does not override
`CODE_SIGN_IDENTITY`: Xcode signs it with an Apple Development identity and automatic
profile. The app identifier/profile must authorize Sign in with Apple. Export then
re-signs for distribution using `method=app-store-connect`, automatic signing and
`destination=upload`. Xcode selects the Apple Distribution and Mac Installer
Distribution identities itself, including cloud signing through the Admin API key;
ExportOptions does not pin a locally installed certificate. If direct
export/upload fails, it exports a `.pkg` and uploads with `altool --type macos` and
the same API key. Export does not change the reserved build number.

Key files are mode 0600, PEM lines use the iOS masking mechanism, and all Xcode/altool
output passes through `apple-release-redact.py` before it reaches logs. An `always()`
step removes both the temporary API key and altool's key copy. No key files are
included in artifacts. Failed-run log artifacts contain the redacted logs only.

## Build numbers and verification

The allocator reuses the tested iOS policy but reads the `so.swarms.app.macos` app
record and only `mac-build-number-<run id>-<attempt>` artifacts. iOS uses its own
record and `ios-build-number-*` namespace. The number exceeds the last reservation
and every uploaded Mac build; it also accounts for run number, run attempt and the
offset. A reservation is saved for 90 days **before** archiving, including runs whose
upload fails or has an uncertain outcome. Expired reservations fail closed, as in
the iOS lane. Direct-download build numbers do not participate in App Store uploads.

The CI project is generated from `apple/project-app-store.yml`, which includes the
existing base project and adds a separate target. The committed `Swarm.xcodeproj`
and `apple/project.yml` are unchanged. The new target has no Sparkle dependency and
never stages the unsandboxed Node, Playwright or control-host payload.

`scripts/apple-mac-verify-archive.sh` checks bundle ID, version/build, macOS 14 minimum,
category, encryption declaration, icon, privacy manifest, microphone usage text,
callback scheme, both CPU architectures, default ATS policy, and absence of Sparkle,
MacControl payload and Debug hooks. Signed archives require an Apple Development
or Apple Distribution identity for the configured team, a matching unexpired profile,
and the effective sandbox entitlements in **both** architecture slices. Application
and team identifiers must match in both the signature and profile. A development
archive may contain registered devices and profile-authorized debugger access;
`app-store-connect` export replaces development signing with distribution signing.
Developer ID identities/profiles, unauthorized debugger access and extra sandbox
exceptions are rejected. Archive verification does not claim to verify the final
exported distribution signature. Unsigned runs check the entitlement template;
they cannot prove effective signing entitlements.

## Sandbox decisions and limitations

| App Store entitlement | Reason |
| --- | --- |
| `com.apple.security.app-sandbox` | Required isolation for Mac App Store distribution |
| `com.apple.security.network.client` | WebKit, HTTPS/WebSocket API requests, voice and native notifications |
| `com.apple.security.files.user-selected.read-write` | Existing NSOpenPanel uploads and NSSavePanel downloads |
| `com.apple.security.device.audio-input` | Voice and dictation, with the existing microphone prompt |
| `com.apple.developer.applesignin` | Preserve the app's Sign in with Apple capability |

There is no network-server entitlement, broad filesystem access, Apple Events
exception, Accessibility exception, child-process inheritance or Node JIT entitlement.
The current companion launches Node/Playwright and arbitrary terminal programs,
accesses files beyond user-selected locations, and drives other apps/desktop input.
Those operations cannot work as implemented within this sandbox. This variant
therefore disables local Mac control and shows an explicit explanation in Device
Access and the Mac control menu. The controller does not start its Mac-control
permission polling or companion. Chat, voice, notifications, user-selected file
transfers and bots using a remote/cloud computer remain available. The direct-download
app retains all local-control features. App Store Release connections use HTTPS;
the direct-download target retains its existing local-network ATS configuration.

`LSApplicationCategoryType` is `public.app-category.productivity` and
`ITSAppUsesNonExemptEncryption` is false: the app uses standard system transport
security, not custom non-exempt encryption. Device testing must still confirm
sandboxed microphone/file-picker flows and App Store/TestFlight processing.

Local regression command: `npm run test:mac-testflight`. Also run
`npm run test:ios-release` after changing the shared build-number policy. A Linux
workspace can run these policy/fixture tests but cannot compile the AppKit app or
prove Apple signing/upload. No secrets are needed by the tests.
