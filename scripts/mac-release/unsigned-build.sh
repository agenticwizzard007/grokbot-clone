#!/usr/bin/env bash
# Unsigned (ad-hoc signed) Swarm for Mac test builds. No Apple Developer ID, no secrets.
# Run after `scripts/package-apple-mac.sh build universal` has produced Swarm.app.
#
#   unsigned-build.sh sign
#   unsigned-build.sh verify <version> <build>
#   unsigned-build.sh smoke
#   unsigned-build.sh package <version> <build> <output-dir>
#   unsigned-build.sh parity-absent
#   unsigned-build.sh parity-smoke [scenario ...]
#
# parity-smoke (PAR-60) needs no Release app: it builds the Debug app (or uses SWARM_PARITY_APP),
# serves each parity scenario (tests/fixtures/parity-scenarios, default: every scenario for mac)
# from scripts/apple-screenshot-server.mjs --scenario, runs the app with the Debug-only hook in
# apple/Swarm/MacParityLaunch.swift and fails when an expected text is missing. Results and
# screenshots go to SWARM_PARITY_OUT (default .context/mac-parity). Build the web app first.
# With no scenario named it is the Mac verification of the parity capabilities (S27, PAR-62): every
# case in scripts/mac-release/parity-summary.mjs (limit, steer, waits, strip, jobs, connect, notify,
# plan) must be a mac scenario, pass and leave a screenshot; parity-summary.json records the result.
# parity-absent checks the Release app has none of the hook's strings (or the Debug probes' lines).
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
app="${SWARM_APP:-$repo/apple/build-distribution/Build/Products/Release/Swarm.app}"
payload="$app/Contents/Resources/MacControl"
origin="${SWARM_EXPECTED_ORIGIN:-https://swarm-team-app.fly.dev}"
fail() { echo "::error::$*" >&2; exit 1; }
[[ "$(uname -s)" == Darwin ]] || fail 'Unsigned Mac builds need macOS.'
if [[ "${1:-}" != parity-smoke ]]; then
  [[ -f "$app/Contents/MacOS/Swarm" ]] || fail "No built app at $app. Run scripts/package-apple-mac.sh build universal first."
fi

sign() {
  # Share the release signer's complete inventory and inside-out Sparkle resealing.
  # Xcode strips upstream framework headers, invalidating Sparkle's original seal.
  python3 "$repo/scripts/mac-release/release.py" adhoc-sign --app "$app"
}

verify() {
  local version="${1:?version}" build="${2:?build}" info="$app/Contents/Info.plist" details
  echo '== codesign -dv --verbose=4 Swarm.app'
  details="$(codesign -dv --verbose=4 "$app" 2>&1)"; echo "$details"
  grep -q '^Signature=adhoc' <<<"$details" || fail 'Swarm.app is not ad-hoc signed.'
  grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]+\(.*runtime' <<<"$details" || fail 'Swarm.app lacks the hardened runtime.'
  for arch in arm64 x64; do
    echo "== codesign -dv --verbose=4 MacControl/$arch/node"
    details="$(codesign -dv --verbose=4 "$payload/$arch/node" 2>&1)"; echo "$details"
    grep -q '^Signature=adhoc' <<<"$details" || fail "$arch node is not ad-hoc signed."
    grep -Eq 'flags=0x[0-9a-f]+\(.*runtime' <<<"$details" || fail "$arch node lacks the hardened runtime."
  done
  echo '== codesign --verify --deep --strict'
  codesign --verify --deep --strict --verbose=2 "$app"
  echo '== lipo -archs'
  local main_archs; main_archs="$(lipo -archs "$app/Contents/MacOS/Swarm")"
  echo "Contents/MacOS/Swarm: $main_archs"
  [[ " $main_archs " == *" arm64 "* && " $main_archs " == *" x86_64 "* ]] || fail 'Swarm is not universal (arm64 + x86_64).'
  echo "MacControl/arm64/node: $(lipo -archs "$payload/arm64/node")"
  echo "MacControl/x64/node: $(lipo -archs "$payload/x64/node")"
  echo "MacControl/arm64/control-host: $(lipo -archs "$payload/arm64/control-host")"
  echo "MacControl/x64/control-host: $(lipo -archs "$payload/x64/control-host")"
  [[ "$(lipo -archs "$payload/arm64/node")" == arm64 && "$(lipo -archs "$payload/x64/node")" == x86_64 ]] || fail 'Bundled Node runtimes have the wrong architectures.'
  echo '== plutil -p Info.plist'
  plutil -p "$info"
  for key in NSScreenCaptureUsageDescription NSAppleEventsUsageDescription NSMicrophoneUsageDescription; do
    plutil -extract "$key" raw -o - "$info" >/dev/null || fail "Info.plist lacks $key."
    echo "$key: $(plutil -extract "$key" raw -o - "$info")"
  done
  [[ "$(plutil -extract CFBundleShortVersionString raw -o - "$info")" == "$version" ]] || fail "CFBundleShortVersionString is not $version."
  [[ "$(plutil -extract CFBundleVersion raw -o - "$info")" == "$build" ]] || fail "CFBundleVersion is not $build."
  echo "Version: $version ($build)"
  echo '== effective entitlements: Swarm.app'
  local entitlements; entitlements="$(codesign -d --entitlements - --xml "$app" 2>/dev/null | plutil -convert xml1 -o - -)"
  echo "$entitlements"
  grep -q 'com.apple.security.automation.apple-events' <<<"$entitlements" || fail 'apple-events entitlement missing.'
  if grep -q 'com.apple.developer\.' <<<"$entitlements"; then fail 'Ad-hoc build carries a restricted com.apple.developer entitlement.'; fi
  echo '== effective entitlements: node'
  codesign -d --entitlements - --xml "$payload/arm64/node" 2>/dev/null | plutil -convert xml1 -o - -
  echo '== Gatekeeper (expected to reject an unsigned test build)'
  spctl --assess --type execute --verbose=2 "$app" 2>&1 || true
}

