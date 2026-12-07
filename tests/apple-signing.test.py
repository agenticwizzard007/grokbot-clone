import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))

def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'scripts' / file)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module

keys = load('ci_keys', 'apple-signing-keychain.py')
runner = load('ci_runner', 'apple-runner.py')
upload = load('ci_upload', 'apple-testflight-upload.py')
import apple_tool_diagnostics as diagnostics

class KeychainTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        self.cache = self.home / '.swarm-ci-signing'
        self.job = self.home / 'job'; self.job.mkdir(mode=0o700)
        self.calls = []
        self.home_patch = patch.object(Path, 'home', return_value=self.home)
        self.home_patch.start(); self.addCleanup(self.home_patch.stop)

    def command(self, *args):
        args = tuple(str(a) for a in args); self.calls.append(args)
        if args[1] == 'create-keychain': Path(args[-1]).touch(mode=0o600)
        if args[1] == 'list-keychains' and '-s' not in args:
            return b'"/Users/runner/Library/Keychains/login.keychain-db"\n"/Library/Keychains/System.keychain"\n'
        return b''

    def begin(self): return keys.begin(self.cache, self.job, self.command)

    def test_private_cache_reuses_password_and_restores_search_list_without_default_login_or_delete_operations(self):
        keychain = self.begin()
        password = (self.cache / 'keychain-password.txt').read_text()
        self.assertGreater(len(password), 30)
        self.assertEqual(self.cache.stat().st_mode & 0o777, 0o700)
        for file in ['keychain-password.txt', 'active-job.json']:
            self.assertEqual((self.cache / file).stat().st_mode & 0o777, 0o600)
        self.assertNotIn(password, (self.cache / 'active-job.json').read_text())
        search = [c for c in self.calls if c[1] == 'list-keychains' and '-s' in c][-1]
        self.assertEqual(search[5], str(keychain))
        keys.restore(self.cache, self.command)
        keys.restore(self.cache, self.command)  # Idempotent after successful cleanup.
        self.assertTrue(keychain.exists())
        self.assertFalse((self.cache / 'active-job.json').exists())
        self.assertIn(('security', 'lock-keychain', str(keychain)), self.calls)
        self.begin(); self.assertEqual((self.cache / 'keychain-password.txt').read_text(), password)
        self.assertEqual(sum(c[1] == 'create-keychain' for c in self.calls), 1)
        for call in self.calls:
            self.assertNotIn(call[1], ['default-keychain', 'delete-keychain', 'export'])
            if call[1] not in ('list-keychains',): self.assertEqual(call[-1], str(keychain))

    def test_failed_setup_is_recovered_from_durable_state_even_if_job_directory_disappears(self):
        def fail_unlock(*args):
            if args[1] == 'unlock-keychain': raise RuntimeError('Synthetic unlock failure')
            return self.command(*args)
        with self.assertRaises(RuntimeError): keys.begin(self.cache, self.job, fail_unlock)
        self.assertTrue((self.cache / 'active-job.json').exists())
        import shutil
        shutil.rmtree(self.job)
        keys.restore(self.cache, self.command)
        self.assertFalse((self.cache / 'active-job.json').exists())
        self.assertEqual(self.calls[-1][1], 'lock-keychain')

    def test_restore_failure_keeps_journal_and_attempts_lock(self):
        self.begin()
        def fail_restore(*args):
            if args[1] == 'list-keychains': raise RuntimeError('Synthetic restoration failure')
            return self.command(*args)
        with self.assertRaises(RuntimeError): keys.restore(self.cache, fail_restore)
        self.assertTrue((self.cache / 'active-job.json').exists())
        self.assertEqual(self.calls[-1][1], 'lock-keychain')
        keys.restore(self.cache, self.command)

    def test_refuses_unrecovered_state_insecure_cache_and_lost_password(self):
        self.begin()
        with self.assertRaisesRegex(RuntimeError, 'restore-stale'): self.begin()
        keys.restore(self.cache, self.command)
        (self.cache / 'keychain-password.txt').unlink()
        self.begin()
        self.assertTrue((self.cache / 'keychain-password.txt').exists())
        keys.restore(self.cache, self.command)
        self.cache.chmod(0o755)
        with self.assertRaisesRegex(RuntimeError, '0700'): self.begin()

    def test_profiles_remove_only_installed_inodes_and_preserve_existing_or_replaced_files(self):
        self.begin()
        source = self.job / 'profile'; source.write_bytes(b'new-profile')
        paths = [self.home / p for p in keys.PROFILE_DIRS]
        for folder in paths: folder.mkdir(parents=True)
        existing = paths[0] / 'SYNTHETIC-UUID.mobileprovision'; existing.write_bytes(source.read_bytes())
        keys.install_profile(self.cache, source, 'mac', 'SYNTHETIC-UUID')
        new = paths[1] / 'SYNTHETIC-UUID.provisionprofile'
        self.assertTrue(new.exists()); self.assertEqual(new.stat().st_mode & 0o777, 0o600)
        ledger = json.loads((self.cache / 'active-job.json').read_text())['profiles']
        self.assertEqual(len(ledger), 1)
        # A concurrent user's replacement is preserved even with identical contents.
        replacement = paths[1] / 'replacement'; replacement.write_bytes(new.read_bytes()); os.replace(replacement, new)
        keys.restore(self.cache, self.command)
        self.assertTrue(existing.exists()); self.assertTrue(new.exists())
        self.begin()
        keys.install_profile(self.cache, source, 'ios', 'ANOTHER-UUID')
        installed = [folder / 'ANOTHER-UUID.mobileprovision' for folder in paths]
        self.assertTrue(all(p.exists() for p in installed))
        keys.restore(self.cache, self.command)
        self.assertTrue(all(not p.exists() for p in installed))
        self.assertTrue(existing.exists()); self.assertTrue(new.exists())

    def test_conflicting_profile_is_not_overwritten(self):
        self.begin()
        source = self.job / 'profile'; source.write_bytes(b'new-profile')
        directory = self.home / keys.PROFILE_DIRS[0]; directory.mkdir(parents=True)
        existing = directory / 'SYNTHETIC-UUID.mobileprovision'; existing.write_bytes(b'owner-profile')
        with self.assertRaisesRegex(RuntimeError, 'not overwritten'): keys.install_profile(self.cache, source, 'ios', 'SYNTHETIC-UUID')
        keys.restore(self.cache, self.command)
        self.assertEqual(existing.read_bytes(), b'owner-profile')

    def test_cached_keychain_is_unlocked_before_changing_settings(self):
        keychain = self.begin(); keys.restore(self.cache, self.command)
        self.calls.clear(); self.begin()
        sensitive = [c for c in self.calls if c[1] in ('unlock-keychain', 'set-keychain-settings')]
        self.assertEqual([c[1] for c in sensitive], ['unlock-keychain', 'set-keychain-settings', 'unlock-keychain'])
        self.assertEqual(sensitive[1], ('security', 'set-keychain-settings', '-lut', '21600', str(keychain)))

    def test_wrong_password_recreates_only_ci_keychain_and_preserves_remote_and_owner_state(self):
        keychain = self.begin(); keys.restore(self.cache, self.command)
        old_password = (self.cache / 'keychain-password.txt').read_text()
        self.calls.clear()
        def rejected(*args):
            if args[1] == 'unlock-keychain' and args[3] == old_password:
                raise keys.apple_signing.KeychainUnlockError('Synthetic rejected password')
            return self.command(*args)
        keys.begin(self.cache, self.job, rejected)
        deleted = [c for c in self.calls if c[1] == 'delete-keychain']
        self.assertEqual(deleted, [('security', 'delete-keychain', str(keychain))])
        self.assertNotEqual((self.cache / 'keychain-password.txt').read_text(), old_password)
        self.assertEqual((self.cache / 'keychain-password.txt').stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads((self.cache / 'state.json').read_text()), {'certificates': {}})
        self.assertFalse(any(c[1] == 'default-keychain' for c in self.calls))

    def test_midjob_password_loss_recovers_cache_but_requires_new_bootstrap_before_signing(self):
        self.begin(); (self.cache / 'keychain-password.txt').unlink()
        with self.assertRaisesRegex(RuntimeError, 'Rerun the job'):
            keys.unlock_cache(self.cache, self.command)
        self.assertTrue((self.cache / 'keychain-password.txt').exists())
        self.assertTrue((self.cache / 'active-job.json').exists())
        keys.restore(self.cache, self.command)

    def test_recovery_cannot_delete_any_other_keychain_path(self):
        foreign = self.home / 'owner-signing'; foreign.mkdir(mode=0o700)
        with self.assertRaisesRegex(RuntimeError, 'outside the dedicated CI cache'):
            keys.replace_cache(foreign, {'search_list': []}, self.command)
        self.assertEqual(self.calls, [])

    def test_all_security_commands_have_devnull_stdin_and_timeout_and_safe_errors(self):
        result = subprocess.CompletedProcess([], 0, b'public', b'')
        with patch.object(keys.apple_signing.subprocess, 'run', return_value=result) as mocked:
            self.assertEqual(keys.command('security', 'unlock-keychain', '-p', 'synthetic-password', '/ci'), b'public')
            self.assertEqual(mocked.call_args.kwargs['stdin'], subprocess.DEVNULL)
            self.assertEqual(mocked.call_args.kwargs['timeout'], 120)
        for message in (b'User interaction is not allowed', b'errSecInteractionNotAllowed', b'errSecInternalComponent'):
            result = subprocess.CompletedProcess([], 1, b'', message + b' synthetic-password')
            with patch.object(keys.apple_signing.subprocess, 'run', return_value=result), self.assertRaisesRegex(RuntimeError, 'noninteractive access') as caught:
                keys.command('security', 'find-identity', '/ci')
            self.assertNotIn('synthetic-password', str(caught.exception))
        with patch.object(keys.apple_signing.subprocess, 'run', side_effect=subprocess.TimeoutExpired('security', 120)), self.assertRaisesRegex(RuntimeError, 'timed out'):
            keys.command('security', 'find-identity', '/ci')

    def test_old_journal_cannot_restore_ci_keychain_into_search_list(self):
        keychain = self.begin()
        journal = self.cache / 'active-job.json'
        state = json.loads(journal.read_text()); state['search_list'].append(str(keychain))
        keys.write_json(journal, state); self.calls.clear()
        keys.restore(self.cache, self.command)
        restored = next(c for c in self.calls if c[1] == 'list-keychains')
        self.assertNotIn(str(keychain), restored)
        self.assertEqual(self.calls[-1], ('security', 'lock-keychain', str(keychain)))

    def test_stale_restore_without_journal_locks_cache_and_removes_only_its_search_entry(self):
        keychain = self.begin(); keys.restore(self.cache, self.command)
        self.calls.clear()
        def stale(*args):
            if args == ('security', 'list-keychains', '-d', 'user'):
                return f'"/synthetic/owner.keychain-db" "{keychain}"'.encode()
            return self.command(*args)
        keys.restore(self.cache, stale)
        self.assertEqual(self.calls, [('security', 'list-keychains', '-d', 'user', '-s', '/synthetic/owner.keychain-db'), ('security', 'lock-keychain', str(keychain))])

class UploadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.job = Path(self.temp.name); (self.job / '.swarm-apple-job').touch()
        (self.job / 'export').mkdir(); (self.job / 'export/Swarm.ipa').touch()
        self.key = self.job / 'input.p8'; self.key.write_bytes(b'synthetic key')
        self.env = {'APPLE_RUN_TEMP': str(self.job), 'ASC_KEY_PATH': str(self.key), 'APP_STORE_CONNECT_KEY_ID': 'SYNTHETIC', 'APP_STORE_CONNECT_ISSUER_ID': 'synthetic-issuer'}
        self.calls = []

    def execute(self, altool=True, success=True):
        def run(args, **options):
            self.calls.append(args)
            if args[0] == 'python3':
                self.assertEqual(args[-1], 'unlock'); self.assertEqual(options['stdin'], subprocess.DEVNULL)
                return subprocess.CompletedProcess(args, 0, b'', b'')
            if args[-1] in ('--help', '-help'):
                return subprocess.CompletedProcess(args, 0 if altool or args[1] != 'altool' else 1)
            private = self.job / 'private_keys/AuthKey_SYNTHETIC.p8'
            self.assertEqual(private.read_bytes(), b'synthetic key')
            self.assertEqual(private.stat().st_mode & 0o777, 0o600)
            self.assertEqual(options['cwd'], self.job)
            self.assertEqual(options['env']['API_PRIVATE_KEYS_DIR'], str(private.parent))
            return subprocess.CompletedProcess(args, 0 if success else 1, b'')
        upload.upload('ios', self.env, run)

    def test_altool_and_transporter_have_private_key_and_cleanup(self):
        for has_altool in (True, False):
            self.calls.clear()
            self.execute(altool=has_altool)
            self.assertEqual(self.calls[-1][1], 'altool' if has_altool else 'iTMSTransporter')
            self.assertFalse((self.job / 'private_keys/AuthKey_SYNTHETIC.p8').exists())

    def test_uncertain_upload_is_not_retried_through_another_tool(self):
        with self.assertRaisesRegex(RuntimeError, 'uncertain outcome'): self.execute(success=False)
        self.assertEqual(len(self.calls), 4)
        self.assertFalse((self.job / 'private_keys/AuthKey_SYNTHETIC.p8').exists())

    def test_no_uploader_fails_before_key_copy(self):
        with self.assertRaisesRegex(RuntimeError, 'Neither altool nor iTMSTransporter'):
            upload.uploader(lambda args, **kwargs: subprocess.CompletedProcess(args, 1))

