import contextlib
import io
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import release


class IdentityTests(unittest.TestCase):
    def test_import_reports_counts_and_exit_status_without_output_or_passwords(self):
        calls = []
        def command(args, **kwargs):
            calls.append((args, kwargs))
            if args[0] == 'openssl':
                return subprocess.CompletedProcess(args, 0, b'-----BEGIN CERTIFICATE-----\npublic\n-----BEGIN CERTIFICATE-----', b'')
            return subprocess.CompletedProcess(args, 1, b'synthetic-secret', b'synthetic-password')
        output = io.StringIO()
        with patch.object(release.subprocess, 'run', side_effect=command), contextlib.redirect_stdout(output), self.assertRaises(ValueError):
            release.import_p12(Path('/synthetic/identity.p12'), Path('/synthetic/temp.keychain-db'), 'synthetic-password')
        self.assertIn('exit=1; public certificates=2; certificate probe exit=0', output.getvalue())
        self.assertNotIn('synthetic', output.getvalue())
        self.assertEqual(calls[1][0][calls[1][0].index('-k') + 1], '/synthetic/temp.keychain-db')
        self.assertEqual(calls[0][1]['env']['SWARM_P12_PROBE_PASSWORD'], 'synthetic-password')

    def test_missing_intermediate_is_pinned_and_imported_only_into_temporary_keychain(self):
        with tempfile.TemporaryDirectory() as folder:
            private = Path(folder); keychain = private / 'temp.keychain-db'; calls = []; valid_calls = 0
            identity = 'A' * 40; name = 'Developer ID Application: Synthetic (SYNTHETIC1)'
            def command(*args):
                nonlocal valid_calls
                calls.append(args)
                if args[:2] == ('security', 'find-identity'):
                    self.assertEqual(args[-1], keychain)
                    if '-v' in args:
                        valid_calls += 1
                        return b'0 valid identities found' if valid_calls == 1 else f'1) {identity} "{name}"'.encode()
                    return f'1) {identity} "{name}" (CSSMERR_TP_NOT_TRUSTED)'.encode()
                return b''
            with patch.object(release, 'run', side_effect=command), patch.object(release, 'urlopen', return_value=io.BytesIO(b'public intermediate')), patch.object(release.hashlib, 'sha256') as digest, contextlib.redirect_stdout(io.StringIO()):
                digest.return_value.hexdigest.return_value = 'f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a'
                self.assertEqual(release.developer_id_identity(keychain, 'SYNTHETIC1', private), (identity, name))
            self.assertIn(('security', 'import', private / 'DeveloperIDG2CA.cer', '-k', keychain), calls)

    def test_revoked_identity_is_diagnosed_but_never_repaired_or_revoked_remotely(self):
        output = io.StringIO()
        with patch.object(release, 'run', return_value=b'CSSMERR_TP_CERT_REVOKED\n0 valid identities found'), patch.object(release, 'urlopen') as download, contextlib.redirect_stdout(output), self.assertRaises(ValueError):
            release.developer_id_identity(Path('/synthetic/temp.keychain-db'), 'SYNTHETIC1', Path('/synthetic'))
        download.assert_not_called()
        self.assertIn('CSSMERR_TP_CERT_REVOKED', output.getvalue())
        self.assertIn('(all)', output.getvalue()); self.assertIn('(valid)', output.getvalue())

    def test_intermediate_checksum_failure_prevents_import(self):
        with patch.object(release, 'run', return_value=b'CSSMERR_TP_NOT_TRUSTED') as run, patch.object(release, 'urlopen', return_value=io.BytesIO(b'bad download')), contextlib.redirect_stdout(io.StringIO()), self.assertRaisesRegex(ValueError, 'checksum'):
            release.developer_id_identity(Path('/synthetic/temp.keychain-db'), 'SYNTHETIC1', Path('/synthetic'))
        self.assertFalse(any(call.args[:2] == ('security', 'import') for call in run.call_args_list))


if __name__ == '__main__':
    unittest.main()
