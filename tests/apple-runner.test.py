#!/usr/bin/env python3
"""Exercise persistent-runner cleanup with synthetic signing state only."""
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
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
        for failure in (None, "create-keychain", "set-keychain-settings", "unlock-keychain", "default-keychain", "list-keychains", "set-key-partition-list"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as temp:
                directory = Path(temp)
                previous = ["/synthetic/Owner Login.keychain-db", "/synthetic/other.keychain-db"]
                calls = []

                def command(*args):
                    calls.append(args)
                    if args == ("default-keychain", "-d", "user"):
                        return ('"' + previous[0] + '"').encode()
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
                self.assertEqual((directory / apple_signing.STATE).stat().st_mode & 0o777, 0o600)
                self.assertEqual((directory / apple_signing.PASSWORD).stat().st_mode & 0o777, 0o600)
                # Rollback changes account preferences, never login keychain items.
                rollback = []
                apple_signing.restore(directory, run=lambda *args: rollback.append(args))
                self.assertEqual(rollback, [("default-keychain", "-d", "user", "-s", previous[0]),
                                           ("list-keychains", "-d", "user", "-s", *previous),
                                           ("delete-keychain", Path(state["keychain"]))])
                self.assertFalse((directory / "keychain-state.json").exists())
                if failure is None:
                    self.assertIn(("default-keychain", "-d", "user", "-s", keychain), calls)
                    self.assertIn(("list-keychains", "-d", "user", "-s", keychain, *previous), calls)
                    self.assertIn(("set-keychain-settings", keychain), calls)
                    self.assertIn(("set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain), calls)
                    self.assertEqual((directory / "keychain-state.json").exists(), False)
                    self.assertFalse((directory / apple_signing.PASSWORD).exists())
                apple_signing.restore(directory, run=lambda *args: self.fail("cleanup must be idempotent"))

    def test_delete_failure_still_restores_original_search_list(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            keychain = directory / "signing-synthetic.keychain-db"
            keychain.touch()
            apple_signing.private_write(directory / "keychain-state.json", json.dumps(
                {"keychain": str(keychain), "search_list": ["/synthetic/original"]}))
            calls = []

            def command(*args):
                calls.append(args)
                if args[0] == "delete-keychain":
                    raise RuntimeError("synthetic deletion failure")

            with self.assertRaises(RuntimeError):
                apple_signing.restore(directory, run=command)
            self.assertEqual(calls[0], ("list-keychains", "-d", "user", "-s", "/synthetic/original"))
            self.assertTrue((directory / apple_signing.STATE).exists())

    def test_refuses_keychain_outside_owned_directory(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            apple_signing.private_write(directory / "keychain-state.json", json.dumps(
                {"keychain": "/synthetic/login.keychain-db", "search_list": []}))
            with self.assertRaises(RuntimeError):
                apple_signing.restore(directory, run=lambda *args: self.fail("must not access owner keychain"))

    def test_partition_allows_only_the_empty_keychain_error_without_logging_output(self):
        missing = subprocess.CompletedProcess([], 44, b"", b"SecItemCopyMatching: The specified item could not be found in the keychain.")
        with patch.object(apple_signing.subprocess, "run", return_value=missing):
            apple_signing.security("set-key-partition-list", "-k", "synthetic-password", "/synthetic/temp")
            with self.assertRaises(RuntimeError):
                apple_signing.security("unlock-keychain", "-k", "synthetic-password", "/synthetic/temp")
        denied = subprocess.CompletedProcess([], 1, b"synthetic-password", b"synthetic-password denied")
        with patch.object(apple_signing.subprocess, "run", return_value=denied), self.assertRaises(RuntimeError) as caught:
            apple_signing.security("set-key-partition-list", "-k", "synthetic-password", "/synthetic/temp")
        self.assertNotIn("synthetic-password", str(caught.exception))

    def test_crash_recovery_survives_runner_temp_reset_and_is_idempotent(self):
        for reset_temp in (False, True):
            with self.subTest(reset_temp=reset_temp), tempfile.TemporaryDirectory() as temp:
                runner_temp = Path(temp) / "_temp"
                directory = runner_temp / "swarm-apple-synthetic"
                directory.mkdir(parents=True, mode=0o700)
                recovery = apple_signing.recovery_root({"RUNNER_TEMP": str(runner_temp)})
                default = "/synthetic/Owner Login.keychain-db"

                def command(*args):
                    if args in (("default-keychain", "-d", "user"), ("list-keychains", "-d", "user")):
                        return ('"' + default + '"').encode()
                    if args[0] == "create-keychain":
                        Path(args[-1]).touch()
                    return b""

                keychain, password = apple_signing.create(directory, run=command, recovery=recovery)
                journal = next(recovery.glob("*.json"))
                self.assertEqual(journal.stat().st_mode & 0o777, 0o600)
                self.assertEqual(recovery.stat().st_mode & 0o777, 0o700)
                self.assertNotIn(password, journal.read_text())
                partition_calls = []
                apple_signing.partition(directory, run=lambda *args: partition_calls.append(args))
                self.assertEqual(partition_calls, [("set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain)])
                if reset_temp:
                    shutil.rmtree(runner_temp)
                    runner_temp.mkdir()
                calls = []
                apple_signing.restore_stale(runner_temp, run=lambda *args: calls.append(args))
                self.assertEqual(calls[:2], [("default-keychain", "-d", "user", "-s", default),
                                            ("list-keychains", "-d", "user", "-s", default)])
                self.assertEqual(len(calls), 2 if reset_temp else 3)
                self.assertFalse(keychain.exists())
                self.assertFalse(journal.exists())
                apple_signing.restore_stale(runner_temp, run=lambda *args: self.fail("must be idempotent"))

    def test_failed_default_restore_retains_retry_state_and_never_deletes_the_default(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            keychain = directory / "signing-synthetic.keychain-db"
            keychain.touch()
            apple_signing.private_write(directory / apple_signing.STATE, json.dumps({
                "keychain": str(keychain), "default_keychain": "/synthetic/original", "search_list": ["/synthetic/original"]}))
            (directory / "AuthKey.p8").write_text("synthetic-secret")
            calls = []

            def command(*args):
                calls.append(args)
                if args[0] == "default-keychain":
                    raise RuntimeError("synthetic failure")

            with self.assertRaises(RuntimeError):
                apple_signing.restore(directory, run=command)
            self.assertEqual([c[0] for c in calls], ["default-keychain", "list-keychains"])
            apple_signing.remove_private_files(directory)
            self.assertTrue(keychain.exists())
            self.assertTrue((directory / apple_signing.STATE).exists())
            self.assertFalse((directory / "AuthKey.p8").exists())
            apple_signing.restore(directory, run=lambda *args: b"")
            self.assertFalse(keychain.exists())

    def test_multiple_missing_temporary_defaults_recover_to_the_original_account_settings(self):
        with tempfile.TemporaryDirectory() as temp:
            runner_temp = Path(temp) / "_temp"
            runner_temp.mkdir()
            recovery = apple_signing.recovery_root({"RUNNER_TEMP": str(runner_temp)})
            recovery.mkdir(mode=0o700)
            original = "/synthetic/Owner Login.keychain-db"
            previous = original
            for index in (1, 2):
                keychain = runner_temp / f"swarm-apple-{index}/signing-{index}.keychain-db"
                saved = {"keychain": str(keychain), "default_keychain": previous,
                         "search_list": [previous], "recovery_root": str(recovery), "created_ns": index}
                apple_signing.private_write(apple_signing.journal_path(saved), json.dumps(saved))
                previous = str(keychain)
            calls = []
            apple_signing.restore_stale(runner_temp, run=lambda *args: calls.append(args))
            self.assertEqual(calls, [("default-keychain", "-d", "user", "-s", original),
                                     ("list-keychains", "-d", "user", "-s", original)] * 2)
            self.assertEqual(list(recovery.iterdir()), [])

    def test_stale_recovery_rejects_journal_pointing_outside_runner_temp(self):
        with tempfile.TemporaryDirectory() as temp:
            runner_temp = Path(temp) / "_temp"
            runner_temp.mkdir()
            recovery = apple_signing.recovery_root({"RUNNER_TEMP": str(runner_temp)})
            recovery.mkdir(mode=0o700)
            apple_signing.private_write(recovery / "signing-fake.keychain-db.json", json.dumps({
                "keychain": "/synthetic/owner.keychain-db", "search_list": [], "default_keychain": "/synthetic/original"}))
            with self.assertRaises(ValueError):
                apple_signing.restore_stale(runner_temp, run=lambda *args: self.fail("must not touch owner keychain"))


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
