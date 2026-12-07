#!/usr/bin/env python3
"""Sign only a notarized ZIP. Never forward sign_update output on failure."""
import base64
import json
import os
from pathlib import Path
import plistlib
import re
import sys
import xml.etree.ElementTree as ET

from release import OUTPUT, ROOT, require, run, write_manifest

SPARKLE_NS = "http://www.andymatuschak.org/xml-namespaces/sparkle"
REPO_URL = "https://github.com/agenticwizzard007/grokbot-clone"


def render(config, length, signature):
    require(len(base64.b64decode(signature, validate=True)) == 64, "Invalid Sparkle signature")
    ET.register_namespace("sparkle", SPARKLE_NS)
    rss = ET.Element("rss", version="2.0")
    channel = ET.SubElement(rss, "channel")
    ET.SubElement(channel, "title").text = "Swarm for Mac"
    ET.SubElement(channel, "link").text = REPO_URL + "/releases/tag/mac-latest"
    item = ET.SubElement(channel, "item")
    ET.SubElement(item, "title").text = f"Swarm {config['version']} ({config['build']})"
    for name, value in (("version", config["build"]), ("shortVersionString", config["version"]),
                        ("minimumSystemVersion", "14.0"), ("releaseNotesLink", REPO_URL + "/releases/tag/" + config["tag"])):
        ET.SubElement(item, "{" + SPARKLE_NS + "}" + name).text = value
    ET.SubElement(item, "enclosure", {
        "url": REPO_URL + "/releases/download/" + config["tag"] + "/" + config["archive"],
        "length": str(length), "type": "application/octet-stream",
        "{" + SPARKLE_NS + "}edSignature": signature,
    })
    ET.indent(rss)
    return ET.tostring(rss, encoding="utf-8", xml_declaration=True) + b"\n"


def main():
    config = json.loads((OUTPUT / "release-manifest.json").read_text())
    require(config["mode"] == "developer-id" and config["notarization"]["status"] == "Accepted"
            and config["dmg_notarization"]["status"] == "Accepted", "Appcast requires notarized app and DMG")
    key = Path(os.environ.get("APPLE_RUN_TEMP") or os.environ["RUNNER_TEMP"]) / "sparkle-private-key.txt"
    try:
        secret = os.environ["SPARKLE_ED_PRIVATE_KEY"].strip()
        require(len(base64.b64decode(secret, validate=True)) == 32, "SPARKLE_ED_PRIVATE_KEY must contain a base64 32-byte seed")
        fd = os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as handle:
            handle.write(secret)
        # CryptoKit derives the public key from the seed without exporting private material.
        public = run("swift", ROOT / "scripts/mac-release/sparkle-public-key.swift", key).decode().strip()
        expected = plistlib.loads((ROOT / "apple/Configuration/macOS-Info.plist").read_bytes())["SUPublicEDKey"]
        require(public == expected, "SPARKLE_ED_PRIVATE_KEY does not match SUPublicEDKey")
        tool = Path(sys.argv[1]) / "bin/sign_update"
        archive = OUTPUT / config["archive"]
        receipt = run(tool, "--ed-key-file", key, archive).decode()
        match = re.fullmatch(r'\s*sparkle:edSignature="([A-Za-z0-9+/=]+)" length="([0-9]+)"\s*', receipt)
        require(match and int(match[2]) == archive.stat().st_size, "Invalid Sparkle signing receipt")
        run(tool, "--ed-key-file", key, "--verify", archive, match[1])
        (OUTPUT / "appcast.xml").write_bytes(render(config, archive.stat().st_size, match[1]))
        write_manifest(config)
    finally:
        key.unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Upstream sign_update may echo invalid private keys; never print its output or exceptions.
        print("::error::Sparkle signing or public-key verification failed; no appcast published.", file=sys.stderr)
        sys.exit(1)
