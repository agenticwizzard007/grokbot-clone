#!/usr/bin/env python3
"""Verify provenance, preserve immutable releases, then refresh mac-latest."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET

from appcast import REPO_URL, SPARKLE_NS


def verify(directory, tag, sha):
    manifest = json.loads((directory / "release-manifest.json").read_text())
    signed = manifest.get("mode") == "developer-id"
    if (manifest.get("mode") not in ("developer-id", "unsigned") or manifest.get("sha") != sha or manifest.get("tag") != tag
        or manifest.get("verification") != {"stapler": "passed" if signed else "not-run", "gatekeeper": "passed" if signed else "not-run", "codesign": "passed"}):
        raise ValueError("Artifact is not a verified release for this source/tag")
    if signed and any(manifest.get(key, {}).get("status") != "Accepted" for key in ("notarization", "dmg_notarization")):
        raise ValueError("App and DMG must both be notarized")
    smoke = manifest.get("runtime_smoke")
    arch = manifest.get("architectures")
    if arch not in ("arm64", "x64", "universal") or not (smoke in ("arm64", "x64") and arch in (smoke, "universal")
        or arch != "universal" and smoke == "not-run: runner architecture differs"):
        raise ValueError("Missing runtime smoke result")
    if (not re.fullmatch(r"mac-v[0-9]+\.[0-9]+\.[0-9]+-[1-9][0-9]*", tag) or not re.fullmatch(r"[a-f0-9]{40}", sha)
        or tag != f"mac-v{manifest.get('version')}-{manifest.get('build')}"):
        raise ValueError("Invalid tag/SHA/version/build")
    expected = {"Swarm-macOS.zip", "Swarm-macOS.dmg", "release-manifest.json"}
    if signed:
        expected.add("appcast.xml")
    if (manifest.get("archive") != "Swarm-macOS.zip" or manifest.get("dmg") != "Swarm-macOS.dmg"
        or {p.name for p in directory.iterdir()} != expected | {"SHA256SUMS"}):
        raise ValueError("Unexpected release assets")
    sums = {}
    for line in (directory / "SHA256SUMS").read_text().splitlines():
        digest, name = line.split("  ", 1)
        if name in sums or name not in expected or not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise ValueError("Invalid checksum entry")
        sums[name] = digest
    if set(sums) != expected:
        raise ValueError("Incomplete checksums")
    for name, digest in sums.items():
        path = directory / name
        if path.is_symlink() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError("Release asset checksum mismatch")
    if signed:
        items = ET.parse(directory / "appcast.xml").findall("./channel/item")
        if len(items) != 1:
            raise ValueError("Appcast must contain exactly one item")
        item = items[0]
        enclosure = item.find("enclosure")
        import base64
        if (enclosure is None or enclosure.get("url") != REPO_URL + "/releases/download/" + tag + "/Swarm-macOS.zip"
            or enclosure.get("length") != str((directory / "Swarm-macOS.zip").stat().st_size)
            or len(base64.b64decode(enclosure.get("{" + SPARKLE_NS + "}edSignature", ""), validate=True)) != 64
            or any(item.findtext("{" + SPARKLE_NS + "}" + key) != value for key, value in (
                ("version", manifest["build"]), ("shortVersionString", manifest["version"]), ("minimumSystemVersion", "14.0")))):
            raise ValueError("Appcast does not identify the immutable release")
    return manifest, sorted(expected | {"SHA256SUMS"})


def check_increasing_build(manifest, latest):
    if latest is None:
        return
    # Also understands mac-build.yml's previous title for the initial migration.
    match = re.search(r"\(([0-9]+)\)", latest["name"])
    if match is None or int(manifest["build"]) <= int(match[1]):
        raise ValueError("Build must exceed mac-latest. Increase build_number_offset (and MAC_BUILD_NUMBER_OFFSET for future pushes).")


def gh(*args):
    return subprocess.check_output(["gh", *args], text=True)


def latest_release(repo):
    result = subprocess.run(["gh", "api", f"repos/{repo}/releases/tags/mac-latest"], capture_output=True, text=True)
    if result.returncode == 0:
        return json.loads(result.stdout)
    if "HTTP 404" in result.stderr:
        return None
    raise ValueError("Cannot inspect mac-latest; publication stopped")


def main():
    directory = Path(sys.argv[1])
    tag, sha = os.environ["RELEASE_TAG"], os.environ["RELEASE_SHA"]
    manifest, files = verify(directory, tag, sha)
    repo = os.environ["GITHUB_REPOSITORY"]
    subprocess.run(["git", "merge-base", "--is-ancestor", sha, "origin/main"], check=True)
    latest = latest_release(repo)
    check_increasing_build(manifest, latest)
    # Never retarget a version tag, even if it currently has no GitHub release.
    tag_ref = subprocess.run(["git", "show-ref", "--verify", "--quiet", "refs/tags/" + tag])
    if tag_ref.returncode == 0:
        actual = subprocess.check_output(["git", "rev-parse", "refs/tags/" + tag + "^{commit}"], text=True).strip()
        if actual != sha:
            raise ValueError("Immutable version tag identifies different source")
    signed = manifest["mode"] == "developer-id"
    notes = directory.parent / "mac-release-notes.md"
    installation = (
        "Developer ID signed, notarized and stapled. Open the DMG and move Swarm to Applications. "
        "Future signed updates arrive through Sparkle. You can also choose Check for Updates... in the Swarm menu. "
        "macOS permissions still require your initial approval. The stable signing identity preserves permissions across updates."
        if signed else
        "Unsigned fallback (ad-hoc signed). Open the DMG and move Swarm to Applications. "
        "Control-click Swarm and choose Open. On macOS 15 or later, use System Settings > Privacy & Security > Open Anyway. "
        "Automatic updates and Sign in with Apple are unavailable in this build. macOS may ask for permissions again after an update."
    )
    notes.write_text(f"Swarm {manifest['version']} ({manifest['build']}) for macOS 14 or later.\n\n"
                     f"Architectures: {manifest['architectures']}.\n\n{installation}\n\n"
                     "[Download Swarm-macOS.dmg](" + REPO_URL + "/releases/download/mac-latest/Swarm-macOS.dmg). "
                     "See SHA256SUMS and release-manifest.json for verification.\n\n" + f"Source: {sha}\n\n"
                     + f"<!-- swarm-mac-build-offset: {max(0, int(manifest['build']) - manifest['run_number'])}; run: {manifest['run_number']} -->\n")
    title = f"Swarm for Mac {manifest['version']} ({manifest['build']})" + ("" if signed else ", unsigned fallback")
    # Create immutable version first. Existing releases fail rather than replacing assets.
    gh("release", "create", tag, "--repo", repo, "--target", sha, "--draft", "--latest=false", "--title", title,
       "--notes-file", str(notes), *(["--prerelease"] if not signed else []), *[str(directory / name) for name in files])
    gh("release", "edit", tag, "--repo", repo, "--draft=false", "--latest=false")
    if latest is None:
        gh("release", "create", "mac-latest", "--repo", repo, "--target", sha, "--prerelease", "--latest=false",
           "--title", title, "--notes-file", str(notes), *[str(directory / name) for name in files])
    else:
        # Remove stale appcasts BEFORE publishing an unsigned fallback.
        for asset in latest["assets"]:
            if asset["name"] not in files:
                gh("release", "delete-asset", "mac-latest", asset["name"], "--repo", repo, "--yes")
        # Publish the new feed last, after the immutable download exists.
        for name in sorted(files, key=lambda name: name == "appcast.xml"):
            gh("release", "upload", "mac-latest", str(directory / name), "--repo", repo, "--clobber")
        gh("api", "--method", "PATCH", f"repos/{repo}/git/refs/tags/mac-latest", "-f", "sha=" + sha, "-F", "force=true")
        gh("release", "edit", "mac-latest", "--repo", repo, "--title", title, "--notes-file", str(notes), "--prerelease", "--latest=false")
    print("Published " + tag + " and refreshed mac-latest (" + manifest["mode"] + ").")


if __name__ == "__main__":
    main()
