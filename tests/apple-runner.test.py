#!/usr/bin/env python3
"""Exercise persistent-runner cleanup with synthetic signing state only."""
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import apple_signing

spec = importlib.util.spec_from_file_location("apple_runner", ROOT / "scripts/apple-runner.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class KeychainTests(unittest.TestCase):
    def test_random_temporary_keychain_and_search_list_restore_at_every_failure_point(self):
        seen = set()
        # Includes a failure immediately after creation changes the search list.
        for failure in (None, "create-keychain", "set-keychain-settings", "unlock-keychain", "list-keychains"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                previous = ["/synthetic/Owner Login.keychain-db", "/synthetic/other.keychain-db"]
                calls = []

                def command(*args):
                    calls.append(args)
                    if args == ("list-keychains", "-d", "user"):
                        return ('\n'.join('"' + p + '"' for p in previous)).encode()
                    if args[0] == "create-keychain":
                        Path(args[-1]).touch()
                    if args[0] == failure:
                        raise RuntimeError("synthetic failure")
                    return b""

                try:
                    keychain, password = apple_signing.create(directory, run=command)
                    self.assertTrue(password)
                    self.assertEqual(keychain.parent, directory)
                    self.assertNotIn(keychain.name, seen)
                    seen.add(keychain.name)
                except RuntimeError:
                    self.assertIsNotNone(failure)
                state = json.loads((directory / "keychain-state.json").read_text())
                # Rollback never needs a password, login-keychain access, or a default change.
                rollback = []
                apple_signing.restore(directory, run=lambda *args: rollback.append(args))
                self.assertEqual(rollback, [("lock-keychain", Path(state["keychain"])), ("delete-keychain", Path(state["keychain"])),
                                           ("list-keychains", "-d", "user", "-s", *previous)])
                self.assertFalse((directory / "keychain-state.json").exists())
                self.assertFalse(any(c[0] == "default-keychain" for c in calls + rollback))
                apple_signing.restore(directory, run=lambda *args: self.fail("cleanup must be idempotent"))

    def test_delete_failure_still_restores_original_search_list(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            keychain = directory / "signing-synthetic.keychain-db"
            keychain.touch()
            (directory / "keychain-state.json").write_text(json.dumps(
                {"keychain": str(keychain), "search_list": ["/synthetic/original"]}))
            calls = []

            def command(*args):
                calls.append(args)
                if args[0] == "delete-keychain":
                    raise RuntimeError("synthetic deletion failure")

            with self.assertRaises(RuntimeError):
                apple_signing.restore(directory, run=command)
            self.assertEqual(calls[-1], ("list-keychains", "-d", "user", "-s", "/synthetic/original"))

    def test_refuses_keychain_outside_owned_directory(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            (directory / "keychain-state.json").write_text(json.dumps(
                {"keychain": "/synthetic/login.keychain-db", "search_list": []}))
            with self.assertRaises(RuntimeError):
                apple_signing.restore(directory, run=lambda *args: self.fail("must not access owner keychain"))


class RunnerTests(unittest.TestCase):
    def test_private_directories_are_unique_and_cleanup_preserves_owner_files_and_public_cache(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            workspace = root / "workspace"
            workspace.mkdir()
            owner_file = root / "owner-file"
            owner_file.write_text("keep")
            cache = workspace / "apple/build/runtime-cache"
            cache.mkdir(parents=True)
            (cache / "public-runtime").touch()
            (workspace / "apple/build-distribution").mkdir()
            (workspace / "apple/build-distribution/embedded.provisionprofile").touch()
            env_file = root / "env"
            with patch.dict(os.environ, {"RUNNER_TEMP": str(root), "GITHUB_ENV": str(env_file)}, clear=True):
                runner.prepare()
                values = dict(line.split("=", 1) for line in env_file.read_text().splitlines())
                directory = Path(values["APPLE_RUN_TEMP"])
                self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
                self.assertNotIn("HOME", values)
                self.assertTrue(Path(values["API_PRIVATE_KEYS_DIR"]).is_dir())
                runner.prepare()
                next_values = dict(line.split("=", 1) for line in env_file.read_text().splitlines())
                self.assertNotEqual(values["APPLE_RUN_TEMP"], next_values["APPLE_RUN_TEMP"])
                (directory / "private_keys/AuthKey.p8").write_text("synthetic secret")
                with patch.dict(os.environ, values), patch.object(runner, "ROOT", workspace), patch.object(sys, "argv", ["apple-runner.py", "cleanup"]):
                    runner.main()
                self.assertFalse(directory.exists())
                self.assertTrue(cache.exists())
                self.assertFalse((workspace / "apple/build-distribution").exists())
                self.assertEqual(owner_file.read_text(), "keep")

    def test_only_new_profiles_for_the_intended_app_and_team_are_removed(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            private = root / "private"
            private.mkdir()
            owner_dir = root / "owner"
            folders = [owner_dir / p for p in runner.PROFILE_DIRS]
            for folder in folders:
                folder.mkdir(parents=True)
                (folder / "existing.mobileprovision").write_bytes(b"existing")
            with patch.object(Path, "home", return_value=owner_dir):
                runner.snapshot_profiles(private, "so.swarms.app", "SYNTHETIC1")
                for folder in folders:
                    for name in ("job.mobileprovision", "unrelated.mobileprovision", "invalid.mobileprovision", "other-team.provisionprofile"):
                        (folder / name).touch()
                    (folder / "symlink.mobileprovision").symlink_to(folder / "existing.mobileprovision")

                def decode(*args):
                    path = args[-1]
                    if path.name == "invalid.mobileprovision":
                        raise RuntimeError("invalid profile")
                    bundle = "so.swarms.app" if path.name != "unrelated.mobileprovision" else "owner.other.app"
                    team = "OTHERTEAM1" if path.name == "other-team.provisionprofile" else "SYNTHETIC1"
                    return plistlib.dumps({"TeamIdentifier": [team], "ApplicationIdentifierPrefix": [team],
                                          "Entitlements": {"application-identifier": team + "." + bundle}})

                with patch.object(apple_signing, "security", side_effect=decode):
                    runner.restore_profiles(private)
                for folder in folders:
                    self.assertFalse((folder / "job.mobileprovision").exists())
                    self.assertEqual((folder / "existing.mobileprovision").read_bytes(), b"existing")
                    for name in ("unrelated.mobileprovision", "invalid.mobileprovision", "other-team.provisionprofile", "symlink.mobileprovision"):
                        self.assertTrue((folder / name).exists(), name)

    def test_no_setup_is_a_noop_and_unowned_paths_are_rejected(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(runner.owned_directory())
        with patch.dict(os.environ, {"RUNNER_TEMP": "/tmp", "APPLE_RUN_TEMP": "/synthetic/owner"}):
            with self.assertRaises(RuntimeError):
                runner.owned_directory()


if __name__ == "__main__":
    unittest.main()
