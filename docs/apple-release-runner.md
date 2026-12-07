# Apple release runner

The Mac direct-download package job and both TestFlight archive jobs accept the
repository Actions variable `APPLE_RUNNER`. Set it to the JSON array
`["self-hosted","swarm-mac"]` to use the owner's Mac. Delete the variable to return
to `macos-15`. The Ubuntu publisher is unchanged. Only these three workflows use
the variable; their triggers remain push to main and manual dispatch. PR build
workflows remain on GitHub-hosted runners.

Use one runner instance per macOS account. The keychain search list and Xcode's
provisioning profile directories are account-wide, so another signing process
must not run in the same account while the job is active. A dedicated runner
account avoids interference with interactive Xcode work.

The jobs use the runner's selected Xcode, including an existing `DEVELOPER_DIR`.
They do not use sudo, install Homebrew packages, or change `xcode-select`. The
pinned XcodeGen helper reuses a matching installed version; otherwise it installs
into the job's private cache. Checkout explicitly cleans the workspace.

Each job allocates a random mode-0700 directory under `RUNNER_TEMP` for API keys,
archives, logs, exports and caches. Upload tools receive the job's `private_keys`
directory and never need a personal API key. Key files and build products are
removed on success or failure after artifact upload. Failed-run artifacts contain
redacted logs only. Unsigned dry runs create no credentials and make no Apple API
calls. They retain the existing archive verification and artifact behavior.

## TestFlight: manual distribution signing

Both TestFlight lanes use `scripts/apple-signing-bootstrap.mjs` and the existing
Admin App Store Connect team key. Xcode receives manual per-target profile settings
and an exact identity fingerprint. Archive and export never receive
`-allowProvisioningUpdates` or API authentication arguments, so Xcode cannot create
or revoke a development certificate. The Mac App Store target remains sandboxed
and has no Sparkle dependency. The Developer ID DMG signing/notarization lane keeps
its separate temporary-keychain implementation.

The cache is `$HOME/.swarm-ci-signing` (0700), outside checkout and `RUNNER_TEMP`:

- `swarm-ci.keychain-db`: dedicated persistent keychain containing CI identities.
- `keychain-password.txt` (0600): random password generated once; never logged.
- `state.json` (0600): public certificate IDs, names and fingerprints.
- `active-job.json` (0600): previous search list and exact profile installation ledger.
- `pending-*.key` and `.csr` (0600): retained only until certificate import succeeds,
  so an uncertain API response can be recovered without blindly creating another cert.

Each real job prepends only this keychain to the saved user search list and unlocks
it. Imported keys allow codesign, productbuild, security and xcodebuild, with the
`apple-tool:,apple:,codesign:` partition list. No helper selects a default keychain,
reads login-keychain items, imports into login/system keychains, or revokes/deletes
any Apple certificate/profile. The `always()` step restores the exact prior search
list, locks the cache, and removes only profiles this job installed. The cache is retained unless its stored password is missing or rejected during
noninteractive recovery; only the dedicated CI keychain can then be recreated. Profile cleanup checks inode and content hash, preserving existing
profiles and files replaced by another process.

Before setup, `restore-stale` recovers the durable journal after a killed runner,
including when GitHub already cleared `RUNNER_TEMP`. With the runner idle, the exact
manual recovery command from a checkout is:

```sh
python3 scripts/apple-signing-keychain.py restore-stale
```

The bootstrap lists ASC certificates and reuses a valid cached identity matching
an unexpired `DISTRIBUTION` certificate. Mac also needs
`MAC_INSTALLER_DISTRIBUTION`, accepting the legacy common name
`3rd Party Mac Developer Installer`. Missing identities use a locally generated
RSA-2048 CSR. The returned certificate and private key are imported through a
short-lived PKCS12, removed immediately. Pinned Apple WWDR intermediates are
imported only into the CI keychain. Private-key identities are enumerated without
`-v`; `security verify-cert` separately validates each selected leaf against the CI
keychain. Untrusted existing identities fail without
issuing replacements. Certificate-limit failures show the public inventory
(type/name/expiry/id), then stop without revoking anything.

Profiles are named `swarm-ci IOS_APP_STORE <bundle-id>` or
`swarm-ci MAC_APP_STORE <bundle-id>`. Only active, unexpired profiles in this
namespace with the exact bundle and distribution certificate are reused. Invalid,
expired or different-certificate profiles remain on Apple's side; a new profile
gets a unique suffix. Each profile is installed in the legacy and current Xcode
profile locations for the job and removed with the exact installation ledger.

The generated target dependency graph supplies every application/extension bundle
ID. Today's iOS scheme has one app, `so.swarms.app`, and no extension targets. The
Mac App Store scheme has `so.swarms.app.macos`. Each target gets its own profile
specifier and entry in ExportOptions. Missing App IDs or capabilities stop with
the exact bundle/capability name; this tool never creates or alters App IDs.
iOS requires Sign in with Apple (`APPLE_ID_AUTH`) and its profile grant. On Mac,
a missing grant disables only native Apple sign-in, with a warning and a derived
entitlements file for that archive. The signing plan records
`nativeSignInWithApple` per bundle. The app hides Apple sign-in/linking buttons when
its running signature lacks the entitlement. Push and app group entitlements are
not currently declared. Their Apple-side configuration
cannot be verified in Linux; new entitlements must match the App ID and profile.

Archive verification checks the selected distribution fingerprint, team,
application identifier, embedded profile UUID and absence of debugger access for
all archived apps/extensions. Mac also retains sandbox, category, encryption,
universal architecture and no-Sparkle checks. Export uses local manual signing,
`destination=export`, exact distribution/installer fingerprints, and the per-bundle
profile map; it preserves the reserved version/build number. The upload helper
probes `xcrun altool --help`, falling back to `xcrun iTMSTransporter -help` only if
altool is unavailable. It never switches uploader after an upload attempt. Apple's
response passes through the existing secret redactor.

