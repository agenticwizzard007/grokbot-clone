import base64
import json
import os
from pathlib import Path
import plistlib
import tempfile
import unittest
from unittest.mock import patch

import appcast


class AppcastSigningTests(unittest.TestCase):
    def test_signature_receipt_key_match_and_cleanup(self):
        self.check_signature_receipt_key_match_and_cleanup(job_temp=False)

    def test_signature_receipt_key_match_and_cleanup_with_job_temp(self):
        self.check_signature_receipt_key_match_and_cleanup(job_temp=True)

    def check_signature_receipt_key_match_and_cleanup(self, job_temp):
        for invalid in (None, "key", "receipt", "verify"):
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory() as folder:
                folder = Path(folder)
                runner_temp, apple_temp = folder / "runner", folder / "job"
                runner_temp.mkdir()
                apple_temp.mkdir()
                private = (apple_temp if job_temp else runner_temp) / "sparkle-private-key.txt"
                untouched = (runner_temp if job_temp else apple_temp) / "sparkle-private-key.txt"
                untouched.write_text("unrelated fixture file")
                output = folder / "output"
                output.mkdir()
                config = {"mode": "developer-id", "notarization": {"status": "Accepted"},
                          "dmg_notarization": {"status": "Accepted"}, "version": "1.2.3", "build": "42",
                          "tag": "mac-v1.2.3-42", "archive": "Swarm-macOS.zip"}
                (output / "release-manifest.json").write_text(json.dumps(config))
                (output / "Swarm-macOS.zip").write_bytes(b"zip")
                info = folder / "apple/Configuration/macOS-Info.plist"
                info.parent.mkdir(parents=True)
                info.write_bytes(plistlib.dumps({"SUPublicEDKey": "public-key"}))
                calls = []

                def run(*args):
                    calls.append(args)
                    passed_key = args[-1] if args[0] == "swift" else args[args.index("--ed-key-file") + 1]
                    self.assertEqual(passed_key, private)
                    self.assertEqual(private.stat().st_mode & 0o777, 0o600)
                    if args[0] == "swift":
                        return b"wrong-key" if invalid == "key" else b"public-key"
                    if "--verify" in args:
                        if invalid == "verify":
                            raise ValueError("synthetic verification failure")
                        return b""
                    return b"bad receipt" if invalid == "receipt" else b'sparkle:edSignature="' + base64.b64encode(b"s" * 64) + b'" length="3"\n'

                env = {"RUNNER_TEMP": str(runner_temp), "SPARKLE_ED_PRIVATE_KEY": base64.b64encode(b"k" * 32).decode()}
                if job_temp:
                    env["APPLE_RUN_TEMP"] = str(apple_temp)
                # A self-hosted job exports APPLE_RUN_TEMP. Do not inherit its path
                # (or any real release credentials) into this synthetic fixture.
                with patch.dict(os.environ, env, clear=True), patch.object(appcast, "ROOT", folder), patch.object(appcast, "OUTPUT", output), patch.object(appcast, "run", side_effect=run), patch.object(appcast, "write_manifest"), patch.object(appcast.sys, "argv", ["appcast.py", str(folder)]):
                    if invalid:
                        with self.assertRaises(ValueError):
                            appcast.main()
                        self.assertFalse((output / "appcast.xml").exists())
                    else:
                        appcast.main()
                        self.assertTrue((output / "appcast.xml").exists())
                        self.assertTrue(any("--verify" in args for args in calls))
                self.assertFalse(private.exists())
                self.assertEqual(untouched.read_text(), "unrelated fixture file")


if __name__ == "__main__":
    unittest.main()
