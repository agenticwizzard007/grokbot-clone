#!/usr/bin/env python3
"""Record the resolved native voice package pins inside each built app."""
import json
import hashlib
import os
from pathlib import Path
import re
import sys


def record(environment):
    # Older Xcode releases ignore project package traits. Fail the build before
    # an app using FluidAudio's default TTS graph could be distributed.
    xcode = int(environment.get("XCODE_VERSION_ACTUAL", "0"))
    if xcode < 2640:
        raise ValueError("Native voice requires Xcode 26.4 or later for package traits")
    project = Path(environment["PROJECT_FILE_PATH"])
    project_bytes = (project / "project.pbxproj").read_bytes()
    objects = re.findall(r"^\t\t[A-F0-9]{24} /\*[^\n]*\*/ = \{(.*?)^\t\t\};", project_bytes.decode(), re.S | re.M)
    package = next((block for block in objects if "isa = XCRemoteSwiftPackageReference;" in block and "github.com/FluidInference/FluidAudio" in block), "")
    if not re.search(r"traits = \(\s*\);", package) or "version = 0.18.5;" not in package or "kind = exactVersion;" not in package:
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
