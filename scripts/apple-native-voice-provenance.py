#!/usr/bin/env python3
"""Record the resolved native voice package pins inside each built app."""
import json
import hashlib
import os
from pathlib import Path
import plistlib
import re
import sys
from xml.parsers.expat import ExpatError


def has_asr_only_package(project_bytes):
    # Manual TestFlight preparation writes the project with plistlib.dumps.
    # Read its XML (or binary plist) structurally; XcodeGen emits OpenStep text.
    if project_bytes.lstrip().startswith(b"<") or project_bytes.startswith(b"bplist00"):
        try:
            project = plistlib.loads(project_bytes)
        except (plistlib.InvalidFileException, ExpatError) as error:
            raise ValueError("Invalid Xcode project plist") from error
        objects = project.get("objects", {}) if isinstance(project, dict) else {}
        if not isinstance(objects, dict):
            return False
        packages = [obj for obj in objects.values() if isinstance(obj, dict)
                    and obj.get("isa") == "XCRemoteSwiftPackageReference"
                    and obj.get("repositoryURL") in ("https://github.com/FluidInference/FluidAudio", "https://github.com/FluidInference/FluidAudio.git")]
        return (len(packages) == 1 and packages[0].get("traits") == []
                and packages[0].get("requirement") == {"kind": "exactVersion", "version": "0.18.5"})
    objects = re.findall(r"^\t\t[A-F0-9]{24} /\*[^\n]*\*/ = \{(.*?)^\t\t\};", project_bytes.decode(), re.S | re.M)
    packages = [block for block in objects if "isa = XCRemoteSwiftPackageReference;" in block and "github.com/FluidInference/FluidAudio" in block]
    return (len(packages) == 1 and re.search(r"traits = \(\s*\);", packages[0]) is not None
            and "version = 0.18.5;" in packages[0] and "kind = exactVersion;" in packages[0])


def record(environment):
    # Older Xcode releases ignore project package traits. Fail the build before
    # an app using FluidAudio's default TTS graph could be distributed.
    xcode = int(environment.get("XCODE_VERSION_ACTUAL", "0"))
    if xcode < 2640:
        raise ValueError("Native voice requires Xcode 26.4 or later for package traits")
    project = Path(environment["PROJECT_FILE_PATH"])
    project_bytes = (project / "project.pbxproj").read_bytes()
    if not has_asr_only_package(project_bytes):
        raise ValueError("FluidAudio must be pinned to 0.18.5 with an explicit empty traits list")
    resolved = json.loads((project / "project.xcworkspace/xcshareddata/swiftpm/Package.resolved").read_text())
    pins = resolved["pins"]
    if any(pin["identity"] not in {"fluidaudio", "sparkle"} for pin in pins):
        raise ValueError("Unexpected package in the native voice dependency resolution")
    fluid = next((pin for pin in pins if pin["identity"] == "fluidaudio"), {})
    if fluid.get("state", {}).get("version") != "0.18.5":
        raise ValueError("Resolved FluidAudio version does not match the reviewed release")
    if fluid.get("location", "").removesuffix(".git") != "https://github.com/FluidInference/FluidAudio":
        raise ValueError("Unexpected FluidAudio source location")
    output = Path(environment["TARGET_BUILD_DIR"]) / environment["UNLOCALIZED_RESOURCES_FOLDER_PATH"] / "SwarmVoicePackages.json"
    output.write_text(json.dumps({"schemaVersion": 1, "xcodeVersion": xcode, "projectSHA256": hashlib.sha256(project_bytes).hexdigest(), "fluidAudioTraits": [], "pins": pins}, indent=2) + "\n")


if __name__ == "__main__":
    try:
        record(os.environ)
    except (OSError, ValueError, KeyError) as error:
        print(f"error: Native voice package provenance failed: {error}", file=sys.stderr)
        sys.exit(1)
