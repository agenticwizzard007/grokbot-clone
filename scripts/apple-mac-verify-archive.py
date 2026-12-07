#!/usr/bin/env python3
"""Verify App Store identity, sandbox scope and absence of direct-download components."""
import datetime as dt
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
BUNDLE = "so.swarms.app.macos"
ENTITLEMENTS = ROOT / "apple/Configuration/Swarm-AppStore.entitlements"
REQUIRED = {
    "com.apple.security.app-sandbox": True,
    "com.apple.security.network.client": True,
    "com.apple.security.files.user-selected.read-write": True,
    "com.apple.security.device.audio-input": True,
    "com.apple.developer.applesignin": ["Default"],
}


class VerificationError(ValueError):
    """A controlled diagnostic containing no secret values or tool output."""


def require(condition, message):
    if not condition:
        raise VerificationError(message)


def command(*args, stderr=False):
    result = subprocess.run([str(a) for a in args], capture_output=True)
    # Do not forward tool output: identities and profile data are not release logs.
    require(result.returncode == 0, f"{args[0]} failed during archive verification")
    return result.stderr if stderr else result.stdout


def verify(archive, build, dry_run, team):
    app = archive / "Products/Applications/Swarm.app"
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    binary = app / "Contents/MacOS/Swarm"
    require(binary.is_file(), "Swarm executable missing")
    marketing = re.search(r"MARKETING_VERSION: '([^']+)'", (ROOT / "apple/project.yml").read_text())[1]
    for key, expected in {
        "CFBundleIdentifier": BUNDLE, "CFBundleShortVersionString": marketing,
        "CFBundleVersion": build, "CFBundlePackageType": "APPL", "CFBundleExecutable": "Swarm",
        "LSMinimumSystemVersion": "14.0", "LSApplicationCategoryType": "public.app-category.productivity",
        "ITSAppUsesNonExemptEncryption": False,
    }.items():
        require(info.get(key) == expected, f"Invalid {key}")
    require(info.get("NSMicrophoneUsageDescription"), "Microphone usage description missing")
    require(info.get("CFBundleURLTypes", [{}])[0].get("CFBundleURLSchemes") == ["so.swarms.app"], "Callback URL scheme missing")
    require("NSAppTransportSecurity" not in info, "App Store Release must use default ATS policy")
    require(not any(key.startswith("SU") for key in info), "Sparkle settings must not ship in the App Store variant")
    resources = app / "Contents/Resources"
    require((resources / "Assets.car").is_file(), "Compiled assets missing")
    icon = info.get("CFBundleIconFile", "")
    require(icon and (resources / (icon if icon.endswith(".icns") else icon + ".icns")).is_file(), "Mac app icon missing")
    privacy = plistlib.loads((resources / "PrivacyInfo.xcprivacy").read_bytes())
    require(privacy.get("NSPrivacyTracking") is False, "Privacy manifest missing or invalid")
    require(not (resources / "MacControl").exists(), "Unsandboxed MacControl runtime must not be packaged")
    require(not any("sparkle" in p.name.lower() for p in app.rglob("*")), "Sparkle must not be embedded")
    for architecture in ("arm64", "x86_64"):
        require(architecture in command("lipo", "-archs", binary).decode().split(), "App must be universal")
        require("Sparkle" not in command("otool", "-L", "-arch", architecture, binary).decode(), "Sparkle must not be linked")
    strings = command("strings", "-a", binary)
    for marker in (b"SwarmUITest", b"MacParityLaunch", b"NeedsYouMacSmoke"):
        require(marker not in strings, "Debug-only hooks found in archive")
    template = plistlib.loads(ENTITLEMENTS.read_bytes())
    require(template == REQUIRED, "App Store sandbox entitlements need review")
    if dry_run:
        require(not (app / "Contents/embedded.provisionprofile").exists(), "Unsigned archive contains a provisioning profile")
        # An unsigned archive has no effective signing entitlements. Check the template
        # here; the signed lane below checks what codesign actually embedded.
        return
    require(re.fullmatch(r"[A-Z0-9]{10}", team or ""), "Missing valid signing team")
    command("codesign", "--verify", "--deep", "--strict", app)
    for architecture in ("arm64", "x86_64"):
        details = command("codesign", "--display", "--verbose=4", "--arch", architecture, app, stderr=True).decode()
        require("Authority=Apple Distribution:" in details and f"TeamIdentifier={team}" in details, "Archive requires Apple Distribution identity for the configured team")
        entitlements = plistlib.loads(command("codesign", "--display", "--arch", architecture, "--entitlements", ":-", app))
        for key, expected in REQUIRED.items():
            require(entitlements.get(key) == expected, f"Missing signed entitlement: {key}")
        identity_keys = {"com.apple.application-identifier", "com.apple.developer.team-identifier", "keychain-access-groups", "com.apple.security.get-task-allow"}
        require(set(entitlements) <= set(REQUIRED) | identity_keys, "Unexpected sandbox entitlement")
        require(not entitlements.get("com.apple.security.get-task-allow"), "Distribution build allows debugging")
        require(entitlements.get("com.apple.application-identifier") == f"{team}.{BUNDLE}", "Signed application identifier mismatch")
        require(entitlements.get("com.apple.developer.team-identifier") == team, "Signed team mismatch")
        require(all(group == f"{team}.{BUNDLE}" for group in entitlements.get("keychain-access-groups", [])), "Unexpected shared keychain access")
    profile = plistlib.loads(command("security", "cms", "-D", "-i", app / "Contents/embedded.provisionprofile"))
    require(profile.get("TeamIdentifier") == [team], "Provisioning profile team mismatch")
    require(profile.get("ExpirationDate", dt.datetime.min) > dt.datetime.now(dt.timezone.utc).replace(tzinfo=None), "Expired provisioning profile")
    require(not profile.get("ProvisionsAllDevices") and not profile.get("ProvisionedDevices"), "App Store distribution profile required")
    grants = profile.get("Entitlements", {})
    require(grants.get("com.apple.application-identifier") == f"{team}.{BUNDLE}", "Provisioning profile app mismatch")
    require(not grants.get("com.apple.security.get-task-allow"), "Development provisioning profile is not allowed")
    require(grants.get("com.apple.developer.applesignin") == ["Default"], "Profile must authorize Sign in with Apple")


if __name__ == "__main__":
    try:
        mode = os.environ.get("DRY_RUN")
        require(mode in ("true", "false"), "DRY_RUN must be true or false")
        verify(Path(sys.argv[1]), sys.argv[2], mode == "true", os.environ.get("APPLE_TEAM_ID"))
        print("Mac App Store archive verified (" + ("unsigned; entitlement template checked" if mode == "true" else "Apple Distribution; signed sandbox checked") + ")")
    except VerificationError as error:
        print(f"::error::Mac App Store archive: {error}", file=sys.stderr)
        sys.exit(1)
    except Exception:
        # Paths, malformed plist values and tool output may contain signing metadata.
        print("::error::Mac App Store archive verification failed. Check bundle identity, version, sandbox, icon, privacy manifest and Apple Distribution profile.", file=sys.stderr)
        sys.exit(1)
