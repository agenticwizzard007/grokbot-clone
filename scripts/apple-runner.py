#!/usr/bin/env python3
"""Job-owned build files and signing cleanup for persistent Apple runners."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import sys
import tempfile

import apple_signing

ROOT = Path(__file__).resolve().parents[1]
PROFILE_DIRS = ("Library/MobileDevice/Provisioning Profiles",
                "Library/Developer/Xcode/UserData/Provisioning Profiles")


def export_env(values):
    with open(os.environ["GITHUB_ENV"], "a") as output:
        for key, value in values.items():
            if "\n" in str(value) or "\r" in str(value):
                raise RuntimeError("Invalid Apple build directory")
            output.write(f"{key}={value}\n")


def prepare():
    directory = Path(tempfile.mkdtemp(prefix="swarm-apple-", dir=os.environ["RUNNER_TEMP"])).resolve()
    (directory / ".swarm-apple-job").touch(mode=0o600)
    for child in ("private_keys", "cache", "tmp"):
        (directory / child).mkdir(mode=0o700)
    export_env({"APPLE_RUN_TEMP": directory, "XDG_CACHE_HOME": directory / "cache",
                "API_PRIVATE_KEYS_DIR": directory / "private_keys", "TMPDIR": str(directory / "tmp") + "/",
                "PYTHONDONTWRITEBYTECODE": "1"})


def owned_directory():
    value = os.environ.get("APPLE_RUN_TEMP")
    if not value:
        return None  # Setup was skipped or failed before it exported state.
    directory = Path(value).resolve()
    if (directory.parent != Path(os.environ["RUNNER_TEMP"]).resolve()
            or not directory.name.startswith("swarm-apple-")
            or not (directory / ".swarm-apple-job").is_file()):
        raise RuntimeError("Refusing cleanup outside this Apple job's private directory")
    return directory


def snapshot_profiles(directory, bundle_id, team_id):
    # Xcode 16+ uses the second location. Record names only and keep all existing files.
    profiles = {}
    for relative in PROFILE_DIRS:
        parent = Path.home() / relative
        profiles[str(parent)] = [p.name for p in parent.iterdir()] if parent.exists() else []
    (directory / "profiles-before.json").write_text(json.dumps(
        {"directories": profiles, "bundle_id": bundle_id, "team_id": team_id}))


def restore_profiles(directory):
    installed = directory / "profiles-installed.json"
    if installed.exists():
        cleanup_installed_profiles(json.loads(installed.read_text()))
        installed.unlink()
    state = directory / "profiles-before.json"
    if not state.exists():
        return
    saved = json.loads(state.read_text())
    for folder, previous in saved["directories"].items():
        parent = Path(folder)
        if parent not in [Path.home() / p for p in PROFILE_DIRS]:
            raise RuntimeError("Unexpected provisioning profile directory")
        if parent.is_dir():
            for path in parent.iterdir():
                if (path.name not in previous and path.suffix in (".mobileprovision", ".provisionprofile")
                        and path.is_file() and not path.is_symlink()):
                    # Never delete another app/team's profile created during this job.
                    try:
                        profile = plistlib.loads(apple_signing.security("cms", "-D", "-i", path))
                    except (RuntimeError, plistlib.InvalidFileException):
                        continue
                    entitlements = profile.get("Entitlements", {})
                    app_id = entitlements.get("application-identifier") or entitlements.get("com.apple.application-identifier")
                    prefixes = profile.get("ApplicationIdentifierPrefix", [])
                    if (profile.get("TeamIdentifier") == [saved["team_id"]]
                            and app_id in [p + "." + saved["bundle_id"] for p in prefixes]):
                        path.unlink()
    state.unlink()


def cleanup_installed_profiles(entries):
    """Remove only CI-installed inodes, retaining pre-existing/replaced profiles."""
    parents = [Path.home() / p for p in PROFILE_DIRS]
    for entry in entries:
        for name in ("path", "staged"):
            path = Path(entry[name])
            if path.parent not in parents or (name == "staged" and not path.name.startswith(".swarm-ci-")):
                raise RuntimeError("Unexpected installed profile path")
            if not path.exists() or path.is_symlink():
                continue
            info = path.stat()
            if (info.st_dev == entry["device"] and info.st_ino == entry["inode"]
                    and hashlib.sha256(path.read_bytes()).hexdigest() == entry["sha256"]):
                path.unlink()


def restore(directory):
    try:
        apple_signing.restore(directory)
    finally:
        restore_profiles(directory)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("prepare", "keychain", "restore", "cleanup"))
    parser.add_argument("--bundle-id", choices=("so.swarms.app", "so.swarms.app.macos"))
    options = parser.parse_args()
    action = options.action
    if action == "prepare":
        prepare()
        return
    directory = owned_directory()
    if directory is None:
        return
    if action == "keychain":
        if not options.bundle_id or not os.environ.get("APPLE_TEAM_ID"):
            raise RuntimeError("Signing cleanup requires the intended app and team")
        snapshot_profiles(directory, options.bundle_id, os.environ["APPLE_TEAM_ID"])
        keychain, _ = apple_signing.create(directory)
        export_env({"APPLE_SIGNING_KEYCHAIN": keychain})
    elif action == "restore":
        restore(directory)
    else:
        try:
            restore(directory)
        finally:
            # These are checkout-owned products. Keep the public runtime cache for
            # actions/cache's post-job save; checkout clean:true clears it next run.
            for relative in ("apple/build-release", "apple/build-distribution"):
                path = ROOT / relative
                if path.is_symlink():
                    path.unlink()
                elif path.exists():
                    shutil.rmtree(path)
            shutil.rmtree(directory)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # No subprocess output, credentials, personal paths, or keychain contents.
        print("::error::Apple runner setup/cleanup failed. Check the temporary signing state.", file=sys.stderr)
        sys.exit(1)
