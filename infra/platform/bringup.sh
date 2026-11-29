#!/usr/bin/env bash
# One-command bring-up of the isolated Swarm platform on Fly. Dry run by default: prints every command, runs none.
#   infra/platform/bringup.sh --env /secure/swarm-bringup.env              # dry run, all steps
#   infra/platform/bringup.sh --env /secure/swarm-bringup.env --apply      # run for real (asks before each step)
#   ... --from 5 --to 7 --yes                                              # select steps, skip prompts
# Never touches the production shared server (swarm-team, swarm-team-vms). Secret values are never printed or put in argv.
set -euo pipefail
umask 077
# Associative arrays need bash 4 or newer (macOS ships 3.2 as /bin/bash; install a newer bash and run it explicitly).
[ "${BASH_VERSINFO[0]}" -ge 4 ] || { echo "bash 4 or newer is required (this is $BASH_VERSION)." >&2; exit 2; }
repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
envfile=""; apply=0; yes=0; from=1; to=99
while [ $# -gt 0 ]; do case "$1" in
  --env) envfile="${2:-}"; shift 2;; --apply) apply=1; shift;; --yes) yes=1; shift;;
  --from) from="${2:-}"; shift 2;; --to) to="${2:-}"; shift 2;;
  -h|--help) sed -n 2,7p "$0"; exit 0;; *) echo "Unknown option: $1" >&2; exit 2;; esac; done
