#!/usr/bin/env bash
# Verify a sandboxed Mac App Store archive before export/upload.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
exec python3 "$repo/scripts/apple-mac-verify-archive.py" "${1:?path to .xcarchive}" "${2:?expected build number}"