launch_hidden() {
  local bundle="$1" output="$2"
  shift 2
  # Call in the background: $! tracks open -W until this app exits. -n keeps LaunchServices
  # from reusing the owner's installed app with the same bundle ID; -g -j prevents activation.
  if [[ "$(open -h 2>&1)" == *--stdout* ]]; then
    exec open -g -j -n -W "$bundle" --stdout "$output" --stderr "$output" --args "$@" >"$output" 2>&1
  else
    exec open -g -j -n -W "$bundle" --args "$@" >"$output" 2>&1
  fi
}

hidden_app_pids() {
  local binary pid command_line
  binary="$(cd "$1/Contents/MacOS" && pwd -P)/Swarm"
  # command includes the executable path and optional arguments. Match the entire literal
  # path before the argument separator, preserving spaces and regex characters in the path.
  # Never match /Applications/Swarm.app, another build, or this path inside an argument.
  while read -r pid command_line; do
    if [[ "$command_line" == "$binary" || "$command_line" == "$binary"[[:space:]]* ]]; then echo "$pid"; fi
  done < <(ps -axww -o pid=,command=)
}

stop_hidden_app() {
  local bundle="$1" launcher="$2" pid waited=0
  while read -r pid; do kill -TERM "$pid" 2>/dev/null || true; done < <(hidden_app_pids "$bundle")
  while [[ -n "$(hidden_app_pids "$bundle")" ]] && (( waited < 5 )); do sleep 1; waited=$((waited + 1)); done
  # Bound cleanup too if the app ignores TERM. Recheck the exact binary path before killing.
  while read -r pid; do kill -KILL "$pid" 2>/dev/null || true; done < <(hidden_app_pids "$bundle")
  kill "$launcher" 2>/dev/null || true
  wait "$launcher" 2>/dev/null || true
}

