#!/usr/bin/env bash
# Checks an iOS xcarchive (signed or unsigned) before it is uploaded to TestFlight.
#   scripts/apple-ios-verify-archive.sh build/Swarm.xcarchive <expected build number>
# Fails on: missing app, wrong bundle id or version, missing icon, launch screen or privacy
# manifest, any ATS exception in Release, missing usage strings, or Debug-only test hooks.
set -euo pipefail
archive="${1:?path to .xcarchive}"
build="${2:?expected CFBundleVersion}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
app="$archive/Products/Applications/Swarm.app"
plist="$app/Info.plist"
buddy=/usr/libexec/PlistBuddy
fail() { echo "::error title=Archive check failed::$1"; exit 1; }
value() { "$buddy" -c "Print :$1" "$plist" 2>/dev/null || true; }

[[ -d "$app" ]] || fail "Swarm.app is missing from $archive"
[[ -f "$app/Swarm" ]] || fail "The Swarm executable is missing"
marketing="$(sed -n "s/^ *MARKETING_VERSION: *'\{0,1\}\([0-9.]*\)'\{0,1\}.*/\1/p" "$repo/apple/project.yml" | head -1)"
[[ "$(value CFBundleIdentifier)" == so.swarms.app ]] || fail "Bundle id is $(value CFBundleIdentifier), expected so.swarms.app"
[[ "$(value CFBundleDisplayName)" == Swarm ]] || fail "Display name is not Swarm"
[[ "$(value CFBundleShortVersionString)" == "$marketing" ]] || fail "Version is $(value CFBundleShortVersionString), project.yml says $marketing"
[[ "$(value CFBundleVersion)" == "$build" ]] || fail "Build is $(value CFBundleVersion), expected $build"
[[ "$(value MinimumOSVersion)" == 17.0 ]] || fail "Minimum iOS is $(value MinimumOSVersion), expected 17.0"
[[ "$(value ITSAppUsesNonExemptEncryption)" == false ]] || fail "ITSAppUsesNonExemptEncryption must be false"
[[ "$(value CFBundleIcons:CFBundlePrimaryIcon:CFBundleIconName)" == AppIcon ]] || fail "The app icon is not set (CFBundleIconName)"
[[ -f "$app/Assets.car" ]] || fail "Assets.car is missing"
ls "$app"/AppIcon*.png >/dev/null 2>&1 || fail "No compiled AppIcon images in the app"
[[ "$(value UILaunchScreen:UIImageName)" == LaunchLogo ]] || fail "Launch screen image is not set"
[[ -f "$app/PrivacyInfo.xcprivacy" ]] || fail "PrivacyInfo.xcprivacy is not in the app bundle"
plutil -lint "$app/PrivacyInfo.xcprivacy" >/dev/null || fail "PrivacyInfo.xcprivacy is not a valid plist"
"$buddy" -c "Print :NSAppTransportSecurity" "$plist" >/dev/null 2>&1 && fail "Release Info.plist still has NSAppTransportSecurity exceptions: $(value NSAppTransportSecurity)"
for key in NSCameraUsageDescription NSPhotoLibraryUsageDescription NSPhotoLibraryAddUsageDescription NSMicrophoneUsageDescription; do
  [[ -n "$(value "$key")" ]] || fail "$key is missing"
done
[[ "$(value CFBundleURLTypes:0:CFBundleURLSchemes:0)" == so.swarms.app ]] || fail "The so.swarms.app URL scheme is missing"
if strings "$app/Swarm" | grep -q 'SwarmUITest'; then fail "Debug-only UI test hooks are compiled into the Release binary"; fi
echo "Swarm.app $(value CFBundleShortVersionString) ($(value CFBundleVersion)), bundle so.swarms.app, iOS $(value MinimumOSVersion)+"
echo "Icon, launch screen, privacy manifest, usage strings and URL scheme present; no ATS exceptions; no test hooks."
