import importlib.util
import json
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
import sys

sys.dont_write_bytecode = True

spec = importlib.util.spec_from_file_location("provenance", Path(__file__).resolve().parents[1] / "scripts/apple-native-voice-provenance.py")
provenance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(provenance)
inspection_spec = importlib.util.spec_from_file_location("inspection", Path(__file__).resolve().parents[1] / "scripts/apple-native-voice-inspect.py")
inspection = importlib.util.module_from_spec(inspection_spec)
inspection_spec.loader.exec_module(inspection)


class NativeVoiceProvenanceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.project = self.root / "Swarm.xcodeproj"
        self.resolved = self.project / "project.xcworkspace/xcshareddata/swiftpm/Package.resolved"
        self.resolved.parent.mkdir(parents=True)
        self.pbx = self.project / "project.pbxproj"
        self.pbx.write_text('''\t\tAAAAAAAAAAAAAAAAAAAAAAAA /* FluidAudio */ = {
            isa = XCRemoteSwiftPackageReference;
            repositoryURL = "https://github.com/FluidInference/FluidAudio";
            requirement = { kind = exactVersion; version = 0.18.5; };
            traits = ();
\t\t};''')
        self.pins = [{"identity": "fluidaudio", "location": "https://github.com/FluidInference/FluidAudio", "state": {"version": "0.18.5", "revision": "a" * 40}}]
        self.resolved.write_text(json.dumps({"pins": self.pins}))
        self.app = self.root / "Swarm.app"
        self.app.mkdir()
        self.env = {"XCODE_VERSION_ACTUAL": "2720", "PROJECT_FILE_PATH": str(self.project), "TARGET_BUILD_DIR": str(self.root), "UNLOCALIZED_RESOURCES_FOLDER_PATH": "Swarm.app"}

    def package_project(self):
        return {"objects": {"fluid": {
            "isa": "XCRemoteSwiftPackageReference",
            "repositoryURL": "https://github.com/FluidInference/FluidAudio",
            "requirement": {"kind": "exactVersion", "version": "0.18.5"},
            "traits": [],
        }}}

    def test_records_xml_and_binary_projects_with_explicit_empty_traits(self):
        for fmt in [plistlib.FMT_XML, plistlib.FMT_BINARY]:
            with self.subTest(format=fmt):
                self.pbx.write_bytes(plistlib.dumps(self.package_project(), fmt=fmt))
                provenance.record(self.env)
                result = json.loads((self.app / "SwarmVoicePackages.json").read_text())
                self.assertEqual(result["fluidAudioTraits"], [])
                self.assertEqual(result["pins"], self.pins)

    def test_structured_projects_reject_missing_nonempty_or_wrong_type_traits(self):
        for fmt in [plistlib.FMT_XML, plistlib.FMT_BINARY]:
            for traits in [None, ["TTS"], ["default"], ["NemoTextProcessing"], "", {}, False]:
                with self.subTest(format=fmt, traits=traits):
                    project = self.package_project()
                    if traits is None:
                        del project["objects"]["fluid"]["traits"]
                    else:
                        project["objects"]["fluid"]["traits"] = traits
                    self.pbx.write_bytes(plistlib.dumps(project, fmt=fmt))
                    with self.assertRaises(ValueError):
                        provenance.record(self.env)

    def test_structured_projects_reject_wrong_package_pin_or_duplicate_reference(self):
        for change in [{"requirement": {"kind": "upToNextMajorVersion", "minimumVersion": "0.18.5"}},
                       {"requirement": {"kind": "exactVersion", "version": "0.18.6"}},
                       {"repositoryURL": "https://example.invalid/FluidAudio"},
                       {"isa": "PBXFileReference"}]:
            project = self.package_project()
            project["objects"]["fluid"].update(change)
            self.pbx.write_bytes(plistlib.dumps(project))
            with self.assertRaises(ValueError):
                provenance.record(self.env)
        project = self.package_project()
        project["objects"]["duplicate"] = project["objects"]["fluid"].copy()
        self.pbx.write_bytes(plistlib.dumps(project))
        with self.assertRaises(ValueError):
            provenance.record(self.env)

    def test_manual_signing_project_preparation_preserves_the_voice_gate(self):
        # Exercise the production pure configuration step and the exact XML writer
        # used by bootstrap, without touching a keychain, profile, secret or API.
        script = '''
import fs from 'node:fs';
import { configureTargets, targetGraph } from './scripts/apple-signing-bootstrap.mjs';
const project = JSON.parse(fs.readFileSync(0, 'utf8'));
const targets = targetGraph(project, 'FixtureApp').map(t => ({ ...t, bundle: 'invalid.fixture.voice' }));
configureTargets(project, targets, { 'invalid.fixture.voice': { name: 'fixture profile' } },
    'fixture identity', 'FIXTURE000', '/fixture/unused.keychain-db');
process.stdout.write(JSON.stringify(project));
'''
        project = self.package_project()
        project.update(rootObject="project")
        project["objects"].update({
            "project": {"attributes": {"TargetAttributes": {"app": {"ProvisioningStyle": "Automatic"}}}},
            "app": {"isa": "PBXNativeTarget", "name": "FixtureApp", "productType": "com.apple.product-type.application", "buildConfigurationList": "configs"},
            "configs": {"buildConfigurations": ["release"]},
            "release": {"buildSettings": {}},
        })
        result = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps(project),
                                text=True, capture_output=True, check=True, cwd=Path(__file__).resolve().parents[1])
        prepared = json.loads(result.stdout)
        self.assertEqual(prepared["objects"]["release"]["buildSettings"]["CODE_SIGN_STYLE"], "Manual")
        self.assertEqual(prepared["objects"]["fluid"], project["objects"]["fluid"])
        self.pbx.write_bytes(plistlib.dumps(prepared))
        provenance.record(self.env)
        result = json.loads((self.app / "SwarmVoicePackages.json").read_text())
        self.assertEqual(result["fluidAudioTraits"], [])

    def test_records_actual_resolved_pins(self):
        provenance.record(self.env)
        result = json.loads((self.app / "SwarmVoicePackages.json").read_text())
        self.assertEqual(result["pins"], self.pins)
        self.assertEqual(result["fluidAudioTraits"], [])
        self.assertEqual(len(result["projectSHA256"]), 64)

    @unittest.skipUnless(sys.platform == "darwin", "The real project conversion requires Apple's plutil")
    def test_committed_project_survives_signed_preparation_as_xml(self):
        root = Path(__file__).resolve().parents[1]
        committed = subprocess.run(["git", "show", "HEAD:apple/Swarm.xcodeproj/project.pbxproj"],
                                   cwd=root, capture_output=True, check=True).stdout
        self.pbx.write_bytes(committed)
        converted = subprocess.run(["/usr/bin/plutil", "-convert", "json", "-o", "-", str(self.pbx)],
                                   capture_output=True, check=True)
        original = json.loads(converted.stdout)
        packages = lambda project: {key: obj for key, obj in project["objects"].items()
                                    if obj.get("isa") == "XCRemoteSwiftPackageReference"}
        # Use bootstrap's pure production configuration and exact XML serialization.
        # No keychain, real profile, signing operation or network access is involved.
        script = '''
import fs from 'node:fs';
import { configureTargets, targetGraph } from './scripts/apple-signing-bootstrap.mjs';
const project = JSON.parse(fs.readFileSync(0, 'utf8'));
const targets = targetGraph(project, process.argv[1]).map(t => ({ ...t, bundle: 'invalid.fixture.voice' }));
configureTargets(project, targets, { 'invalid.fixture.voice': { name: 'fixture profile' } },
    'fixture identity', 'FIXTURE000', '/fixture/unused.keychain-db');
process.stdout.write(JSON.stringify(project));
'''
        for target in ["Swarm-iOS", "Swarm-macOS"]:
            with self.subTest(target=target):
                result = subprocess.run(["node", "--input-type=module", "-e", script, target],
                                        input=json.dumps(original), cwd=root, text=True,
                                        capture_output=True, check=True)
                prepared = json.loads(result.stdout)
                self.assertEqual(packages(prepared), packages(original))
                self.assertTrue(any(obj.get("buildSettings", {}).get("CODE_SIGN_STYLE") == "Manual"
                                    for obj in prepared["objects"].values()))
                self.pbx.write_bytes(plistlib.dumps(prepared))
                self.assertTrue(self.pbx.read_bytes().startswith(b"<?xml"))
                provenance.record(self.env)
                recorded = json.loads((self.app / "SwarmVoicePackages.json").read_text())
                self.assertEqual(recorded["fluidAudioTraits"], [])
                self.assertEqual(recorded["pins"], self.pins)

    def test_rejects_xcode_without_project_traits(self):
        self.env["XCODE_VERSION_ACTUAL"] = "2630"
        with self.assertRaises(ValueError):
            provenance.record(self.env)

    def test_rejects_default_or_tts_traits(self):
        original = self.pbx.read_text()
        for replacement in ["", "traits = (TTS);"]:
            self.pbx.write_text(original.replace("traits = ();", replacement))
            with self.assertRaises(ValueError):
                provenance.record(self.env)

    def test_rejects_unreviewed_resolution(self):
        for pins in [[], [{"identity": "espeak", "state": {"version": "1.0"}}], [{"identity": "fluidaudio", "state": {"version": "0.19.0"}}]]:
            self.resolved.write_text(json.dumps({"pins": pins}))
            with self.assertRaises(ValueError):
                provenance.record(self.env)

    def test_inspection_reads_the_built_app_provenance(self):
        provenance.record(self.env)
        (self.app / "Swarm").write_bytes(b"\xcf\xfa\xed\xfe" + b"fixture")
        result = inspection.inspect(self.app)
        self.assertEqual(result["result"], "passed")
        self.assertEqual(result["provenance"]["pins"], self.pins)

    def test_inspection_rejects_model_and_dictionary_resources(self):
        provenance.record(self.env)
        (self.app / "Swarm").write_bytes(b"\xcf\xfa\xed\xfe" + b"fixture")
        for name in ["LuxTtsG2pResources.bundle", "en_lexicon.json", "Encoder.mlmodelc", "espeak-ng.dylib"]:
            path = self.app / name
            path.write_text("unexpected resource")
            with self.assertRaises(ValueError):
                inspection.inspect(self.app)
            path.unlink()

    def test_inspection_rejects_a_linked_voice_implementation(self):
        provenance.record(self.env)
        (self.app / "Swarm").write_bytes(b"\xcf\xfa\xed\xfe" + b"_espeak_Initialize")
        with self.assertRaises(ValueError):
            inspection.inspect(self.app)


if __name__ == "__main__":
    unittest.main()
