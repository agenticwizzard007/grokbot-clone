# Apple release runner

The Mac direct-download package job and both TestFlight archive jobs accept the
repository Actions variable `APPLE_RUNNER`. Set it to the JSON array
`["self-hosted","swarm-mac"]` to use the owner's Mac. Delete the variable to return
to `macos-15`. The Ubuntu publisher is unchanged. Only these three workflows use
the variable; their triggers remain push to main and manual dispatch. PR build
workflows remain on GitHub-hosted runners.

Use one runner instance per macOS account. The default keychain, search list and Xcode's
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
temporary keychain with a random password, disables sleep/timeout locking, makes it
the account's default for the job and puts it first in the saved search list. Xcode
automatic provisioning can create development and distribution private keys there.
The password stays in a mode-0600 file in the private job directory and is never
logged. Partition access is set to `apple-tool:,apple:,codesign:` on this keychain
and refreshed after archiving, once Xcode has created signing keys. An empty
keychain's specific item-not-found response is harmless; other failures stop the job.
No script reads, exports, imports or changes items in login/system keychains.

The `if: always()` restore step runs `python3 scripts/apple-runner.py restore`,
including on cancellation. Using the values saved before keychain creation, it
performs these commands in order:

```bash
security default-keychain -d user -s "$previous_default"
security list-keychains -d user -s "${previous_search_list[@]}"
security delete-keychain "$temporary_keychain"
```

Restoration is idempotent. If a preference restore fails, both settings are still
attempted and the keychain is kept for retry instead of deleting a possibly active
default. Cleanup wipes API keys, P12 files and the temporary password even on that
failure. It retains only the encrypted keychain and recovery metadata until retry.

Every Apple release job runs `python3 scripts/apple-runner.py restore-stale` before
preparing new signing state. This also recovers after a force-killed runner, when
`always()` cannot execute. State is mode 0600 in the job directory, with a second
copy in the mode-0700 sibling directory
`$RUNNER_TEMP/../.swarm-apple-keychain-recovery`. That second copy survives GitHub
clearing `RUNNER_TEMP` at startup. Journals contain only paths/settings, never the
password or signing material, and are removed after successful restoration.
Recovery checks ownership, permissions and path containment before acting.

To restore manually from a checkout containing the helper, use the same runner
account with its runner temporary path, for example:

```bash
RUNNER_TEMP="/path/to/actions-runner-swarm/_work/_temp" python3 scripts/apple-runner.py restore-stale
```

Run recovery only when no Apple signing job is active. It restores saved defaults
and search lists, deletes disposable keychains, and cleans surviving job files.

TestFlight cleanup preserves pre-existing provisioning profiles in both Xcode
profile locations. It removes newly added profiles only for that job's bundle
and team. The direct-download lane embeds its profile in the build product and
does not install it in the owner's profile directories. API keys, temporary
keychains and build products are removed on success or failure after artifact
upload. Only the pinned public Node runtime cache is retained for the cache
action's post-job save.

Automatic provisioning remains enabled. Linux tests cover the lifecycle and
interrupted-job recovery using synthetic keychain commands. Native Xcode signing
and upload require verification on the Mac release runs.

Local checks: `npm run test:apple-runner`, `npm run test:ios-release`,
`npm run test:mac-testflight`, and
`python3 -B -m unittest discover -s scripts/mac-release -p 'test_*.py'`.