[ -n "$envfile" ] || { echo "--env FILE is required" >&2; exit 2; }
[[ "$from" =~ ^[0-9]+$ && "$to" =~ ^[0-9]+$ ]] || { echo "--from and --to must be numbers" >&2; exit 2; }
[ -f "$envfile" ] && [ ! -L "$envfile" ] || { echo "Env file missing or is a link." >&2; exit 2; }
mode="$(stat -c '%a' "$envfile" 2>/dev/null || stat -f '%Lp' "$envfile")"; [ "$mode" = "600" ] || { echo "Env file must be mode 0600 (is $mode)." >&2; exit 2; }
case "$(cd "$(dirname "$envfile")" && pwd -P)/" in "$repo"/*) echo "Env file must live outside the git checkout." >&2; exit 2;; esac

declare -A V
while IFS= read -r line || [ -n "$line" ]; do
  [[ "$line" =~ ^[[:space:]]*# || -z "${line//[[:space:]]/}" ]] && continue
  [[ "$line" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]] || { echo "Bad line in env file (names only: $(printf '%s' "$line" | cut -d= -f1))." >&2; exit 2; }
  v="${BASH_REMATCH[2]}"; v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"; V["${BASH_REMATCH[1]}"]="$v"
done < "$envfile"
cd "$repo"   # the env file is already read; manifest paths below are repo relative
get() { printf '%s' "${V[$1]:-}"; }
need() { local m=(); for k in "$@"; do [ -n "$(get "$k")" ] || m+=("$k"); done; [ ${#m[@]} -eq 0 ] || { echo "Missing in env file: ${m[*]}" >&2; return 1; }; }

prefix="$(get APP_PREFIX)"
[[ "$prefix" =~ ^[a-z][a-z0-9-]{2,30}$ ]] || { echo "APP_PREFIX invalid." >&2; exit 2; }
case "$prefix" in swarm-team|swarm-team-vms|swarm-team*) echo "APP_PREFIX must not be the production shared server." >&2; exit 2;; esac
A_PLAT="$prefix-platform"; A_PROV="$prefix-provisioner"; A_GATE="$prefix-gateway"; A_MIG="$prefix-migrate"
org="$(get FLY_ORG_SLUG)"; region="$(get FLY_REGION)"; region="${region:-iad}"
for a in "$A_PLAT" "$A_PROV" "$A_GATE" "$A_MIG"; do case "$a" in swarm-team|swarm-team-vms) echo "Refusing production app name." >&2; exit 2;; esac; done

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
say() { printf '\n== Step %s: %s\n' "$1" "$2"; }
run() { printf '+'; printf ' %q' "$@"; printf '\n'; [ "$apply" = 1 ] || return 0; "$@" || { echo "Command failed (exit $?); stopping. Fix it and rerun with --from <this step>." >&2; exit 1; }; }
confirm() { [ "$apply" = 1 ] && [ "$yes" = 0 ] || return 0; read -r -p "Run step $1? [y/N] " a; [[ "$a" =~ ^[Yy]$ ]] || { echo "Stopped by operator."; exit 1; }; }
active() { [ "$1" -ge "$from" ] && [ "$1" -le "$to" ]; }
b64() { base64 | tr -d '\n'; }   # one line on GNU and BSD base64
b64file() { b64 < "$1"; }
# Writes NAME=VALUE lines for the listed names into a private temp file; prints only the names in dry run.
# Missing optional values are skipped; a missing key file is an error only in apply mode.
mkenv() { local f="$1" k kf; shift; : > "$f"; for k in "$@"; do
    case "$k" in
      PLATFORM_PRIVATE_KEY|PLATFORM_PUBLIC_KEY) kf="$(get "${k}_FILE")"
        if [ -f "$kf" ]; then printf '%s=%s\n' "$k" "$(b64file "$kf")" >> "$f"
        elif [ "$apply" = 1 ]; then echo "${k}_FILE does not point to a file." >&2; exit 1; fi;;
      MIGRATION_DATABASE_URL_B64) printf 'MIGRATION_DATABASE_URL_B64=%s\n' "$(printf '%s' "$(get MIGRATION_DATABASE_URL)" | b64)" >> "$f";;
      *) if [ -n "$(get "$k")" ]; then printf '%s=%s\n' "$k" "$(get "$k")" >> "$f"; fi;;
    esac; done; }
secrets_import() { # app names...
  local app="$1"; shift; local f="$tmp/$app.env"; mkenv "$f" "$@"
  echo "# secrets for $app (names only): $*"
  printf '+ flyctl secrets import --stage -a %q < <private file with the %s values above>\n' "$app" "$(wc -l < "$f" | tr -d ' ')"
  if [ "$apply" = 1 ] && ! flyctl secrets import --stage -a "$app" < "$f"; then rm -f "$f"; echo "Secrets import failed for $app; stopping." >&2; exit 1; fi
  rm -f "$f"; }
envflags=(--env "PLATFORM_URL=$(get PLATFORM_URL)" --env "APP_URL=$(get PLATFORM_URL)" --env "SERVER_URL=$(get PLATFORM_URL)" --env "COMPOSIO_GATEWAY_URL=$(get GATEWAY_URL)" --env "PLATFORM_TENANT_LIMIT=$(get PLATFORM_TENANT_LIMIT)" --env "TENANT_METERING=$(get TENANT_METERING)" --env "AWS_REGION=$(get AWS_REGION)")

echo "Mode: $([ "$apply" = 1 ] && echo APPLY || echo DRY RUN) | prefix $prefix | org ${org:-<unset>} | apps $A_PLAT $A_PROV $A_GATE $A_MIG"

if active 1; then say 1 "Preflight (tools, env completeness, nothing production touched)"; confirm 1
  need FLY_ORG_SLUG FLY_API_TOKEN PLATFORM_URL GATEWAY_URL DATABASE_URL MIGRATION_DATABASE_URL AWS_REGION TENANT_KMS_KEY_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY BACKUP_BUCKET SESSION_SECRET COMPOSIO_API_KEY COMPOSIO_WEBHOOK_SECRET PLATFORM_PRIVATE_KEY_FILE PLATFORM_PUBLIC_KEY_FILE || { [ "$apply" = 1 ] && exit 1; echo "(dry run continues; fix before --apply)"; }
  session="$(get SESSION_SECRET)"; [ ${#session} -ge 32 ] || echo "WARN: SESSION_SECRET should be at least 32 random characters."
  for f in PLATFORM_PRIVATE_KEY_FILE PLATFORM_PUBLIC_KEY_FILE; do [ -z "$(get $f)" ] || [ -f "$(get $f)" ] || echo "WARN: $f does not point to a file."; done
  [[ "$(get PLATFORM_URL)" =~ ^https://[^/]+$ && "$(get GATEWAY_URL)" =~ ^https://[^/]+$ ]] || echo "WARN: PLATFORM_URL and GATEWAY_URL must be https origins without a path."
  for t in flyctl base64 curl psql node; do command -v "$t" >/dev/null || { echo "Missing tool: $t"; [ "$apply" = 1 ] && exit 1; }; done
  [ -n "$(get TENANT_HOST_IMAGE)" ] || echo "NOTE: TENANT_HOST_IMAGE empty: steps 1 to 9 can run, step 10 (provisioner) will be refused until the signed, qualified image digest is set."
  FLY_API_TOKEN="$(get FLY_API_TOKEN)"; export FLY_API_TOKEN; run flyctl auth whoami; run flyctl orgs list
fi
FLY_API_TOKEN="$(get FLY_API_TOKEN)"; export FLY_API_TOKEN

if active 2; then say 2 "Create apps (platform, provisioner, gateway, migrate)"; confirm 2
  for a in "$A_PLAT" "$A_PROV" "$A_GATE" "$A_MIG"; do
    if [ "$apply" = 1 ] && flyctl apps list --org "$org" --json 2>/dev/null | grep -q "\"Name\": *\"$a\""; then echo "exists: $a"; else run flyctl apps create "$a" --org "$org"; fi; done
fi
if active 3; then say 3 "Secrets for platform, provisioner (without host image), gateway"; confirm 3
  secrets_import "$A_PLAT" SESSION_SECRET DATABASE_URL TENANT_KMS_KEY_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY BACKUP_BUCKET COMPOSIO_API_KEY GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET INKBOX_API_KEY INKBOX_ADMIN_API_KEY INKBOX_IDENTITY_ID INKBOX_SIGNING_KEY INKBOX_HANDLE PLATFORM_PRIVATE_KEY PLATFORM_PUBLIC_KEY
  secrets_import "$A_PROV" SESSION_SECRET DATABASE_URL FLY_API_TOKEN FLY_ORG_SLUG TENANT_KMS_KEY_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY BACKUP_BUCKET
  secrets_import "$A_GATE" DATABASE_URL TENANT_KMS_KEY_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY COMPOSIO_API_KEY COMPOSIO_WEBHOOK_SECRET PLATFORM_PUBLIC_KEY
fi
if active 4; then say 4 "Build the role image once and record its digest"; confirm 4
  run flyctl deploy -c infra/platform/fly.platform.toml -a "$A_PLAT" --remote-only --build-only --push --image-label "platform-$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo local)"
  run flyctl image show -a "$A_PLAT"
  echo "Record the digest as ROLE_IMAGE=registry.fly.io/$A_PLAT@sha256:<digest> and re-run with it exported: ROLE_IMAGE=... for steps 5 to 10."
fi
role_image="${ROLE_IMAGE:-registry.fly.io/$A_PLAT@sha256:<digest-from-step-4>}"
if active 5; then say 5 "Schema migration job (credential as ephemeral file secret, then removed)"; confirm 5
  secrets_import "$A_MIG" MIGRATION_DATABASE_URL_B64
  run flyctl machine run "$role_image" -a "$A_MIG" --rm -e SWARM_ROLE=platform -e NODE_ENV=production --file-secret /run/swarm/migration-url=MIGRATION_DATABASE_URL_B64 -- sh -c 'test -s /run/swarm/migration-url && MIGRATION_DATABASE_URL="$(cat /run/swarm/migration-url)" node server/dist/platform/migrate.js'
  run flyctl secrets unset -a "$A_MIG" MIGRATION_DATABASE_URL_B64
fi
if active 6; then say 6 "Serving-role grants and restricted-role smoke (manual SQL, see staging-bootstrap.md 6a and 6b)"; confirm 6
  echo "Run the grants from staging-bootstrap.md section 6a as the schema owner, then the 6b restricted-role smoke with DATABASE_URL. Not automated here because it needs the owner credential on your machine only."
  echo "Stop here if the smoke fails."
fi
if active 7; then say 7 "Deploy platform and gateway (exactly one machine each)"; confirm 7
  run flyctl deploy -c infra/platform/fly.platform.toml -a "$A_PLAT" --image "$role_image" --ha=false "${envflags[@]}"
  run flyctl deploy -c infra/platform/fly.composio-gateway.toml -a "$A_GATE" --image "$role_image" --ha=false "${envflags[@]}"
  run flyctl machines list -a "$A_PLAT"; run flyctl machines list -a "$A_GATE"
  echo "Verify exactly ONE machine each; destroy extras with: flyctl machine destroy <id> -a <app> --force"
fi
if active 8; then say 8 "Custom domains (optional)"; confirm 8
  [ -z "$(get PLATFORM_DOMAIN)" ] || { run flyctl certs add "$(get PLATFORM_DOMAIN)" -a "$A_PLAT"; }
  [ -z "$(get GATEWAY_DOMAIN)" ] || { run flyctl certs add "$(get GATEWAY_DOMAIN)" -a "$A_GATE"; }
  [ -n "$(get PLATFORM_DOMAIN)$(get GATEWAY_DOMAIN)" ] || echo "No domains configured: using the .fly.dev origins."
fi
if active 9; then say 9 "Smoke the platform and gateway (infra/platform/smoke.sh)"; confirm 9
  run bash "$repo/infra/platform/smoke.sh" --platform "$(get PLATFORM_URL)" --gateway "$(get GATEWAY_URL)" --app "$A_PLAT" --limit "$(get PLATFORM_TENANT_LIMIT)"
fi
if active 10; then say 10 "Provisioner (needs the signed, qualified host image and approved release gates)"; confirm 10
  if [ -z "$(get TENANT_HOST_IMAGE)" ]; then echo "SKIPPED: TENANT_HOST_IMAGE is empty. The provisioner refuses to start without qualified image evidence; do not bypass."; else
    secrets_import "$A_PROV" TENANT_HOST_IMAGE
    run flyctl ssh console -a "$A_PLAT" -C "node server/dist/platform/release-gates-cli.js verify $(get TENANT_HOST_IMAGE)"
    run flyctl deploy -c infra/platform/fly.provisioner.toml -a "$A_PROV" --image "$role_image" --ha=false "${envflags[@]}"
    run flyctl machines list -a "$A_PROV"
  fi
fi
echo; echo "Done ($([ "$apply" = 1 ] && echo applied || echo dry run)). Next: infra/platform/RUNBOOK.md, section First customers."
