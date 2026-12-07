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

    def exercise(self, verification=(0,), identities=None, bad_checksum=False):
        temporary = tempfile.TemporaryDirectory(); self.addCleanup(temporary.cleanup)
        private = Path(temporary.name); keychain = private / 'temp.keychain-db'
        identity = 'A' * 40; name = 'Developer ID Application: Synthetic (SYNTHETIC1)'
        listing = identities if identities is not None else f'1) {identity} "{name}"\n0 valid identities found'
        calls = []; codes = iter(verification)
        def command(*args):
            calls.append(args)
            if args[:2] == ('security', 'find-identity'):
                self.assertNotIn('-v', args)
                self.assertEqual(args[-1], keychain)
                return listing.encode()
            if args[:2] == ('security', 'find-certificate'):
                self.assertEqual(args[-1], keychain)
                return b'-----BEGIN CERTIFICATE-----\npublic leaf\n-----END CERTIFICATE-----'
            return b''
        def subprocess_run(args, **kwargs):
            calls.append(tuple(args))
            if args[1] == 'verify-cert':
                self.assertEqual(args, ['security', 'verify-cert', '-c', str(private / 'developer-id-leaf.pem'), '-p', 'codeSign', '-k', str(keychain)])
                return subprocess.CompletedProcess(args, next(codes), b'', b'')
            self.assertEqual(args[1], 'find-identity')
            return subprocess.CompletedProcess(args, 0, b'0 valid identities found', b'')
        with patch.object(release, 'run', side_effect=command), patch.object(release.subprocess, 'run', side_effect=subprocess_run), patch.object(release, 'urlopen', return_value=io.BytesIO(b'public intermediate')) as download, patch.object(release.hashlib, 'sha256') as digest, contextlib.redirect_stdout(io.StringIO()):
            digest.return_value.hexdigest.return_value = 'bad' if bad_checksum else 'f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a'
            result = release.developer_id_identity(keychain, 'SYNTHETIC1', private)
        return result, calls, download

    def test_zero_valid_identities_with_no_error_flag_uses_separate_chain_verification(self):
        result, calls, download = self.exercise()
        self.assertEqual(result, ('A' * 40, 'Developer ID Application: Synthetic (SYNTHETIC1)'))
        download.assert_not_called()
        self.assertEqual(sum(c[1] == 'verify-cert' for c in calls), 1)
        self.assertFalse(any('-v' in c for c in calls))

    def test_repeated_identity_in_matching_and_valid_sections_is_one_identity(self):
        listing = f'1) {"A" * 40} "Developer ID Application: Synthetic (SYNTHETIC1)"\n' * 2
        result, _, _ = self.exercise(identities=listing)
        self.assertEqual(result[0], 'A' * 40)

    def test_missing_intermediate_is_pinned_and_imported_only_into_temporary_keychain(self):
        _, calls, download = self.exercise(verification=(1, 0))
        download.assert_called_once()
        imported = next(c for c in calls if c[1] == 'import')
        self.assertEqual(imported[-2], '-k')
        self.assertEqual(imported[-1].name, 'temp.keychain-db')
        self.assertEqual(sum(c[1] == 'verify-cert' for c in calls), 2)

    def test_chain_failure_even_after_intermediate_import_stops_signing(self):
        with self.assertRaisesRegex(ValueError, 'chain verification failed'):
            self.exercise(verification=(1, 1))

    def test_intermediate_checksum_failure_prevents_retry(self):
        with self.assertRaisesRegex(ValueError, 'checksum'):
            self.exercise(verification=(1,), bad_checksum=True)

    def test_missing_wrong_team_and_multiple_identities_are_rejected(self):
        for listing in ('0 identities found', f'1) {"A" * 40} "Developer ID Application: Other (OTHERTEAM1)"',
                        f'1) {"A" * 40} "Developer ID Application: One (SYNTHETIC1)"\n2) {"B" * 40} "Developer ID Application: Two (SYNTHETIC1)"'):
            with self.subTest(listing=listing), self.assertRaisesRegex(ValueError, 'exactly one'):
                self.exercise(identities=listing)


if __name__ == '__main__':
    unittest.main()
