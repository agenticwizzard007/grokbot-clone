import base64
import contextlib
import io
import copy
import datetime as dt
import hashlib
import importlib.util
import json
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


release = module("release")
publish = module("publish")
appcast = module("appcast")
prepare = module("prepare")


class ReleasePolicyTests(unittest.TestCase):
    def test_unsigned_dmg_has_readable_open_instructions_but_signed_dmg_does_not(self):
        for signed in (False, True):
            with self.subTest(signed=signed), tempfile.TemporaryDirectory() as folder:
                staging = Path(folder) / "dmg-root"
                app = Path(folder) / "Swarm.app"
                with patch.object(release, "run") as run:
                    release.stage_dmg(staging, app, signed=signed)
                    run.assert_called_once_with("ditto", app, staging / "Swarm.app")
                self.assertEqual((staging / "Applications").readlink(), Path("/Applications"))
                instructions = staging / "How to open Swarm.txt"
                self.assertEqual(instructions.exists(), not signed)
                if not signed:
                    text = instructions.read_text()
                    for required in ("macOS 14", "Applications", "Control-click", "macOS 15", "Privacy & Security > Open Anyway"):
                        self.assertIn(required, text)
                    self.assertEqual(instructions.stat().st_mode & 0o777, 0o644)

    def setUp(self):
        self.env = dict(RELEASE_VERSION="1.2.3", RELEASE_BUILD="42", RELEASE_ORIGIN="https://platform.example.com",
                        RELEASE_ARCH="universal", RELEASE_REF="mac-v1.2.3", GITHUB_EVENT_NAME="workflow_dispatch", RELEASE_DRY_RUN="false")
        self.appid = release.TEAM + "." + release.BUNDLE
        self.profile = {"ExpirationDate": dt.datetime(2099, 1, 1), "TeamIdentifier": [release.TEAM],
                        "ApplicationIdentifierPrefix": [release.TEAM], "Platform": ["OSX"], "ProvisionsAllDevices": True,
                        "DeveloperCertificates": [b"actual certificate"], "Entitlements": {
                            "com.apple.application-identifier": self.appid, "com.apple.developer.team-identifier": release.TEAM,
                            "keychain-access-groups": [release.TEAM + ".*"], "com.apple.developer.applesignin": ["Default"]}}

    def test_origin_validation_and_normalization(self):
        self.assertEqual(release.inputs(self.env)["origin"], "https://platform.example.com/")
        for value in ("http://example.com", "https://u:p@example.com", "https://example.com/api", "https://example.com?q", "https://example.com#fragment", "https://example.com?", "https://example.com/#", "https://example.com:0", "https://example.com:65536", "https://example.com\\@evil.com", "https://example.com\n"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                release.inputs({**self.env, "RELEASE_ORIGIN": value})

    def test_version_build_arch_ref_validation(self):
        for field, value in (("RELEASE_VERSION", "1.2.3;echo bad"), ("RELEASE_VERSION", "../escape"), ("RELEASE_VERSION", "01.2.3"), ("RELEASE_BUILD", "-1"), ("RELEASE_BUILD", "1e3"), ("RELEASE_ARCH", "x86_64"), ("RELEASE_REF", "--help"), ("RELEASE_REF", "$(printenv)")):
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                release.inputs({**self.env, field: value})

    def test_secret_mode_matrix(self):
        full = {**self.env, **{name: "synthetic-value" for name in release.SIGNING_SECRET_NAMES}}
        with contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(release.signing_mode(self.env), "unsigned")
            for event in ("push", "workflow_dispatch"):
                self.assertEqual(release.signing_mode({**full, "GITHUB_EVENT_NAME": event}), "developer-id")
                for missing in release.SIGNING_SECRET_NAMES:
                    partial = {**full, missing: "", "GITHUB_EVENT_NAME": event}
                    self.assertEqual(release.signing_mode(partial), "unsigned")
            self.assertEqual(release.signing_mode({**full, "GITHUB_EVENT_NAME": "pull_request"}), "dry-run")
            self.assertEqual(release.signing_mode({**full, "RELEASE_DRY_RUN": "true"}), "dry-run")
        self.assertIn("::notice::", output.getvalue())
        self.assertIn("::warning::", output.getvalue())
        self.assertNotIn("synthetic-value", output.getvalue())
        legacy = {**self.env, **{name: "synthetic" for name in release.LEGACY_SECRET_NAMES}, "SPARKLE_ED_PRIVATE_KEY": "synthetic"}
        self.assertEqual(release.signing_mode(legacy), "developer-id")

    def test_build_number_migration_offset_and_rerun(self):
        env = {"GITHUB_RUN_NUMBER": "2", "RELEASE_BUILD_OFFSET": "0"}
        self.assertEqual(prepare.build_number(env), "2")
        latest = {"name": "Swarm for Mac 1.0.0 (87), unsigned test build"}
        self.assertEqual(prepare.build_number(env, latest), "88")
        latest = {"name": "Swarm for Mac 1.0.0 (88)", "body": "<!-- swarm-mac-build-offset: 86; run: 2 -->"}
        self.assertEqual(prepare.build_number({**env, "GITHUB_RUN_NUMBER": "3"}, latest), "89")
        with self.assertRaises(ValueError):
            prepare.build_number(env, latest)
        with self.assertRaises(ValueError):
            prepare.build_number({**env, "GITHUB_RUN_NUMBER": "3", "RELEASE_BUILD": "87"}, latest)
        self.assertEqual(prepare.build_number({**env, "GITHUB_RUN_NUMBER": "3", "RELEASE_BUILD_OFFSET": "100"}, latest), "103")

    def test_profile_uses_configured_team(self):
        profile = copy.deepcopy(self.profile)
        profile["TeamIdentifier"] = ["OTHERTEAM1X"]
        profile["Entitlements"]["com.apple.developer.team-identifier"] = "OTHERTEAM1X"
        self.assertEqual(release.validate_profile(profile, b"actual certificate", team="OTHERTEAM1X")["com.apple.developer.team-identifier"], "OTHERTEAM1X")

    def test_narrow_entitlements_from_profile(self):
        self.profile["Entitlements"]["com.apple.security.cs.disable-library-validation"] = True
        ent = release.validate_profile(self.profile, b"actual certificate")
        self.assertEqual(ent["keychain-access-groups"], [self.appid])
        self.assertNotIn("com.apple.security.cs.disable-library-validation", ent)
        self.assertNotIn("get-task-allow", ent)
        self.assertNotIn("com.apple.security.cs.allow-jit", ent)
        self.assertEqual(len(ent), 6)

    def test_missing_apple_signin_grant_strips_only_that_entitlement(self):
        authorized = release.validate_profile(self.profile, b"actual certificate")
        for grant in (None, [], ["Other"], "Default"):
            profile = copy.deepcopy(self.profile)
            if grant is None:
                del profile["Entitlements"]["com.apple.developer.applesignin"]
            else:
                profile["Entitlements"]["com.apple.developer.applesignin"] = grant
            with self.subTest(grant=grant):
                actual = release.validate_profile(profile, b"actual certificate")
                self.assertEqual(actual, {k: v for k, v in authorized.items() if k != "com.apple.developer.applesignin"})

    def test_prefix_comes_from_profile_not_certificate_team(self):
        self.profile["ApplicationIdentifierPrefix"] = ["ABCDEFGHIJ"]
        self.profile["Entitlements"]["com.apple.application-identifier"] = "ABCDEFGHIJ." + release.BUNDLE
        self.profile["Entitlements"]["keychain-access-groups"] = ["ABCDEFGHIJ.*"]
        ent = release.validate_profile(self.profile, b"actual certificate")
        self.assertEqual(ent["keychain-access-groups"], ["ABCDEFGHIJ." + release.BUNDLE])
        self.assertEqual(ent["com.apple.developer.team-identifier"], release.TEAM)

    def test_reject_profile_mismatches(self):
        variants = [("ExpirationDate", dt.datetime(2000, 1, 1)), ("TeamIdentifier", ["OTHERTEAM1"]), ("ApplicationIdentifierPrefix", []), ("Platform", ["iOS"]), ("ProvisionsAllDevices", False), ("ProvisionedDevices", ["device"]), ("DeveloperCertificates", [b"different certificate"])]
        for key, value in variants:
            profile = {**self.profile, key: value}
            with self.subTest(key=key), self.assertRaises(ValueError):
                release.validate_profile(profile, b"actual certificate")
        for key, value in (("com.apple.application-identifier", release.TEAM + ".*"), ("com.apple.developer.team-identifier", "OTHERTEAM1"), ("get-task-allow", True), ("com.apple.security.get-task-allow", True), ("keychain-access-groups", ["OTHERTEAM1.*"])):
            profile = copy.deepcopy(self.profile)
            profile["Entitlements"][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                release.validate_profile(profile, b"actual certificate")

    def test_credential_errors_do_not_echo_command_arguments(self):
        with patch.object(release.subprocess, "run") as run:
            run.return_value.returncode = 1
            run.return_value.stderr = b"SecKeychainItemImport: private-password failed"
            with self.assertRaisesRegex(ValueError, "security failed") as caught:
                release.run("security", "import", "secret-file", "-P", "private-password")
            self.assertNotIn("private-password", str(caught.exception))

    def test_release_ref_requires_same_workflow_tag_and_main_ancestry(self):
        sha = "a" * 40
        config = {**release.inputs(self.env), "mode": "developer-id"}
        env = {**self.env, "GITHUB_REF": "refs/tags/mac-v1.2.3", "GITHUB_SHA": sha}
        with patch.object(release, "run", return_value=sha.encode()) as run:
            self.assertEqual(release.verify_ref(config, env), sha)
            self.assertIn(unittest.mock.call("git", "merge-base", "--is-ancestor", sha, "origin/main"), run.call_args_list)
            self.assertEqual(release.verify_ref(config, {**env, "GITHUB_REF": "refs/heads/main", "GITHUB_EVENT_NAME": "push"}), sha)
            for changed in ({"GITHUB_REF": "refs/heads/unreviewed"}, {"GITHUB_SHA": "b" * 40}):
                with self.assertRaises(ValueError):
                    release.verify_ref(config, {**env, **changed})
            with self.assertRaises(ValueError):
                release.verify_ref({**config, "requested_ref": "unreviewed"}, env)
        with patch.object(release, "run", side_effect=[sha.encode(), ("b" * 40).encode()]), self.assertRaises(ValueError):
            release.verify_ref(config, env)

    def test_inventory_rejects_unexpected_native_and_escaping_symlinks(self):
        with tempfile.TemporaryDirectory() as folder:
            app = Path(folder) / "Swarm.app"
            known = ["Contents/MacOS/Swarm", "Contents/Resources/MacControl/arm64/node", "Contents/Resources/MacControl/arm64/control-host"]
            known += [release.SPARKLE + rel for rel in release.SPARKLE_CODE]
            for rel in known:
                file = app / rel
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(bytes.fromhex("feedfacf"))
            with patch.object(release, "run", return_value=b"arm64"):
                self.assertEqual(set(release.inventory(app, "arm64")), set(known))
                extra = app / "unexpected.node"
                extra.write_bytes(bytes.fromhex("feedfacf"))
                with self.assertRaises(ValueError):
                    release.inventory(app, "arm64")
                extra.unlink()
                (app / "escape").symlink_to(Path(folder))
                with self.assertRaises(ValueError):
                    release.inventory(app, "arm64")

    def test_sparkle_inventory_rejects_unknown_code_and_missing_helpers(self):
        with tempfile.TemporaryDirectory() as folder:
            app = Path(folder) / "Swarm.app"
            known = ["Contents/MacOS/Swarm", "Contents/Resources/MacControl/arm64/node", "Contents/Resources/MacControl/arm64/control-host"]
            known += [release.SPARKLE + rel for rel in release.SPARKLE_CODE]
            known += [release.SPARKLE + f"XPCServices/{name}.xpc/Contents/MacOS/{name}" for name in release.SPARKLE_XPC]
            for rel in known:
                path = app / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(bytes.fromhex("feedfacf"))
            (app / "Contents/Frameworks/Sparkle.framework/Versions/Current").symlink_to("B")
            with patch.object(release, "run", return_value=b"arm64"):
                self.assertEqual(set(release.inventory(app, "arm64")), set(known))
                unknown = app / release.SPARKLE / "unreviewed.dylib"
                unknown.write_bytes(bytes.fromhex("feedfacf"))
                with self.assertRaisesRegex(ValueError, "Mach-O"):
                    release.inventory(app, "arm64")
                unknown.unlink()
                (app / release.SPARKLE / "Autoupdate").unlink()
                with self.assertRaisesRegex(ValueError, "Mach-O"):
                    release.inventory(app, "arm64")

    def test_cleanup_deletes_only_private_keychain_and_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            private = Path(folder) / "run"
            private.mkdir()
            (private / "signing-synthetic.keychain-db").write_text("synthetic")
            (private / "keychain-state.json").write_text(json.dumps({"keychain": str(private / "signing-synthetic.keychain-db"), "search_list": ["/synthetic/owner.keychain-db"]}))
            (private / "AuthKey.p8").write_text("synthetic")
            sibling = Path(folder) / "unrelated"
            sibling.write_text("keep")
            with patch.object(release, "run") as run:
                release.cleanup(private)
                self.assertEqual(run.call_args_list, [unittest.mock.call("security", "lock-keychain", private / "signing-synthetic.keychain-db"), unittest.mock.call("security", "delete-keychain", private / "signing-synthetic.keychain-db"), unittest.mock.call("security", "list-keychains", "-d", "user", "-s", "/synthetic/owner.keychain-db")])
            self.assertFalse(private.exists())
            self.assertEqual(sibling.read_text(), "keep")


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder = Path(self.temp.name)
        self.sha, self.tag = "a" * 40, "mac-v1.2.3-42"
        self.manifest = {"mode": "developer-id", "runtime_smoke": "arm64", "architectures": "universal", "sha": self.sha, "tag": self.tag, "archive": "Swarm-macOS.zip", "dmg": "Swarm-macOS.dmg", "version": "1.2.3", "build": "42", "run_number": 42,
                         "notarization": {"status": "Accepted"}, "dmg_notarization": {"status": "Accepted"}, "verification": {"stapler": "passed", "gatekeeper": "passed", "codesign": "passed"}}
        (self.folder / "Swarm-macOS.zip").write_bytes(b"synthetic archive")
        (self.folder / "Swarm-macOS.dmg").write_bytes(b"synthetic dmg")
        (self.folder / "appcast.xml").write_bytes(appcast.render(self.manifest, len(b"synthetic archive"), base64.b64encode(b"s" * 64).decode()))
        self.write()

    def write(self):
        (self.folder / "release-manifest.json").write_text(json.dumps(self.manifest))
        files = sorted(p for p in self.folder.iterdir() if p.name != "SHA256SUMS")
        (self.folder / "SHA256SUMS").write_text("".join(f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in files))

    def test_valid_artifact(self):
        self.assertEqual(len(publish.verify(self.folder, self.tag, self.sha)[1]), 5)

    def test_never_publish_dry_run_unaccepted_unstapled_or_other_source(self):
        for key, value in (("runtime_smoke", "pending credential-free step"), ("mode", "dry-run"), ("sha", "b" * 40), ("tag", "mac-v2.0.0"), ("notarization", {"status": "In Progress"}), ("verification", {"codesign": "passed"})):
            original = self.manifest[key]
            self.manifest[key] = value
            self.write()
            with self.subTest(key=key), self.assertRaises(ValueError):
                publish.verify(self.folder, self.tag, self.sha)
            self.manifest[key] = original

    def test_unsigned_fallback_cannot_publish_an_appcast(self):
        self.manifest.update(mode="unsigned", verification={"codesign": "passed", "stapler": "not-run", "gatekeeper": "not-run"})
        self.write()
        with self.assertRaises(ValueError):
            publish.verify(self.folder, self.tag, self.sha)
        (self.folder / "appcast.xml").unlink()
        self.write()
        self.assertEqual(len(publish.verify(self.folder, self.tag, self.sha)[1]), 4)

    def test_immutable_enclosure_and_monotonic_builds(self):
        feed = self.folder / "appcast.xml"
        feed.write_text(feed.read_text().replace(self.tag, "mac-latest"))
        self.write()
        with self.assertRaises(ValueError):
            publish.verify(self.folder, self.tag, self.sha)
        for build in ("42", "43"):
            with self.assertRaises(ValueError):
                publish.check_increasing_build(self.manifest, {"name": "Swarm for Mac 1.2.3 (" + build + ")"})
        publish.check_increasing_build(self.manifest, {"name": "Swarm for Mac 1.2.3 (41)"})

    def test_tampering_missing_checksum_and_extra_assets(self):
        archive = self.folder / "Swarm-macOS.zip"
        archive.write_bytes(b"changed")
        with self.assertRaises(ValueError):
            publish.verify(self.folder, self.tag, self.sha)
        self.write()
        (self.folder / "SHA256SUMS").write_text("")
        with self.assertRaises(ValueError):
            publish.verify(self.folder, self.tag, self.sha)
        (self.folder / "AuthKey.p8").write_text("must never upload")
        self.write()
        with self.assertRaises(ValueError):
            publish.verify(self.folder, self.tag, self.sha)

class NoninteractiveSigningTests(unittest.TestCase):
    def test_native_failure_and_timeout_include_sanitized_diagnostics(self):
        cases = [
            ('codesign', '--force', '--sign', 'synthetic-identity', '/Users/owner/Swarm.app'),
            ('security', 'import', '/Users/owner/identity.p12', '-P', 'synthetic-sensitive-value'),
            ('xcrun', 'notarytool', 'submit', '--key-id', 'synthetic-sensitive-value'),
        ]
        for args in cases:
            result = subprocess.CompletedProcess(args, 1, b'', b'/Users/owner/build: errSecInternalComponent synthetic-sensitive-value')
            stderr = io.StringIO()
            with self.subTest(tool=args[0]), patch.dict(release.os.environ, {'SYNTHETIC_TOKEN': 'synthetic-sensitive-value'}), patch.object(release.subprocess, 'run', return_value=result), contextlib.redirect_stderr(stderr), self.assertRaises(ValueError):
                release.run(*args)
            text = stderr.getvalue()
            self.assertIn('errSecInternalComponent', text); self.assertIn(args[1], text)
            self.assertNotIn('/Users/owner', text); self.assertNotIn('synthetic-sensitive-value', text)
        stderr = io.StringIO()
        error = subprocess.TimeoutExpired('codesign', 120, stderr=b'/Users/owner/Swarm.app: resource fork detritus')
        with patch.object(release.subprocess, 'run', side_effect=error), contextlib.redirect_stderr(stderr), self.assertRaisesRegex(ValueError, 'timed out'):
            release.run('codesign', '--verify', '/Users/owner/Swarm.app')
        self.assertIn('resource fork detritus', stderr.getvalue()); self.assertNotIn('/Users/owner', stderr.getvalue())

    def test_every_signing_operation_unlocks_and_import_reapplies_partition_list(self):
        with tempfile.TemporaryDirectory() as folder:
            private = Path(folder); keychain = private / 'signing-synthetic.keychain-db'
            password = private / 'keychain-password.txt'; password.write_text('synthetic-password'); password.chmod(0o600)
            for args in [('codesign', '--display', '/app'), ('security', 'find-identity', str(keychain)),
                         ('security', 'find-certificate', str(keychain)), ('security', 'set-key-partition-list'),
                         ('productbuild', '--sign'), ('xcodebuild', '-exportArchive'), ('xcrun', 'altool', '--upload-app'),
                         ('security', 'import', '/identity.p12')]:
                calls = []
                def native(argv, **kwargs):
                    calls.append('native')
                    self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
                    if argv[0] in ('security', 'codesign', 'productbuild'): self.assertEqual(kwargs['timeout'], 120)
                    return subprocess.CompletedProcess(argv, 0, b'', b'')
                with self.subTest(args=args), patch.object(release, '_SIGNING_CONTEXT', (keychain, password)), patch.object(release.apple_signing, 'unlock_file', side_effect=lambda *a: calls.append('unlock')), patch.object(release.apple_signing, 'security', side_effect=lambda *a: calls.append('partition')), patch.object(release.subprocess, 'run', side_effect=native):
                    release.native_process(list(args))
                self.assertEqual(calls, ['unlock', 'native', 'unlock', 'partition'] if args[1] == 'import' else ['unlock', 'native'])


class SigningSequenceTests(unittest.TestCase):
    def test_legacy_adhoc_reseals_sparkle_helpers_before_framework_and_app(self):
        # A post-Xcode bundle has no Headers/PrivateHeaders. Replacing only the outer
        # app signature leaves Sparkle's upstream resource seal invalid (mac-5).
        with tempfile.TemporaryDirectory() as folder:
            app = Path(folder).resolve() / "Swarm.app"
            native = {"Contents/MacOS/Swarm": ["arm64", "x86_64"]}
            for arch, cpu in (("arm64", "arm64"), ("x64", "x86_64")):
                for name in ("node", "control-host"):
                    native[f"Contents/Resources/MacControl/{arch}/{name}"] = [cpu]
            native.update({release.SPARKLE + rel: ["arm64", "x86_64"] for rel in release.SPARKLE_CODE})
            native.update({release.SPARKLE + f"XPCServices/{name}.xpc/Contents/MacOS/{name}": ["arm64", "x86_64"] for name in release.SPARKLE_XPC})
            calls, entitlements = [], {}
            def command(*args):
                args = tuple(str(a) for a in args)
                calls.append(args)
                if "--sign" in args:
                    entitlements[args[-1]] = plistlib.loads(Path(args[args.index("--entitlements") + 1]).read_bytes())
                return b""
            with patch.object(release.sys, "argv", ["release.py", "adhoc-sign", "--app", str(app)]), patch.object(release.sys, "platform", "darwin"), patch.object(release, "inventory", return_value=native) as inventory, patch.object(release, "signature_check") as check, patch.object(release, "run", side_effect=command):
                release.main()
            inventory.assert_called_once_with(app, "universal")
            signs = [args for args in calls if "--sign" in args]
            targets = [args[-1] for args in signs]
            framework = str(app / "Contents/Frameworks/Sparkle.framework")
            for name in ("Autoupdate", "Updater.app", "XPCServices/Downloader.xpc", "XPCServices/Installer.xpc"):
                self.assertLess(targets.index(str(app / release.SPARKLE / name)), targets.index(framework))
            self.assertLess(targets.index(framework), targets.index(str(app)))
            self.assertEqual(len(signs), len(native))
            self.assertTrue(all("--deep" not in args and args[args.index("--sign") + 1] == "-" and "--timestamp=none" in args and "runtime" in args for args in signs))
            self.assertEqual(calls[-1], ("codesign", "--verify", "--deep", "--strict", "--verbose=2", str(app)))
            self.assertEqual(entitlements[str(app / release.SPARKLE / "XPCServices/Downloader.xpc")], release.DOWNLOADER_ENTITLEMENTS)
            self.assertEqual(entitlements[str(app / "Contents/Resources/MacControl/arm64/node")], {"com.apple.security.cs.allow-jit": True, "com.apple.security.cs.allow-unsigned-executable-memory": True})
            self.assertFalse(any(key.startswith("com.apple.developer.") for key in entitlements[str(app)]))
            self.assertEqual(check.call_count, len(native))

    def test_shared_signer_rejects_invalid_resource_seal(self):
        with tempfile.TemporaryDirectory() as folder:
            def invalid_seal(*args):
                if "--verify" in args:
                    raise ValueError("codesign failed (exit 1); no release produced")
                return b""
            with patch.object(release, "run", side_effect=invalid_seal), patch.object(release, "signature_check"), self.assertRaisesRegex(ValueError, "codesign failed"):
                release.sign_bundle(Path(folder) / "Swarm.app", {"Contents/MacOS/Swarm": ["arm64"]}, Path(folder), {})

    def test_synthetic_developer_id_signing_notary_and_staple_order(self):
        self.exercise_developer_id_signing(True)

    def test_missing_apple_grant_warns_records_manifest_and_keeps_all_release_gates(self):
        self.exercise_developer_id_signing(False)

    def exercise_developer_id_signing(self, apple_signin):
        # Synthetic subprocess receipts exercise control flow only, never Apple services.
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            app, output, private = folder / "Swarm.app", folder / "output", folder / "private"
            output.mkdir()
            private.mkdir()
            native = {"Contents/MacOS/Swarm": ["arm64"], "Contents/Resources/MacControl/arm64/node": ["arm64"], "Contents/Resources/MacControl/arm64/control-host": ["arm64"]}
            native.update({release.SPARKLE + rel: ["arm64"] for rel in release.SPARKLE_CODE})
            native.update({release.SPARKLE + f"XPCServices/{name}.xpc/Contents/MacOS/{name}": ["arm64"] for name in release.SPARKLE_XPC})
            for name in native:
                path = app / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"synthetic unsigned native code")
            cert = b"synthetic certificate"
            identity = hashlib.sha1(cert).hexdigest().upper()
            common_name = "Developer ID Application: Synthetic Owner (" + release.TEAM + ")"
            fixture = ReleasePolicyTests()
            fixture.setUp()
            profile = fixture.profile
            profile["DeveloperCertificates"] = [cert]
            if not apple_signin:
                del profile["Entitlements"]["com.apple.developer.applesignin"]
            env = {**fixture.env, **{name: "synthetic" for name in release.LEGACY_SECRET_NAMES}}
            import base64
            env.update(APPLE_DEVELOPER_ID_P12=base64.b64encode(b"synthetic p12").decode(), APPLE_DEVELOPER_ID_PROFILE=base64.b64encode(b"synthetic cms").decode(), APPLE_ASC_KEY_ID="ABCDEFGHIJ", APPLE_ASC_ISSUER_ID="12345678-1234-1234-1234-123456789abc")
            calls = []
            def command(*args, **kwargs):
                args = tuple(str(a) for a in args)
                calls.append(args)
                if args[:2] == ("security", "find-identity"):
                    return f'1) {identity} "{common_name}"'.encode()
                if args[:2] == ("security", "find-certificate"):
                    return b"-----BEGIN CERTIFICATE-----\nsynthetic\n-----END CERTIFICATE-----"
                if args[:4] == ("openssl", "x509", "-outform", "DER"):
                    return cert
                if args[:3] == ("openssl", "x509", "-subject"):
                    return ("subject=CN=Synthetic,OU=" + release.TEAM + ",O=Synthetic\n").encode()
                if args[:3] == ("openssl", "x509", "-text"):
                    return b"1.2.840.113635.100.6.1.13"
                if args[:2] == ("security", "cms"):
                    return plistlib.dumps(profile)
                if args[0] == "ditto" and "-c" in args:
                    Path(args[-1]).write_bytes(b"synthetic archive")
                if args[:2] == ("hdiutil", "create"):
                    Path(args[-1]).write_bytes(b"synthetic dmg")
                if args[:3] == ("xcrun", "notarytool", "submit"):
                    return b'{"status":"Accepted","id":"12345678-1234-1234-1234-123456789abc"}'
                if args[:3] == ("xcrun", "notarytool", "log"):
                    return b'{"status":"Accepted"}'
                return b""
            def certificate_verification(args, **kwargs):
                self.assertEqual(args[:2], ["security", "verify-cert"])
                command(*args)
                return subprocess.CompletedProcess(args, 0, b"", b"")
            config = {**release.inputs(env), "mode": "developer-id"}
            messages = io.StringIO()
            with patch.object(release, "APP", app), patch.object(release, "OUTPUT", output), patch.object(release.apple_signing, "unlock_file"), patch.object(release, "import_p12"), patch.object(release.subprocess, "run", side_effect=certificate_verification), patch.object(release, "inventory", return_value=native), patch.object(release, "signature_check") as check, patch.object(release, "run", side_effect=command), contextlib.redirect_stdout(messages):
                release.sign(config, env, private)
            manifest = json.loads((output / "release-manifest.json").read_text())
            self.assertEqual(manifest["nativeSignInWithApple"], apple_signin)
            self.assertEqual("com.apple.developer.applesignin" in manifest["entitlements"]["app"], apple_signin)
            self.assertEqual("com.apple.developer.applesignin" in plistlib.loads((private / "app-entitlements.plist").read_bytes()), apple_signin)
            self.assertEqual("::warning::Native Sign in with Apple is disabled" in messages.getvalue(), not apple_signin)
            signs = [args for args in calls if args[0] == "codesign" and "--sign" in args]
            self.assertEqual([args[-1] for args in signs], [str(app / target) for target, _, _ in release.signing_plan(native)] + [str(app), str(output / "Swarm-macOS.dmg")])
            verification = next(i for i, args in enumerate(calls) if args[:2] == ("security", "verify-cert"))
            first_sign = next(i for i, args in enumerate(calls) if args[0] == "codesign")
            self.assertLess(verification, first_sign)
            self.assertTrue(all("--keychain" in args for args in signs))
            self.assertTrue(all("--deep" not in args and "--timestamp" in args for args in signs))
            self.assertTrue(all("runtime" in args for args in signs[:-1]))
            self.assertEqual(check.call_count, len(native))
            targets = [args[-1] for args in signs]
            framework = str(app / "Contents/Frameworks/Sparkle.framework")
            for name in ("Autoupdate", "Updater.app", "XPCServices/Downloader.xpc", "XPCServices/Installer.xpc"):
                self.assertLess(targets.index(str(app / release.SPARKLE / name)), targets.index(framework))
            self.assertLess(targets.index(framework), targets.index(str(app)))
            downloader = str(app / release.SPARKLE / "XPCServices/Downloader.xpc")
            self.assertIn(unittest.mock.call(Path(downloader), release.DOWNLOADER_ENTITLEMENTS, True, ["arm64"]), check.call_args_list)
            staple = next(i for i, args in enumerate(calls) if args[:3] == ("xcrun", "stapler", "staple"))
            final_zip = max(i for i, args in enumerate(calls) if args[0] == "ditto" and "-c" in args)
            gatekeeper = next(i for i, args in enumerate(calls) if args[0] == "spctl")
            self.assertLess(staple, gatekeeper)
            self.assertLess(gatekeeper, final_zip)
            self.assertEqual(config["notarization"]["status"], "Accepted")
            self.assertEqual(config["dmg_notarization"]["status"], "Accepted")
            dmg_submit = next(i for i, args in enumerate(calls) if args[:4] == ("xcrun", "notarytool", "submit", str(output / "Swarm-macOS.dmg")))
            dmg_sign = next(i for i, args in enumerate(calls) if args[0] == "codesign" and "--sign" in args and args[-1].endswith(".dmg"))
            dmg_staple = next(i for i, args in enumerate(calls) if args[:4] == ("xcrun", "stapler", "staple", str(output / "Swarm-macOS.dmg")))
            self.assertLess(dmg_sign, dmg_submit)
            self.assertLess(dmg_submit, dmg_staple)
            self.assertTrue((output / "Swarm-macOS.zip").exists())
            # Unaccepted notarization must stop before staple/final ZIP.
            release.apple_signing.restore(private, run=lambda *args: b"")
            calls.clear()
            def rejected(*args, **kwargs):
                result = command(*args, **kwargs)
                if tuple(args[:3]) == ("xcrun", "notarytool", "submit"):
                    return b'{"status":"In Progress","id":"12345678-1234-1234-1234-123456789abc"}'
                return result
            with patch.object(release, "APP", app), patch.object(release, "OUTPUT", output), patch.object(release.apple_signing, "unlock_file"), patch.object(release, "import_p12"), patch.object(release.subprocess, "run", side_effect=certificate_verification), patch.object(release, "inventory", return_value=native), patch.object(release, "signature_check"), patch.object(release, "run", side_effect=rejected), self.assertRaisesRegex(ValueError, "not Accepted"):
                release.sign(config, env, private)
            self.assertFalse(any(args[:3] == ("xcrun", "stapler", "staple") for args in calls))

    def test_failure_removes_stale_output_and_private_material(self):
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            app, output = folder / "Swarm.app", folder / "output"
            (app / "Contents").mkdir(parents=True)
            (app / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": release.BUNDLE}))
            output.mkdir()
            (output / "old-release.zip").write_text("must not survive")
            fixture = ReleasePolicyTests()
            fixture.setUp()
            env = {**fixture.env, "RELEASE_DRY_RUN": "true", "RUNNER_TEMP": str(folder), "GITHUB_RUN_ID": "1234", "GITHUB_RUN_ATTEMPT": "1"}
            def failure(config, unused_env, private):
                self.assertFalse((output / "old-release.zip").exists())
                (private / "AuthKey.p8").write_text("synthetic")
                (private / "signing-synthetic.keychain-db").write_text("synthetic")
                (output / "partial.zip").write_text("must not survive")
                raise ValueError("synthetic signing failure")
            with patch.dict(release.os.environ, env, clear=True), patch.object(release.sys, "argv", ["release.py", "sign"]), patch.object(release.sys, "platform", "darwin"), patch.object(release, "APP", app), patch.object(release, "OUTPUT", output), patch.object(release, "verify_ref", return_value="a" * 40), patch.object(release, "run", return_value=b""), patch.object(release.signal, "signal"), patch.object(release, "sign", side_effect=failure), self.assertRaisesRegex(ValueError, "synthetic signing failure"):
                release.main()
            self.assertFalse(output.exists())
            self.assertFalse((folder / "swarm-signing-1234-1").exists())


class CredentialBoundaryTests(unittest.TestCase):
    def test_subprocess_environment_strips_all_signing_credentials(self):
        import sys
        with patch.dict(release.os.environ, {name: "synthetic-private-value" for name in release.SECRET_NAMES}):
            observed = json.loads(release.run(sys.executable, "-c", "import os,json; print(json.dumps(dict(os.environ)))"))
        self.assertTrue(all(name not in observed for name in release.SECRET_NAMES))

    def test_keychain_deletion_failure_still_removes_every_private_file(self):
        with tempfile.TemporaryDirectory() as folder:
            private = Path(folder) / "private"
            private.mkdir()
            for name in ("signing-synthetic.keychain-db", "identity.p12", "AuthKey.p8", "distribution.provisionprofile"):
                (private / name).write_text("synthetic")
            (private / "keychain-state.json").write_text(json.dumps({"keychain": str(private / "signing-synthetic.keychain-db"), "search_list": []}))
            with patch.object(release, "run", side_effect=ValueError("security failed")), self.assertRaisesRegex(ValueError, "security failed"):
                release.cleanup(private)
            self.assertFalse(private.exists())

    def test_runtime_smoke_refuses_credentialed_environment(self):
        with patch.dict(release.os.environ, {"APPLE_ASC_PRIVATE_KEY": "synthetic"}), self.assertRaisesRegex(ValueError, "credential-free"):
            release.smoke()


if __name__ == "__main__":
    unittest.main()
