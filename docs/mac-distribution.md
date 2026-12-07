# Mac direct-download releases

`release-mac.yml` releases Swarm after each push to `main` that changes `apple/**`, `companion/**`, `scripts/mac-release/**`, `scripts/package-apple-mac.sh`, `scripts/apple*.sh` or the workflow itself. Manual dispatch remains available. There are no pull request triggers or environment approvals. `mac-build.yml` only uploads test artifacts and cannot publish or modify public releases.

The stable download used by Settings, Computer is:

https://github.com/agenticwizzard007/grokbot-clone/releases/download/mac-latest/Swarm-macOS.dmg

Open the signed DMG and move Swarm to Applications once. Signed releases pass Gatekeeper without Control-click Open or Open Anyway. Sparkle checks for updates daily and installs signed updates. The Swarm app menu also has **Check for Updates...**. Initial Screen Recording, Accessibility, Automation and microphone permissions still need the user's approval. Keeping the bundle ID and Developer ID team stable preserves the app's identity across updates. Moving from an old ad-hoc app to the first signed app can require granting permissions once more; macOS still controls permission resets.

## Repository secrets

Use Settings > Secrets and variables > Actions > Repository secrets. Do not use the `mac-release` environment with required reviewers: it would block automatic releases. No release credentials are exposed to pull request events. Restrict changes to release workflows and main to trusted maintainers.

| Secret name | Contents |
| --- | --- |
| `APPLE_TEAM_ID` | Apple Developer Team ID used by the certificate and profile. The signing helper retains the previous default team for legacy setups. |
| `APP_STORE_CONNECT_KEY_ID` | App Store Connect team API key ID with permission to notarize. |
| `APP_STORE_CONNECT_ISSUER_ID` | The API key's issuer UUID. |
| `APP_STORE_CONNECT_KEY_P8` | Base64 of the `.p8` file, exactly the same format as iOS TestFlight. |
| `APPLE_DEVELOPER_ID_P12` | Base64 of a password-protected `.p12` containing one Developer ID Application certificate and its private key. Development, Distribution and Installer certificates do not work here. |
| `APPLE_DEVELOPER_ID_P12_PASSWORD` | The nonempty `.p12` export password. |
| `APPLE_DEVELOPER_ID_PROFILE` | Base64 Developer ID provisioning profile for `so.swarms.app.macos`, authorizing the signing certificate. Native Sign in with Apple is enabled only when its entitlements grant `Default`. |
| `SPARKLE_ED_PRIVATE_KEY` | Base64 of the 32-byte Ed25519 seed corresponding to `SUPublicEDKey` in `apple/Configuration/macOS-Info.plist`. Keep this key stable across releases. |

Legacy `APPLE_ASC_KEY_ID`, `APPLE_ASC_ISSUER_ID` and raw PEM `APPLE_ASC_PRIVATE_KEY` are still accepted as fallbacks for the App Store Connect names. The new names take precedence. These API credentials are separate from the server's Sign in with Apple key.

Keep private keys in a secret manager, never source, chat, release notes or artifacts. The generated Sparkle seed is stored outside the checkout at `~/.swarm-release-secrets/sparkle_ed25519_private.txt` with permissions `0600`. Only its public key is committed. Preserve the seed before disposing of the build workspace. An authorized owner can set only this repository secret without displaying it:

```bash
gh secret set SPARKLE_ED_PRIVATE_KEY -R agenticwizzard007/grokbot-clone < ~/.swarm-release-secrets/sparkle_ed25519_private.txt
```

## Signed release path

