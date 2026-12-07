import importlib.util
import json
from pathlib import Path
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

    def test_records_actual_resolved_pins(self):
        provenance.record(self.env)
        result = json.loads((self.app / "SwarmVoicePackages.json").read_text())
        self.assertEqual(result["pins"], self.pins)
        self.assertEqual(result["fluidAudioTraits"], [])
        self.assertEqual(len(result["projectSHA256"]), 64)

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
