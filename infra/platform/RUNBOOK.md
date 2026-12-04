# Production bring-up runbook for the isolated platform

Goal: after the owner has created the outside accounts and written the secrets file, one operator brings the platform up with one command, checks it, and invites the first customers. Nothing here touches the shared server (`swarm-team`, `swarm-team-vms`).

## Already-created production AWS

These resources already exist in AWS account 518060119613, region us-east-1. Recreate them only if they are missing, using `infra/platform/aws/setup.sh production us-east-1 swarms-platform-tenant-artifacts-518060119613`. Do not put access keys or other secret values in this repository.

- KMS alias: `alias/swarm-production-tenant-master`
- Backup bucket: `swarms-platform-tenant-artifacts-518060119613` (public access blocked, versioning on, TLS-only bucket policy)
- IAM user (platform least-privilege envelopes and backups): `swarm-production-platform`
- Monthly cost budget: `swarms-platform-monthly-200` ($200, alert at 80% actual)

Copy the KMS key id, bucket name, region and the platform IAM user's access keys into the protected bringup env file. Leave any pre-existing account budgets unchanged.

## Fly account

Use the existing Fly account `wizzardagentic@gmail.com` (org name 'Agentic Wizzard', CLI org slug 'personal'), Pay As You Go with a card on file. Do not create a new Fly organization for this bring-up. Create the org token with `flyctl tokens create org -o personal --name swarms-platform -x 8760h`, and set `FLY_ORG_SLUG=personal` and `FLY_API_TOKEN` in the protected env file.


## 0. Owner prerequisites (nothing runs without these)
Everything in `docs/multitenant-owner-steps.md` (MT-A steps 1 to 6 and the bring-up inputs section) and `staging-bootstrap.md`: AWS account with KMS key and backup bucket (`infra/platform/aws/setup.sh`), a Fly organization with an org token and raised limits, PostgreSQL with the two roles from `staging-bootstrap.md` 6a, a Composio platform project, sign-in provider credentials, and a signed, scanned and containment-qualified tenant host image digest (`staging-bootstrap.md` section 7 and `docs/tenant-isolation-master-spec.md`). Without an approved image the provisioner refuses to start, and that is correct: the platform and sign-in page can still be brought up and checked.

## 1. Prepare the secrets file (once, on your machine)
```sh
scripts/platform-keys.sh /secure/swarm-keys            # Ed25519 pair, 0600, outside git
openssl rand -hex 32                                   # a value for SESSION_SECRET
cp infra/platform/bringup.env.example /secure/swarm-bringup.env && chmod 600 /secure/swarm-bringup.env
$EDITOR /secure/swarm-bringup.env                      # fill every value; keys are file paths, not inline
```
The script needs bash 4 or newer (on macOS install a current bash; the system `/bin/bash` 3.2 is refused). It reads this file as plain NAME=VALUE lines. It refuses a file that is not mode 0600, is a link, or sits inside the repository, and it never prints values or puts them on a command line.

## 2. Rehearse (dry run, safe anywhere)
```sh
infra/platform/bringup.sh --env /secure/swarm-bringup.env
```
Prints every step and the exact `flyctl` commands with no values. Read it top to bottom. With `--apply`, the first failing command stops the run; fix it and rerun with `--from <that step>`.

## 3. Bring up
```sh
infra/platform/bringup.sh --env /secure/swarm-bringup.env --apply --from 1 --to 4
# note the image digest printed by step 4, then:
export ROLE_IMAGE=registry.fly.io/<prefix>-platform@sha256:<digest>
infra/platform/bringup.sh --env /secure/swarm-bringup.env --apply --from 5 --to 9
```
Steps: 1 preflight, 2 create apps, 3 import secrets, 4 build the role image, 5 migration job (credential as an ephemeral file secret, removed after), 6 serving-role grants and restricted-role smoke (manual SQL from `staging-bootstrap.md` 6a and 6b, stop if it fails), 7 deploy platform and gateway with exactly one machine each, 8 custom domains, 9 smoke checks, 10 provisioner. Every step asks before running unless `--yes`.

Step 10 needs `TENANT_HOST_IMAGE` in the env file and approved release-gate evidence for that exact digest (`release-gates-cli.js verify`). Leave it empty to stop after step 9.

## 4. Smoke checks (also runnable alone)
```sh
infra/platform/smoke.sh --platform https://<platform origin> --gateway https://<gateway origin> --app <prefix>-platform --limit 10
```
Checks: platform health, gateway health, `/api/auth/me` reports platform mode, new sign-ups need an invite, sign-in page, one platform machine, invite mode, tenant limit, directory reachable. Nonzero exit on any failure. Proven locally against the Docker stack with `--insecure`.

## 5. First customers
Admission is invite only with `PLATFORM_TENANT_LIMIT=10`.
```sh
flyctl ssh console -a <prefix>-platform -C "node server/dist/platform/tenants-cli.js invites create --uses 1 --days 14 --note 'customer name'"
flyctl ssh console -a <prefix>-platform -C "node server/dist/platform/tenants-cli.js tenants list"
```
Send each invite link yourself. After the first customer signs in, run `smoke.sh --tenant <id>` and `meter-cli.js health`. Raise the limit to 25, 50, 100 by redeploying with a new `PLATFORM_TENANT_LIMIT` once Fly limits, spend and monitoring are confirmed. See `docs/platform-onboarding.md`.

## 6. Daily checks
`tenants list` (states, capacity), `meter-cli.js health` (last report per customer, lifecycle failures), `flyctl machines list` for the three roles (one machine each), Fly Postgres storage, S3 bucket size, and the alert destination receiving a test alert.

## 7. Stop, rollback
- Stop new sign-ups now: `tenants-cli.js policy set --mode closed --revision <current>` (existing customers still sign in).
- Suspend one customer: `tenants-cli.js tenants suspend --id <id>`; resume with `wake`.
- Delete one customer (irreversible): `tenants delete --id <id> --confirm <id>` after a verified backup.
- Pause provisioning: `flyctl scale count 0 -a <prefix>-provisioner`.
- Take the platform down: `flyctl scale count 0 -a <prefix>-platform`. Customers' machines and data stay; the shared server is unaffected.

## 8. Troubleshooting
| Symptom | Likely cause | Fix |
|---|---|---|
| platform health 503 | directory LISTEN not ready (transaction pooling or missing grants) | use a direct or session pooled `DATABASE_URL`; rerun 6a and 6b |
| provisioner will not start | no approved gate evidence for the image digest and no active qualification bootstrap for that exact digest, or empty `TENANT_HOST_IMAGE` | during initial qualification use `tenants-cli.js qualification enable` (staging-bootstrap.md step 9); otherwise record gates with `release-gates-cli.js` after qualification; never bypass |
| sign-in loops or "unavailable" | provider credentials missing or redirect URI mismatch | check `GOOGLE_*`, redirect `<platform origin>/api/auth/google/callback` |
| invite says used up | single use link already redeemed | create another with `invites create` |
| two platform machines | Fly default HA | `flyctl machine destroy <id> -a <prefix>-platform --force` |
| tenant stuck provisioning | Fly limits, token scope, or host image | `tenants status --id <id>`, check provisioner logs |
