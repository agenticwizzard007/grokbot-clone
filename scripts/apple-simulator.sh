#!/usr/bin/env bash
# Prints the UDID of an available simulator with this exact name on the newest
# installed iOS runtime, creating one when the runtime lacks it.
#   scripts/apple-simulator.sh "iPhone 16 Plus"
set -euo pipefail
name="${1:?device name, for example \"iPhone 16\"}"
udid="$(xcrun simctl list devices available --json | python3 -c '
import json, sys
name = sys.argv[1]
devices = json.load(sys.stdin)["devices"]
def version(runtime): return [int(p) for p in runtime.rsplit("iOS-", 1)[-1].split("-") if p.isdigit()]
match = sorted(((version(r), d["udid"]) for r, items in devices.items() if ".iOS-" in r for d in items if d["name"] == name and d.get("isAvailable")), reverse=True)
print(match[0][1] if match else "")
' "$name")"
if [[ -z "$udid" ]]; then
  runtime="$(xcrun simctl list runtimes --json | python3 -c '
import json, sys
rs = [r for r in json.load(sys.stdin)["runtimes"] if r.get("isAvailable") and r.get("platform", "iOS") == "iOS" and "iOS" in r["name"]]
rs.sort(key=lambda r: [int(p) for p in r["version"].split(".")])
print(rs[-1]["identifier"] if rs else "")
')"
  type="com.apple.CoreSimulator.SimDeviceType.$(echo "$name" | tr ' ' '-')"
  [[ -n "$runtime" ]] || { echo "No iOS simulator runtime is installed" >&2; exit 1; }
  udid="$(xcrun simctl create "$name" "$type" "$runtime")"
fi
echo "$udid"