smoke() {
  local native=x64 log="$HOME/Library/Logs/Swarm/Swarm.log" out stamp pid
  [[ "$(uname -m)" == arm64 ]] && native=arm64
  echo "== Bundled runtime ($native) through control-host"
  "$payload/$native/control-host" "$payload/$native/node" --version
  "$payload/$native/control-host" "$payload/$native/node" "$payload/companion/swarm-companion.mjs" --help >/dev/null
  "$payload/$native/control-host" "$payload/$native/node" "$payload/playwright/node_modules/@playwright/mcp/cli.js" --help >/dev/null
  echo 'Companion and Playwright MCP start under the bundled Node.'
  if [[ "$native" == arm64 ]] && arch -x86_64 /usr/bin/true 2>/dev/null; then
    echo "x64 node under Rosetta: $("$payload/x64/node" --version)"
  fi
  echo '== Launch smoke (20 s)'
  rm -f "$log"
  out="$(mktemp -t swarm-smoke)"
  stamp="$(mktemp -t swarm-smoke-start)"
  launch_hidden "$app" "$out" &
  pid=$!
  local waited=0
  while (( waited < 20 )); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1; waited=$((waited + 1))
  done
  local alive=no
  kill -0 "$pid" 2>/dev/null && [[ -n "$(hidden_app_pids "$app")" ]] && alive=yes
  echo "App alive after ${waited}s: $alive (open -W PID $pid)"
  if [[ "$alive" == yes ]]; then
    # Informational: give the first page up to 25 s more to finish loading, then capture the screen.
    local extra=0
    while (( extra < 25 )) && ! grep -q '^[^ ]* Loaded ' "$log" 2>/dev/null && kill -0 "$pid" 2>/dev/null; do sleep 1; extra=$((extra + 1)); done
    if grep -q '^[^ ]* Loaded ' "$log" 2>/dev/null; then echo "First page loaded within $((waited + extra)) s."; else echo "First page did not report loaded within $((waited + extra)) s (informational)."; fi
    if [[ -n "${SWARM_SMOKE_SCREENSHOT:-}" ]]; then
      screencapture -x "$SWARM_SMOKE_SCREENSHOT" 2>/dev/null && echo "Screenshot: $SWARM_SMOKE_SCREENSHOT" || echo 'Screenshot unavailable on this runner.'
    fi
    kill -0 "$pid" 2>/dev/null || alive=no
  fi
  echo '-- Swarm.log'
  cat "$log" 2>/dev/null || echo '(no log file)'
  echo '-- unified log (so.swarms.app)'
  log show --style compact --last 2m --predicate 'subsystem == "so.swarms.app"' 2>/dev/null | tail -n 20 || true
  echo '-- stdout/stderr (last 40 lines)'
  tail -n 40 "$out" || true
  stop_hidden_app "$app" "$pid"
  local reports
  reports="$(find "$HOME/Library/Logs/DiagnosticReports" /Library/Logs/DiagnosticReports -maxdepth 1 -name 'Swarm*' -newer "$stamp" 2>/dev/null || true)"
  if [[ -n "$reports" ]]; then
    while IFS= read -r report; do echo "== Crash report: $report"; head -n 120 "$report"; done <<<"$reports"
    fail 'Swarm crashed during the launch smoke.'
  fi
  [[ "$alive" == yes ]] || fail 'Swarm exited before 20 seconds.'
  grep -q "Connecting to $origin" "$log" 2>/dev/null || fail "No connection attempt to $origin in $log."
  echo "Launch smoke passed: alive after 20 s, log shows: $(grep -m1 "Connecting to" "$log")"
}

package() {
  local version="${1:?version}" build="${2:?build}" output="${3:?output dir}"
  local name="Swarm-$version-$build-macOS-universal-unsigned" staging
  mkdir -p "$output"
  output="$(cd "$output" && pwd)"
  staging="$(mktemp -d -t swarm-dmg)"
  ditto "$app" "$staging/Swarm.app"
  ln -s /Applications "$staging/Applications"
  cat > "$staging/How to open Swarm.txt" <<TEXT
Swarm for Mac $version ($build), unsigned test build

1. Drag Swarm into Applications.
2. In Applications, Control-click (or right-click) Swarm and choose Open, then Open again.
   On macOS 15 or later: if macOS says it cannot verify Swarm, open System Settings,
   go to Privacy & Security, scroll down and click Open Anyway next to Swarm.
3. Sign in with Google. Then open Settings, Computer, to connect this Mac.
TEXT
  hdiutil create -volname "Swarm $version" -srcfolder "$staging" -fs HFS+ -format UDZO -ov "$output/$name.dmg"
  ditto -c -k --sequesterRsrc --keepParent "$app" "$output/$name.zip"
  rm -rf "$staging"
  (cd "$output" && shasum -a 256 "$name.dmg" "$name.zip" > SHA256SUMS && cat SHA256SUMS)
  hdiutil verify "$output/$name.dmg" >/dev/null && echo "DMG verified: $output/$name.dmg"
  ls -l "$output"
}

parity_absent() {
  # The parity launch hook is Debug only (#if DEBUG && os(macOS)); none of its strings may ship, nor
  # the Debug-only probes the connect and notify cases read (ConnectPromptView, NotificationsDebug).
  if strings -a "$app/Contents/MacOS/Swarm" | grep -E 'MacParityLaunch|parity-server|parity-scenario|parity-result|SwarmParity|NeedsYouMacSmoke|Native connect prompt|Notification posted and cleared'; then
    fail 'The Debug-only parity launch hook is in the Release binary.'
  fi
  echo 'Release binary has no parity launch hook.'
}

