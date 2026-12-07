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
        with self.assertRaisesRegex(RuntimeError, 'password is missing'): self.begin()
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
        self.assertEqual(len(self.calls), 2)
        self.assertFalse((self.job / 'private_keys/AuthKey_SYNTHETIC.p8').exists())

    def test_no_uploader_fails_before_key_copy(self):
        with self.assertRaisesRegex(RuntimeError, 'Neither altool nor iTMSTransporter'):
            upload.uploader(lambda args, **kwargs: subprocess.CompletedProcess(args, 1))

if __name__ == '__main__': unittest.main()