1. Read `MARKETING_VERSION` from `apple/project.yml`. Use the workflow run number plus a build offset for `CFBundleVersion`. The initial migration automatically starts above the old `mac-latest` build. Later releases carry the offset forward in release metadata. The optional `build_number_offset` input or `MAC_BUILD_NUMBER_OFFSET` repository variable can raise it. Stale runs, reruns and explicit build overrides that do not increase the build number are rejected. Start a new manual run to retry a published build.
2. Regenerate the Xcode project with the pinned `scripts/apple-xcodegen.sh`, run native policy tests, stage pinned Node and Playwright dependencies, and build the universal Release app. The release path does not compare the regenerated project with the committed project. Regenerate and commit the project on a Mac when available; Linux cannot run XcodeGen or Xcode.
3. Check that Debug parity hooks are absent and inventory every Mach-O file. Unknown native code fails closed. Sign Node with its JIT entitlements, the launcher, Sparkle's Autoupdate, Updater.app and XPC services, then Sparkle.framework, then Swarm.app. Keep the downloader's sandbox and network entitlements. Use hardened runtime and secure timestamps, without `--deep` signing. The legacy ad-hoc build uses the same signer: both replace Sparkle's upstream resource seal after Xcode strips Headers and PrivateHeaders, then verify the complete app with `codesign --verify --deep --strict`. Universal release dry runs also exercise the legacy sign/verify entry points.
4. Validate the certificate, team, expiry and Developer ID provisioning profile. Notarize the app ZIP with `notarytool --key/--key-id/--issuer --wait`, staple the app and assess it with Gatekeeper. Create the final ZIP and DMG. Sign, notarize, staple and assess the DMG as well.
5. Download the checksum-pinned Sparkle 2.10.1 tools. Write the update seed to a temporary `0600` file, check its public key against the app, sign the final ZIP with `sign_update --ed-key-file`, and verify the signature. Create one appcast item with the build number, marketing version, macOS 14 minimum, immutable download URL, size and Ed25519 signature. Release notes link to the versioned release page.
6. Delete temporary keys and the signing Keychain, including an `always()` cleanup attempt. Smoke test the runtime without credentials. Verify artifact provenance and checksums, then create `mac-v<version>-<build>`. Existing versioned releases are never overwritten. Refresh the `mac-latest` prerelease with fixed `Swarm-macOS.dmg`, `Swarm-macOS.zip`, `appcast.xml`, `SHA256SUMS` and `release-manifest.json` names. Neither release becomes GitHub's generic latest release. The appcast points to the immutable ZIP, never the mutable ZIP on `mac-latest`.

Sparkle is a macOS-only Swift package dependency. The updater starts only in signed Release builds. Debug, parity and ad-hoc builds do not start it. No iOS updater, authentication changes or server changes are part of this pipeline.

## Missing credentials and manual runs

If any required secret is missing, the workflow emits a notice with missing names and uses the unsigned fallback. A partial configuration also emits a warning. It still publishes the ad-hoc DMG and ZIP to both the versioned release and `mac-latest`, preserving the existing download. It does not publish an appcast and removes any previous appcast from `mac-latest`. Existing signed installations therefore never receive an unsigned update. Invalid credentials that are present, failed signing, rejected notarization and failed signature verification stop publication.

Unsigned installs still need Control-click Open or, on macOS 15 and later, System Settings > Privacy & Security > Open Anyway. Sign in with Apple and automatic updates are unavailable. Ad-hoc updates may require macOS permissions again. A user of an old unsigned build must manually install a signed release once to enter the update path.

Manual `dry_run=true` ignores credentials and uploads ad-hoc DMG and ZIP Actions artifacts without publishing. Existing `ref`, `version`, `build_number`, `server_origin` and `architectures` inputs still work. Blank version/build inputs use the automatic values. Credentialed publication must use the workflow's own main commit or a Mac version tag whose commit is on main. Arbitrary refs are supported only for dry runs. Manual non-dry runs with missing credentials use the same unsigned fallback as pushes.

Local policy checks:

```bash
python3 -m unittest discover -s scripts/mac-release -p 'test_*.py'
```

The Python suite covers credential selection, source policy, increasing builds, Sparkle's nested inventory, signing and notarization order, appcast provenance, unsigned fallback restrictions and cleanup. Synthetic tests do not prove real Apple signing, notarization, permissions or installation. Those need a macOS release and device testing.


Mac signing derives its effective entitlements from the reviewed source template.
When the Developer ID profile does not authorize `com.apple.developer.applesignin`
as `[Default]`, the release omits only that entitlement, emits a warning, and records
`nativeSignInWithApple: false` in `release-manifest.json`. An authorized profile
preserves the entitlement and records `true`. The app checks its running signature
and hides Apple sign-in, reauthentication and account-linking buttons when disabled;
Google, OpenRouter and phone sign-in remain available. Native authorization is also
guarded against direct invocation. All signature, notarization, staple, Gatekeeper
and appcast gates still apply. Portal grouping is owner work; no Apple account
configuration is changed by the release.