parity_smoke() {
  local debug_app="${SWARM_PARITY_APP:-}" out="${SWARM_PARITY_OUT:-$repo/.context/mac-parity}" port="${SWARM_PARITY_PORT:-8797}"
  local names name dir info base server pid code waited required partial= failed=()
  local appearance="${SWARM_PARITY_APPEARANCE:-Light}"
  [[ "$appearance" == Light || "$appearance" == Dark ]] || fail "Appearance must be Light or Dark"
  [[ -f "$repo/web/dist/index.html" ]] || fail 'Build the web app first: npm run build -w web'
  if (( $# )); then names="$*"; partial=--partial; else names="$(cd "$repo" && node --import tsx tests/fixtures/parity-scenarios/seed.mts --list mac)"; fi
  [[ -n "$names" ]] || fail 'No parity scenarios for mac.'
  if [[ -z "$partial" ]]; then
    # Every capability case needs its scenarios on mac; say so before spending a Debug build.
    for required in $(node "$repo/scripts/mac-release/parity-summary.mjs" cases); do
      [[ " $(echo $names) " == *" $required "* ]] || fail "Mac case scenario $required does not run on mac: add 'mac' to platforms in tests/fixtures/parity-scenarios/$required.mts."
    done
  fi
  if [[ -z "$debug_app" ]]; then
    echo '== Debug build (Swarm-macOS, with the parity hook)'
    (cd "$repo/apple" && xcodebuild build -project Swarm.xcodeproj -scheme Swarm-macOS -configuration Debug -destination 'platform=macOS' \
      -derivedDataPath build-parity CODE_SIGNING_ALLOWED=NO > "${TMPDIR:-/tmp}/swarm-parity-build.log" 2>&1) \
      || { grep -E 'error:' "${TMPDIR:-/tmp}/swarm-parity-build.log" | head -n 40; fail 'Debug build failed.'; }
    debug_app="$repo/apple/build-parity/Build/Products/Debug/Swarm.app"
  fi
  [[ -f "$debug_app/Contents/MacOS/Swarm" ]] || fail "No Debug app at $debug_app."
  for name in $names; do
    [[ "$name" =~ ^[a-z0-9][a-z0-9-]*$ ]] || fail "Bad scenario name: $name"
    dir="$out/$name"; info="$dir/info.json"
    rm -rf "$dir"; mkdir -p "$dir"
    echo "== Parity smoke: $name"
    (cd "$repo" && exec node scripts/apple-screenshot-server.mjs --port "$port" --info "$info" --scenario "$name") > "$dir/server.log" 2>&1 &
    server=$!
    waited=0
    while [[ ! -f "$info" ]] && kill -0 "$server" 2>/dev/null && (( waited < 240 )); do sleep 0.5; waited=$((waited + 1)); done
    if [[ ! -f "$info" ]]; then
      tail -n 60 "$dir/server.log"; kill "$server" 2>/dev/null || true
      failed+=("$name (demo server did not start)"); continue
    fi
    base="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).base)' "$info")"
    # -serverAddress is read through the argument domain (not saved), so the first load is local too.
    launch_hidden "$debug_app" "$dir/app.log" -AppleInterfaceStyle "$appearance" -serverAddress "$base" --parity-server "$base" --parity-scenario "$name" \
      --parity-info "$info" --parity-out "$dir" --parity-timeout 120 &
    pid=$!
    waited=0
    while kill -0 "$pid" 2>/dev/null && (( waited < 180 )); do sleep 1; waited=$((waited + 1)); done
    code=0
    if kill -0 "$pid" 2>/dev/null; then
      stop_hidden_app "$debug_app" "$pid"
      code=124; echo "The app did not finish within 180 s."
    else
      wait "$pid" 2>/dev/null || code=$?
    fi
    kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true
    # open reports launch/wait errors, not the app's exit status; the result file decides success.
    echo "-- parity-result.json (launcher status $code)"
    cat "$dir/parity-result.json" 2>/dev/null || { echo '(none)'; tail -n 40 "$dir/app.log"; }
    if [[ "$code" == 0 ]] && node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).ok === true ? 0 : 1)' "$dir/parity-result.json" 2>/dev/null; then
      if [[ -s "$dir/parity-$name.png" ]]; then echo "Parity smoke $name passed."; else failed+=("$name (no screenshot)"); fi
    else
      failed+=("$name (exit $code)")
    fi
  done
  echo '== Mac parity cases'
  node "$repo/scripts/mac-release/parity-summary.mjs" summarize "$out" --sha "${SWARM_PARITY_SHA:-$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)}" \
    $partial ${GITHUB_STEP_SUMMARY:+--markdown "$GITHUB_STEP_SUMMARY"} || failed+=('Mac parity cases (see parity-summary.json)')
  (( ${#failed[@]} == 0 )) || fail "Parity smoke failed: ${failed[*]}. Results: $out"
  echo "Parity smoke passed: $names"
}

case "${1:-}" in
  sign) sign ;;
  verify) shift; verify "$@" ;;
  smoke) smoke ;;
  package) shift; package "$@" ;;
  parity-absent) parity_absent ;;
  parity-smoke) shift; parity_smoke "$@" ;;
  *) echo 'Usage: unsigned-build.sh sign | verify <version> <build> | smoke | package <version> <build> <dir> | parity-absent | parity-smoke [scenario ...]' >&2; exit 2 ;;
esac
