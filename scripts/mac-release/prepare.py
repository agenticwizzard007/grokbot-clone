#!/usr/bin/env python3
"""Resolve push versions and manual overrides before any signing credentials load."""
import os
from pathlib import Path
import re
from release import ROOT, require
from publish import latest_release, check_increasing_build


def build_number(env, latest=None):
    offset = str(env.get("RELEASE_BUILD_OFFSET") or "0")
    require(re.fullmatch(r"[0-9]+", offset), "Build offset must be a nonnegative integer")
    run = int(env["GITHUB_RUN_NUMBER"])
    effective_offset = int(offset)
    if latest:
        prior = re.search(r"\(([0-9]+)\)", latest["name"])
        require(prior, "Cannot determine the previous Mac build number")
        marker = re.search(r"<!-- swarm-mac-build-offset: ([0-9]+); run: ([0-9]+) -->", latest.get("body") or "")
        if marker:
            require(run > int(marker[2]), "Stale or repeated release run; start a new workflow run")
            effective_offset = max(effective_offset, int(marker[1]))
        else:
            # Initial migration from mac-build.yml has a different run counter.
            effective_offset = max(effective_offset, int(prior[1]) + 1 - run)
    build = env.get("RELEASE_BUILD") or str(run + effective_offset)
    require(re.fullmatch(r"[1-9][0-9]{0,8}", build), "Build must be a positive integer (up to 9 digits)")
    check_increasing_build({"build": build}, latest)
    return build


def main():
    env = os.environ
    spec = (ROOT / "apple/project.yml").read_text()
    version = re.search(r"^\s+MARKETING_VERSION:\s*['\"]?([0-9]+\.[0-9]+\.[0-9]+)", spec, re.M)
    require(version, "MARKETING_VERSION missing from apple/project.yml")
    latest = latest_release(env["GITHUB_REPOSITORY"]) if env.get("RELEASE_DRY_RUN") == "false" else None
    values = {"RELEASE_VERSION": env.get("RELEASE_VERSION") or version[1], "RELEASE_BUILD": build_number(env, latest)}
    with Path(env["GITHUB_ENV"]).open("a") as output:
        for key, value in values.items():
            require(re.fullmatch(r"[0-9.]+", value), "Invalid version/build input")
            output.write(f"{key}={value}\n")


if __name__ == "__main__":
    main()
