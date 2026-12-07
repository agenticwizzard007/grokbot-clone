import datetime as dt
import importlib.util
from pathlib import Path
import plistlib
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('verify_archive', Path(__file__).resolve().parents[1] / 'scripts/apple-mac-verify-archive.py')
verify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.archive = Path(temporary.name)
        self.app = self.archive / 'Products/Applications/Swarm.app'
        self.resources = self.app / 'Contents/Resources'
        self.resources.mkdir(parents=True)
        (self.app / 'Contents/MacOS').mkdir()
        (self.app / 'Contents/MacOS/Swarm').write_bytes(b'synthetic')
        self.info = plistlib.loads((verify.ROOT / 'apple/Configuration/macOS-AppStore-Info.plist').read_bytes())
        self.info.update(CFBundleIdentifier=verify.BUNDLE, CFBundleVersion='101', CFBundleShortVersionString='1.0.0', CFBundleExecutable='Swarm', LSMinimumSystemVersion='14.0', CFBundleIconFile='AppIcon')
        self.save_info()
        for name in ('Assets.car', 'AppIcon.icns'):
            (self.resources / name).touch()
        (self.resources / 'PrivacyInfo.xcprivacy').write_bytes(plistlib.dumps({'NSPrivacyTracking': False}))
        self.team = 'SYNTHETIC1'
        self.entitlements = {**verify.REQUIRED, 'com.apple.application-identifier': f'{self.team}.{verify.BUNDLE}', 'com.apple.developer.team-identifier': self.team}
        self.profile = {'TeamIdentifier': [self.team], 'Entitlements': dict(self.entitlements), 'ExpirationDate': dt.datetime(2099, 1, 1)}
        self.authority = 'Apple Distribution: Synthetic'
        self.signature_team = self.team
        self.linked = b'/System/Library/Frameworks/WebKit.framework/WebKit'
        self.commands = []

    def save_info(self):
        (self.app / 'Contents/Info.plist').write_bytes(plistlib.dumps(self.info))

    def command(self, *args, **kwargs):
        self.commands.append(args)
        if args[0] == 'lipo': return b'arm64 x86_64'
        if args[0] == 'otool': return self.linked
        if args[0] == 'strings': return b'App Store client'
        if args[0] == 'security': return plistlib.dumps(self.profile)
        if '--entitlements' in args: return plistlib.dumps(self.entitlements)
        if '--display' in args: return f'Authority={self.authority}\nTeamIdentifier={self.signature_team}\n'.encode()
        return b''

    def check(self, dry=False):
        with patch.object(verify, 'command', side_effect=self.command):
            verify.verify(self.archive, '101', dry, self.team)

    def test_unsigned_checks_metadata_and_template_without_claiming_effective_signature(self):
        self.check(dry=True)
        self.assertFalse(any(c[0] in ('codesign', 'security') for c in self.commands))
        (self.app / 'Contents/embedded.provisionprofile').touch()
        with self.assertRaises(ValueError): self.check(dry=True)

    def test_distribution_verifies_identity_entitlements_profile_and_both_architectures(self):
        self.check()
        calls = [c for c in self.commands if '--entitlements' in c]
        self.assertEqual([c[c.index('--arch') + 1] for c in calls], ['arm64', 'x86_64'])
        self.assertIn(('codesign', '--verify', '--deep', '--strict', self.app), self.commands)

    def test_development_archive_is_rejected_even_with_profile_authorized_debugging(self):
        self.authority = 'Apple Development: Synthetic'
        self.entitlements['com.apple.security.get-task-allow'] = True
        self.profile['Entitlements'] = dict(self.entitlements)
        self.profile['ProvisionedDevices'] = ['synthetic-build-mac']
        with self.assertRaisesRegex(ValueError, 'Apple Distribution'): self.check()

    def test_apple_signin_can_be_omitted_only_when_profile_does_not_authorize_it(self):
        for grant in (None, [], ["Other"]):
            if grant is None:
                self.profile['Entitlements'].pop('com.apple.developer.applesignin', None)
            else:
                self.profile['Entitlements']['com.apple.developer.applesignin'] = grant
            self.entitlements.pop('com.apple.developer.applesignin', None)
            self.check()
            self.entitlements['com.apple.developer.applesignin'] = ['Default']
            with self.assertRaisesRegex(ValueError, 'Unexpected sandbox entitlement'): self.check()
        self.profile['Entitlements']['com.apple.developer.applesignin'] = ['Default']
        del self.entitlements['com.apple.developer.applesignin']
        with self.assertRaisesRegex(ValueError, 'Missing signed entitlement'): self.check()

    def test_rejects_wrong_bundle_build_encryption_and_category(self):
        for key, value in [('CFBundleIdentifier', 'so.swarms.app'), ('CFBundleVersion', '100'), ('ITSAppUsesNonExemptEncryption', True), ('LSApplicationCategoryType', '')]:
            original = self.info[key]; self.info[key] = value; self.save_info()
            with self.subTest(key=key), self.assertRaises(ValueError): self.check(dry=True)
            self.info[key] = original; self.save_info()

    def test_rejects_missing_sandbox_or_excess_permissions(self):
        for key, value in [('com.apple.security.app-sandbox', False), ('com.apple.security.cs.allow-jit', True), ('com.apple.security.automation.apple-events', True), ('com.apple.security.get-task-allow', True)]:
            original = dict(self.entitlements); self.entitlements[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError): self.check()
            self.entitlements = original

    def test_rejects_developer_id_adhoc_and_development_profile_on_distribution_archive(self):
        for authority in ('Developer ID Application: Synthetic', '', 'Unknown: Synthetic'):
            self.authority = authority
            with self.subTest(authority=authority), self.assertRaises(ValueError): self.check()
        self.authority = 'Apple Distribution: Synthetic'
        self.profile['ProvisionedDevices'] = ['synthetic-device']
        with self.assertRaises(ValueError): self.check()

    def test_distribution_archives_require_the_intended_team_bundle_and_sandbox(self):
        self.authority = 'Apple Distribution: Synthetic'
        self.signature_team = 'OTHERTEAM1'
        with self.assertRaisesRegex(ValueError, 'configured team'): self.check()
        self.signature_team = self.team
        for key, value in [('com.apple.application-identifier', f'{self.team}.wrong'),
                           ('com.apple.developer.team-identifier', 'OTHERTEAM1'),
                           ('com.apple.security.app-sandbox', False),
                           ('com.apple.security.automation.apple-events', True)]:
            original = dict(self.entitlements); self.entitlements[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError): self.check()
            self.entitlements = original
        for key, value in [('TeamIdentifier', ['OTHERTEAM1']), ('ExpirationDate', dt.datetime(2000, 1, 1)),
                           ('ProvisionsAllDevices', True)]:
            original = dict(self.profile); self.profile[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError): self.check()
            self.profile = original
        for key in ('com.apple.application-identifier', 'com.apple.developer.team-identifier'):
            original = self.profile['Entitlements'][key]
            self.profile['Entitlements'][key] = 'wrong'
            with self.subTest(key=key), self.assertRaises(ValueError): self.check()
            self.profile['Entitlements'][key] = original

    def test_rejects_embedded_linked_or_configured_sparkle_and_control_payload(self):
        self.info['SUFeedURL'] = 'https://example.invalid/appcast.xml'; self.save_info()
        with self.assertRaises(ValueError): self.check(dry=True)
        del self.info['SUFeedURL']; self.save_info()
        for name in ('Sparkle.framework', 'MacControl'):
            folder = self.resources / name; folder.mkdir()
            with self.subTest(name=name), self.assertRaises(ValueError): self.check(dry=True)
            folder.rmdir()
        self.linked = b'@rpath/Sparkle.framework/Versions/B/Sparkle'
        with self.assertRaises(ValueError): self.check(dry=True)

    def test_rejects_missing_privacy_manifest(self):
        (self.resources / 'PrivacyInfo.xcprivacy').unlink()
        with self.assertRaises(FileNotFoundError): self.check(dry=True)


if __name__ == '__main__':
    unittest.main()
