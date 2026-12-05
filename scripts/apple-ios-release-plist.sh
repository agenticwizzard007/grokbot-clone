#!/usr/bin/env bash
# Xcode build phase for Swarm-iOS (see apple/project.yml). Debug builds keep
# NSAllowsLocalNetworking so they can load a local server over http://localhost.
# Release builds (TestFlight and the App Store) only reach HTTPS servers, so the
# exception is removed from the built Info.plist before code signing.
set -euo pipefail
[[ "${CONFIGURATION:-}" == "Release" ]] || exit 0
plist="${TARGET_BUILD_DIR}/${INFOPLIST_PATH}"
buddy=/usr/libexec/PlistBuddy
"$buddy" -c "Delete :NSAppTransportSecurity:NSAllowsLocalNetworking" "$plist" 2>/dev/null || true
if [[ "$("$buddy" -c "Print :NSAppTransportSecurity" "$plist" 2>/dev/null | grep -c '=' || true)" == "0" ]]; then
  "$buddy" -c "Delete :NSAppTransportSecurity" "$plist" 2>/dev/null || true
fi
if "$buddy" -c "Print :NSAppTransportSecurity:NSAllowsLocalNetworking" "$plist" >/dev/null 2>&1; then
  echo "error: NSAllowsLocalNetworking is still in the Release Info.plist" >&2
  exit 1
fi
echo "Release Info.plist has no local networking ATS exception"
