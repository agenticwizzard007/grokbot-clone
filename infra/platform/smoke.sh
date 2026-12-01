#!/usr/bin/env bash
# Smoke checks for the isolated platform. Exit nonzero if any check fails.
#   smoke.sh --platform https://... --gateway https://... [--app <platform fly app>] [--limit 10] [--tenant usr_...] [--insecure for local self-signed TLS]
set -uo pipefail
platform=""; gateway=""; app=""; limit=""; tenant=""; K=""
while [ $# -gt 0 ]; do case "$1" in --platform) platform="${2:-}"; shift 2;; --gateway) gateway="${2:-}"; shift 2;; --app) app="${2:-}"; shift 2;; --limit) limit="${2:-}"; shift 2;; --tenant) tenant="${2:-}"; shift 2;; --insecure) K="-k"; shift;; *) echo "Unknown option $1" >&2; exit 2;; esac; done
[ -n "$platform" ] && [ -n "$gateway" ] || { echo "--platform and --gateway are required" >&2; exit 2; }
# Values are interpolated into the check commands below, so accept only plain origins, app names, limits and tenant ids.
for u in "$platform" "$gateway"; do [[ "$u" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || { echo "Origins must be http(s)://host[:port] without a path." >&2; exit 2; }; done
[ -z "$app" ] || [[ "$app" =~ ^[a-z0-9][a-z0-9-]{1,62}$ ]] || { echo "Invalid --app." >&2; exit 2; }
[ -z "$limit" ] || [[ "$limit" =~ ^[0-9]{1,6}$ ]] || { echo "Invalid --limit." >&2; exit 2; }
[ -z "$tenant" ] || [[ "$tenant" =~ ^usr_[A-Za-z0-9_-]{8,100}$ ]] || { echo "Invalid --tenant." >&2; exit 2; }
fails=0; pass() { echo "PASS  $1"; }; fail() { echo "FAIL  $1"; fails=$((fails+1)); }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi; }
check "platform /api/health reports role platform" bash -c "curl -fsS $K --max-time 15 '$platform/api/health' | grep -q '\"role\":\"platform\"'"
check "gateway /health ok" bash -c "curl -fsS $K --max-time 15 '$gateway/health' | grep -q '\"ok\":true'"
check "/api/auth/me reports platform:true" bash -c "curl -fsS $K --max-time 15 '$platform/api/auth/me' | grep -q '\"platform\":true'"
check "new customers need an invite (onboarding state)" bash -c "curl -fsS $K --max-time 15 '$platform/api/auth/onboarding' | grep -Eq 'invite_needed|closed|at_capacity'"
check "sign-in page serves" bash -c "curl -fsS $K --max-time 15 -o /dev/null '$platform/'"
if [ -n "$app" ] && command -v flyctl >/dev/null; then
  # Count array entries, not "id" keys (nested objects also carry ids). Two serving machines is a failure.
  one_machine() { [ "$(flyctl machines list -a "$app" --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).length))')" = 1 ]; }
  check "exactly one platform machine" one_machine
  check "policy is invite mode" bash -c "flyctl ssh console -a '$app' -C 'node server/dist/platform/tenants-cli.js policy show' | grep -q '\"mode\": \"invite\"'"
  [ -z "$limit" ] || check "tenant limit is $limit" bash -c "flyctl ssh console -a '$app' -C 'node server/dist/platform/tenants-cli.js policy show' | grep -Eq '\"limit\": $limit(,|\$)'"
  check "tenants list works (directory reachable)" bash -c "flyctl ssh console -a '$app' -C 'node server/dist/platform/tenants-cli.js tenants list' | grep -q '\"tenants\"'"
  [ -z "$tenant" ] || check "tenant $tenant is active" bash -c "flyctl ssh console -a '$app' -C 'node server/dist/platform/tenants-cli.js tenants status --id $tenant' | grep -q '\"state\": \"active\"'"
else echo "SKIP  CLI checks (no --app or no flyctl)"; fi
echo; [ "$fails" = 0 ] && echo "ALL CHECKS PASSED" || echo "$fails CHECK(S) FAILED"; exit $((fails>0))
