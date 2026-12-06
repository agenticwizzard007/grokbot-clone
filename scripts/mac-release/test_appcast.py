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
        for invalid in (None, "key", "receipt", "verify"):
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory() as folder:
                folder = Path(folder)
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
                    private = folder / "sparkle-private-key.txt"
                    self.assertEqual(private.stat().st_mode & 0o777, 0o600)
                    if args[0] == "swift":
                        return b"wrong-key" if invalid == "key" else b"public-key"
                    if "--verify" in args:
                        if invalid == "verify":
                            raise ValueError("synthetic verification failure")
                        return b""
                    return b"bad receipt" if invalid == "receipt" else b'sparkle:edSignature="' + base64.b64encode(b"s" * 64) + b'" length="3"\n'

                env = {"RUNNER_TEMP": str(folder), "SPARKLE_ED_PRIVATE_KEY": base64.b64encode(b"k" * 32).decode()}
                with patch.dict(os.environ, env), patch.object(appcast, "ROOT", folder), patch.object(appcast, "OUTPUT", output), patch.object(appcast, "run", side_effect=run), patch.object(appcast, "write_manifest"), patch.object(appcast.sys, "argv", ["appcast.py", str(folder)]):
                    if invalid:
                        with self.assertRaises(ValueError):
                            appcast.main()
                        self.assertFalse((output / "appcast.xml").exists())
                    else:
                        appcast.main()
                        self.assertTrue((output / "appcast.xml").exists())
                        self.assertTrue(any("--verify" in args for args in calls))
                self.assertFalse((folder / "sparkle-private-key.txt").exists())


if __name__ == "__main__":
    unittest.main()