class NativeDiagnosticTests(unittest.TestCase):
    def setUp(self):
        self.saved = set(diagnostics._SECRET_VALUES)
        diagnostics._SECRET_VALUES.clear()
        self.addCleanup(lambda: diagnostics._SECRET_VALUES.update(self.saved))
        self.addCleanup(diagnostics._SECRET_VALUES.clear)

    def test_command_flags_survive_but_credentials_and_home_paths_do_not(self):
        cases = [
            ['security', 'unlock-keychain', '-p', 'opaque-a', '/Users/owner/ci.keychain-db'],
            ['security', 'import', '/Users/owner/identity.p12', '-P', 'opaque-a'],
            ['security', 'set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-k', 'opaque-a'],
            ['xcrun', 'notarytool', 'submit', '--key', '/private/Auth.p8', '--key-id', 'opaque-a', '--issuer', 'opaque-b'],
            ['openssl', 'pkcs12', '-passout', 'pass:opaque-a'],
            ['tool', '--password=opaque-a'],
        ]
        for argv in cases:
            with self.subTest(tool=argv[:2]):
                report = diagnostics.diagnostic(argv, 'opaque-a opaque-b /Users/owner/build: errSecInternalComponent',
                                                env={'APP_STORE_CONNECT_ISSUER_ID': 'opaque-b'})
                text = json.dumps(report)
                self.assertNotIn('opaque-a', text); self.assertNotIn('opaque-b', text)
                self.assertNotIn('/Users/owner', text)
                self.assertEqual(report['command'][0], argv[0])
                self.assertIn('errSecInternalComponent', report['stderrTail'])
        # -p means public PEM here, and -k means a keychain path, not a password.
        argv = ['security', 'find-certificate', '-p', '/Users/owner/ci.keychain-db']
        self.assertEqual(diagnostics.diagnostic(argv, '', env={})['command'],
                         ['security', 'find-certificate', '-p', '[HOME]/ci.keychain-db'])

    def test_material_is_redacted_before_bounding_tail(self):
        pem = '-----BEGIN PRIVATE KEY-----\n' + 'private-material\n' * 35 + '-----END PRIVATE KEY-----'
        jwt = 'eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiJzeW50aGV0aWMifQ.c2lnbmF0dXJl'
        report = diagnostics.diagnostic(['codesign', '--verify'], 'old\n' * 30 + pem + '\n' + jwt + '\npassword: unknown-value\nkey=another-value\nerrSecInternalComponent', env={})
        text = json.dumps(report)
        for forbidden in ['private-material', jwt, 'unknown-value', 'another-value']:
            self.assertNotIn(forbidden, text)
        self.assertIn('errSecInternalComponent', text)
        self.assertLessEqual(len(report['stderrTail']), 4096)
        self.assertLessEqual(len(report['stderrTail'].splitlines()), 20)
        report = diagnostics.diagnostic(['codesign'], 'x' * 10000, env={})
        self.assertEqual(len(report['stderrTail']), 4096)

    def test_generated_password_is_remembered_even_after_successful_command(self):
        result = subprocess.CompletedProcess([], 0, b'', b'')
        with patch.object(keys.apple_signing.subprocess, 'run', return_value=result):
            keys.apple_signing.security('unlock-keychain', '-p', 'fresh-random-value', '/ci')
        result = subprocess.CompletedProcess([], 1, b'', b'SecKeychainItemImport: errSecInternalComponent fresh-random-value')
        with patch.object(keys.apple_signing.subprocess, 'run', return_value=result), self.assertRaises(RuntimeError) as caught:
            keys.apple_signing.security('find-identity', '/ci')
        self.assertNotIn('fresh-random-value', str(caught.exception))
        self.assertIn('SecKeychainItemImport', str(caught.exception))
        self.assertIn('errSecInternalComponent', str(caught.exception))
        self.assertIn('find-identity', str(caught.exception))

    def test_timeout_preserves_safe_partial_stderr_only(self):
        error = subprocess.TimeoutExpired('security', 120, stderr=b'errSecInternalComponent hidden-value')
        with patch.object(keys.apple_signing.subprocess, 'run', side_effect=error), self.assertRaises(RuntimeError) as caught:
            keys.apple_signing.security('unlock-keychain', '-p', 'hidden-value', '/ci')
        self.assertIn('timed out', str(caught.exception))
        self.assertIn('errSecInternalComponent', str(caught.exception))
        self.assertNotIn('hidden-value', str(caught.exception))

    def test_renderer_failure_does_not_echo_input(self):
        result = subprocess.run([sys.executable, str(ROOT / 'scripts/apple_tool_diagnostics.py')],
                                input=b'invalid json synthetic-sensitive-data', capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), {'detail': 'Sanitized native-tool diagnostic unavailable.'})
        self.assertEqual(result.stderr, b'')

if __name__ == '__main__': unittest.main()
