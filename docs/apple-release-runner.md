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
archives, logs, exports and caches. altool uses this directory's `private_keys`,
never an installed key in the owner's home. Signing creates a randomly named
temporary keychain, saves and replaces the search list for the job, and restores
the original list during unconditional cleanup. No script changes the default
keychain or unlocks/imports into the login or system keychains.

TestFlight cleanup preserves pre-existing provisioning profiles in both Xcode
profile locations. It removes newly added profiles only for that job's bundle
and team. The direct-download lane embeds its profile in the build product and
does not install it in the owner's profile directories. API keys, temporary
keychains and build products are removed on success or failure after artifact
upload. Only the pinned public Node runtime cache is retained for the cache
action's post-job save.

Automatic provisioning remains enabled. Linux tests cover the lifecycle using
synthetic keychain commands, not Xcode's internal certificate creation. The first
native signed TestFlight run must verify that Xcode-generated signing identities
use the temporary keychain. This change deliberately does not make the temporary
keychain the account's default or restore the login keychain as default.

Local checks: `npm run test:apple-runner`, `npm run test:ios-release`,
`npm run test:mac-testflight`, and
`python3 -B -m unittest discover -s scripts/mac-release -p 'test_*.py'`.
