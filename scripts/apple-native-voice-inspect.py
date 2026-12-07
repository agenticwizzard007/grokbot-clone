#!/usr/bin/env python3
"""Inspect an extracted archive app and its recorded package resolution."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys


def inspect(app):
    app = app.resolve()
    resources = app / "Contents/Resources" if (app / "Contents").is_dir() else app
    provenance = json.loads((resources / "SwarmVoicePackages.json").read_text())
    if provenance["xcodeVersion"] < 2640 or provenance["fluidAudioTraits"] != []:
        raise ValueError("App was not built with ASR only package traits")
    pins = provenance["pins"]
    if any(pin["identity"] not in {"fluidaudio", "sparkle"} for pin in pins):
        raise ValueError("Unexpected resolved package")
    fluid = next(pin for pin in pins if pin["identity"] == "fluidaudio")
    if fluid["state"]["version"] != "0.18.5":
        raise ValueError("Unexpected FluidAudio version")
    findings = []
    binaries = []
    count = 0
    magic = {b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca", b"\xca\xfe\xba\xbf"}
    for path in sorted(app.rglob("*")):
        relative = path.relative_to(app).as_posix()
        if not path.resolve().is_relative_to(app):
            findings.append(relative + ": escaping symlink")
            continue
        if re.search(r"espeak|luxtts|g2p|lexicon", path.name, re.I) or path.suffix.lower() in {".mlmodelc", ".mlmodel", ".mlpackage", ".onnx", ".safetensors"}:
            findings.append(relative + ": prohibited voice resource or bundled model")
        if not path.is_file() or path.is_symlink():
            continue
        count += 1
        with path.open("rb") as source:
            header = source.read(4)
        if header not in magic:
            continue
        binary = path.read_bytes()
        # Match runtime implementations, not the Apache licensed model registry's
        # unused repository names. Source graph review is also required.
        for marker in [b"espeak_Initialize", b"espeak_ng_Initialize", b"LuxTtsG2p", b"LuxTtsG2P", b"LuxTtsG2pResources"]:
            if marker in binary:
                findings.append(relative + ": prohibited linked implementation " + marker.decode())
        binaries.append({"path": relative, "sha256": hashlib.sha256(binary).hexdigest()})
    if findings:
        raise ValueError("\n".join(findings))
    if not binaries:
        raise ValueError("No Mach-O binaries found in app")
    return {"result": "passed", "filesInspected": count, "binaries": binaries, "provenance": provenance, "prohibitedResources": [], "bundledModels": []}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("app", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(inspect(args.app), indent=2))
    except (OSError, ValueError, KeyError, StopIteration) as error:
        print(f"Voice bundle inspection failed: {error}", file=sys.stderr)
        sys.exit(1)