## Inspecting or resetting the cache

Stop the runner before recovery or maintenance. Inspect public identities without
exporting private keys or printing the password:

```sh
python3 scripts/apple-signing-keychain.py restore-stale
python3 -c 'import json,pathlib; print(json.dumps(json.loads((pathlib.Path.home()/".swarm-ci-signing/state.json").read_text()), indent=2))'
```

Keep a secure backup of the whole 0700 cache. Losing it loses the private keys;
Apple cannot download those keys again. To reset locally while retaining a
recoverable backup, restore state first and move the cache aside:

```sh
python3 scripts/apple-signing-keychain.py restore-stale
mv "$HOME/.swarm-ci-signing" "$HOME/.swarm-ci-signing.backup.$(date +%Y%m%d%H%M%S)"
```

This does not delete any Apple certificate or profile. The next real job creates
a new cache and may need new certificates. If the account is at its certificate
limit, recover the backed-up cache instead; CI never resolves a limit by revocation.
Hosted runners also get a new local cache per machine and are subject to that limit.

Local checks: `npm run test:apple-signing`, `npm run test:apple-runner`,
`npm run test:ios-release`, `npm run test:mac-testflight`, and
`python3 -B -m unittest discover -s scripts/mac-release -p 'test_*.py'`.
Tests use synthetic identities and mocked Apple/security commands. This Linux
workspace cannot verify Xcode 27.2 signing or which uploader is installed; the
runtime probe and the first native release exercise those paths.

## App Store Connect query compatibility

The bootstrap uses only `filter[identifier]` and `limit` on the bundle-ID collection,
`limit` on the certificate collection, and `filter[profileType]` and `limit` on the
profile collection. Detail and relationship requests have no query parameters;
collection responses still follow Apple's `links.next` when present. It does not
request `/bundleIds/{id}/profiles`, or send `include`/`fields` parameters.

These requests were checked against Apple's [published OpenAPI specification](https://developer.apple.com/sample-code/app-store-connect/app-store-connect-openapi-specification.zip)
on 2026-12-07. The schema lists `limit` for bundle-ID capabilities, but the live API
rejects it with `PARAMETER_ERROR.ILLEGAL`; omit it there and on certificate
relationships. The current iOS archive embeds no extension targets and requires
only `so.swarms.app`. Future embedded app/extension App IDs are checked explicitly.


## Noninteractive keychain preparation

Before each signing operation, the shared helper explicitly unlocks the CI keychain
with its mode-0600 password file **before** changing keychain settings. Calling
`set-keychain-settings` on a cache locked by the previous job can itself open a
macOS password dialog. The helper then sets `-lut 21600` and unlocks again.
Security commands have `/dev/null` stdin and a 120-second timeout. Known interaction
errors stop with recovery instructions; no password, private key or raw security
output is logged. Never enter the login-keychain password for a CI operation.

Both TestFlight workflows invoke `python3 scripts/apple-signing-keychain.py unlock`
immediately before archive/export. The bootstrap preflights every security and
codesign operation, and the uploader preflights both tool selection and upload.
The Developer ID lane uses the same unlock primitive before native signing tools,
using its job-owned temporary password file. Every private-key import trusts the
four explicit Apple tools and reapplies `apple-tool:,apple:,codesign:` partitions;
later public certificate imports reapply them too. Unsigned dry runs do not unlock
or create signing identities.

Public intermediate certificates do not create private keys. Before partition
setup, TestFlight checks private-key identities in only the CI keychain using the
`basic` policy, which includes Mac installer identities. Empty caches skip partition
setup until the distribution key/certificate is imported. The exact missing-item
error (exit 1 or 44 on different macOS versions) is tolerated during intermediate
setup only after confirming the cache is empty. Missing identities or partition
errors after private-key import remain fatal. Developer ID imports its P12 into a
separate temporary keychain before any partition operation.

At bootstrap, a missing/rejected cached password triggers recovery of exactly
`~/.swarm-ci-signing/swarm-ci.keychain-db`: restore the prior search list, delete
only that CI keychain, write a fresh random 0600 password, create/unlock the cache,
and let bootstrap reuse/create distribution credentials. No Apple-side certificate
or profile is revoked/deleted. An error during an unlock after bootstrap also
recovers the cache, but stops the job so a rerun can create a fresh signing plan;
it never archives with identity metadata from the lost keychain. A certificate
limit still stops with the public certificate inventory.

All three release workflows recover stale CI state at startup. Always-cleanup
restores the prior search list, removes the persistent CI entry, and locks it.
Developer ID cleanup locks and deletes only its temporary job keychain. The login
and system keychains are never unlocked, read for items, made default or modified.

## Archive verification and native diagnostics

The shared TestFlight verifier inspects each executable architecture explicitly.
It binds the optional certificate-extraction prefix with
`--extract-certificates=<prefix>`; a separate argument may be interpreted as another
bundle path. Entitlement XML is read from stdout using `--entitlements :-`, while
identity details come from stderr. Each slice must match the selected Apple
Distribution fingerprint, team, profile and approved entitlements. Mac requires
sandbox; nested signatures retain deep, strict verification across architectures.

Both signing lanes report a sanitized command argument list and the final 20 lines
(up to 4096 characters) of stderr when a native tool fails. The shared renderer
masks credential arguments, known environment credentials, generated passwords,
JWTs, private-key blocks and absolute home paths before truncating. It never emits
stdout or falls back to raw output if rendering fails. Interaction failures still
stop with recovery instructions; timeout diagnostics retain safe partial stderr.
