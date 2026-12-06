#!/usr/bin/env bash
# Regenerates apple/Swarm.xcodeproj from apple/project.yml with a pinned XcodeGen,
# so CI and local checkouts produce byte-identical projects.
#
#   scripts/apple-xcodegen.sh           regenerate in place
#   scripts/apple-xcodegen.sh --check   regenerate, then fail if the committed project differs
#
# Downloads the pinned release from GitHub into ~/.cache when the installed xcodegen differs.
set -euo pipefail
VERSION=2.49.0
repo="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "$(uname -s)" != Darwin ]]; then echo 'XcodeGen needs macOS.' >&2; exit 1; fi
bin="$(command -v xcodegen || true)"
if [[ -z "$bin" || "$("$bin" --version 2>/dev/null | awk '{print $NF}')" != "$VERSION" ]]; then
  cache="${XDG_CACHE_HOME:-$HOME/.cache}/xcodegen-$VERSION"
  if [[ ! -x "$cache/xcodegen/bin/xcodegen" ]]; then
    rm -rf "$cache" && mkdir -p "$cache"
    curl -fsSL "https://github.com/yonaskolb/XcodeGen/releases/download/$VERSION/xcodegen.zip" -o "$cache/xcodegen.zip"
    unzip -q "$cache/xcodegen.zip" -d "$cache"
  fi
  bin="$cache/xcodegen/bin/xcodegen"
fi
# Keep later build steps and toolchain reporting on this same pinned executable.
if [[ -n "${GITHUB_PATH:-}" ]]; then dirname "$bin" >> "$GITHUB_PATH"; fi
echo "Using $("$bin" --version)"
(cd "$repo/apple" && "$bin" generate --quiet)
if [[ "${1:-}" == "--check" ]]; then
  cd "$repo"
  changes="$(git status --porcelain -- apple/Swarm.xcodeproj)"
  if [[ -n "$changes" ]]; then
    echo "$changes"
    git --no-pager diff --stat -- apple/Swarm.xcodeproj
    echo "::error title=Xcode project out of date::apple/Swarm.xcodeproj does not match apple/project.yml. Run scripts/apple-xcodegen.sh on a Mac (XcodeGen $VERSION) and commit the result, or download the xcodeproj-regenerated artifact from this run."
    exit 1
  fi
  echo "apple/Swarm.xcodeproj matches apple/project.yml"
fi
