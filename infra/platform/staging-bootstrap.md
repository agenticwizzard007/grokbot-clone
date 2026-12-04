# Staging bootstrap runbook (one isolated environment)

This is a procedure, not an execution receipt. Reconciled against source `8da5c8f` on 2026-11-19; live infrastructure
was not re-verified. Coordinator reports record some staging apps and Managed Postgres creation after the original
2026-11-11 inventory. Verify the current approved inventory before creating anything; existing resources are not
automatically qualified. The historical prices below are estimates, not current quotes or budget approval.

Decisions in [tenant infrastructure decisions](../../docs/tenant-infrastructure-decisions.md) must be made first:
key service, storage, Fly limits, budget and credentials. Use a dedicated staging organization; if only an organization
shared with production is available, stop until the owner explicitly approves the staging boundary and inventory.
Never use production apps, volumes, accounts or secrets for these tests. The initial tenant qualification bootstrap
follows owner decision t210u (option A, step 9): a bounded, expiring bootstrap for one exact host image and at most two
internal qualification tenants, with customer signups locked until every gate passes. No gate bypass is authorized.

## 0. Inputs you must already hold

- Fly organization slug for staging (`FLY_ORG_SLUG`) with a limit increase covering at least 10 apps for staging.
- Owner-controlled platform and gateway HTTPS origins (the manifests use the staging apps' TLS-enabled `.fly.dev` names).
- AWS account with a KMS symmetric key and an IAM principal limited to
  `GenerateDataKey`/`Decrypt` with `EncryptionContext purpose=swarm-tenant-master-v1`.
- Backup bucket: AWS S3 (versioning on, public access blocked). Alternative key services and separate Tigris credentials
  are not implemented in the current deployment path; see step 2.
- Ed25519 platform key pair; a `SESSION_SECRET` of at least 32 random bytes; Composio **project** credential and
  webhook secret; staging Google/Apple OAuth clients; Inkbox staging line. The image workflow installs pinned scan/signing
  tools; operators separately need `cosign` to verify the published candidate before live qualification.
- A reviewed source commit and disposable build capacity outside the shared development workspace volume. Do not reuse
  the shared sandbox disk for nested Docker image caches.

## 0b. AWS: key service and backup bucket (about 10 minutes of the owner's time, then one command)

Only create missing resources from the approved inventory; an existing setup must be inspected instead of recreated.

1. Create the AWS account at https://portal.aws.amazon.com/billing/signup (payment card and phone verification are
   yours; never share them in chat). Turn on MFA for the root user, then create an IAM user with AdministratorAccess
   and an access key for the CLI (`aws configure --profile swarm-admin`). Delete that key when setup is done.
2. From a checkout of main on your Mac:
   ```sh
   AWS_PROFILE=swarm-admin ./infra/platform/aws/setup.sh staging us-east-1 swarm-backups-staging-<random>
   ```
   This deploys `infra/platform/aws/swarm-platform-kms.cfn.yaml`: a symmetric KMS key with rotation whose key policy
   allows the platform identity only `GenerateDataKey`/`Decrypt`/`DescribeKey` with
   `kms:EncryptionContext:purpose = swarm-tenant-master-v1`; a private, versioned, TLS-only bucket with lifecycle
   rules for aborted uploads and old versions; an IAM user limited to those KMS actions and to the
   `swarm-backups/` prefix. It writes `~/.swarm-staging-aws.env` (mode 0600) with `TENANT_KMS_KEY_ID`,
   `AWS_REGION`, `BACKUP_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`.
3. An optional administrator run of `verify-kms.mjs` checks **key/envelope mechanics only**, including DescribeKey:
   ```sh
   env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN AWS_PROFILE=swarm-admin \
     node infra/platform/aws/verify-kms.mjs '<reviewed staging key ARN>'
   ```
   Different-tenant refusal demonstrates ciphertext/context binding, not restrictions on the runtime principal.
   Do not run that verifier under the restricted principal: its unconditional DescribeKey call is not permitted by
   the current context-conditioned policies and is not part of the application's runtime contract.

   Before importing credentials, run this **generate/decrypt-only** probe with the actual restricted staging access
   key written by setup (not the admin profile or attached machine identity). The clean environment prevents ambient
   AWS credentials or profiles from replacing that protected file. Record the principal ARN from the approved inventory
   and confirm this is the same access key imported into the serving apps. Node 22 and locked dependencies are required.
   ```sh
   umask 077
   env -i PATH="$PATH" HOME="$HOME" AWS_EC2_METADATA_DISABLED=true \
     AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null \
     node --env-file="$HOME/.swarm-staging-aws.env" --input-type=module \
     > /secure/staging-runtime-kms.json <<'JS'
   import {randomUUID} from 'node:crypto';
   import {KMSClient,GenerateDataKeyCommand,DecryptCommand} from '@aws-sdk/client-kms';
   const kms=new KMSClient({}),KeyId=process.env.TENANT_KMS_KEY_ID;
   if(!KeyId)throw new Error('Missing reviewed staging KMS key.');
   const context={tenant:'usr_probe_'+randomUUID(),purpose:'swarm-tenant-master-v1'};
   let generated,decrypted;
   try {
     generated=await kms.send(new GenerateDataKeyCommand({KeyId,KeySpec:'AES_256',EncryptionContext:context}));
     decrypted=await kms.send(new DecryptCommand({KeyId,CiphertextBlob:generated.CiphertextBlob,EncryptionContext:context}));
     const result={generateBytes:generated.Plaintext.length,sameTenant:Buffer.from(generated.Plaintext).equals(Buffer.from(decrypted.Plaintext))};
     try {
       const unexpected=await kms.send(new DecryptCommand({KeyId,CiphertextBlob:generated.CiphertextBlob,EncryptionContext:{...context,tenant:'usr_other_probe'}}));
       unexpected.Plaintext?.fill(0);result.otherTenant='ACCEPTED';
     } catch(error) {result.otherTenant=error.name;}
     try {
       const unexpected=await kms.send(new GenerateDataKeyCommand({KeyId,KeySpec:'AES_256',EncryptionContext:{...context,purpose:'wrong-purpose'}}));
       unexpected.Plaintext?.fill(0);result.wrongPurpose='ACCEPTED';
     } catch(error) {result.wrongPurpose=error.name;}
     const ok=result.generateBytes===32 && result.sameTenant
       && result.otherTenant==='InvalidCiphertextException' && result.wrongPurpose==='AccessDeniedException';
     console.log(JSON.stringify({ok,...result}));
     if(!ok)process.exitCode=1;
   } finally {generated?.Plaintext?.fill(0);decrypted?.Plaintext?.fill(0);kms.destroy();}
   JS
   ```
   Require the command to exit zero with `ok:true`, 32 generated bytes, matching same-tenant decrypt, explicit
   `otherTenant:InvalidCiphertextException` and `wrongPurpose:AccessDeniedException`. A timeout/throttle is not an IAM
   denial. The optional administrator verifier can print `ok:true` even when wrong-purpose access is accepted; that
   output alone is **not** qualification. Never substitute an administrator credential to make the restricted probe
   green. This verifies purpose restriction for the shared platform principal; it does not assert that IAM gives each
   tenant its own principal. Archive sanitized results with the exact principal/key/image provenance.
4. Only after that restricted-principal check, import `~/.swarm-staging-aws.env` into the platform, provisioner and
   gateway apps in step 4 below, then remove the local protected copy under the approved secret-handling policy.
Cost: KMS $1/month per key plus $0.03 per 10,000 requests; S3 cents per GB.

## 1. Postgres **[$ Basic $38/month + $0.28/GB storage]**

```sh
flyctl mpg create --org <staging-org> --name swarm-staging-pg --region iad --plan basic
```
Create two roles in a dedicated staging database: `directory_owner` (schema owner, for `MIGRATION_DATABASE_URL`) and `app_runtime` (application login, for `DATABASE_URL`). The application role must be NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS and not a member of the owner/admin role. Use the same role names in step 6 or substitute your reviewed names consistently.
Use the direct or **session-pooled** endpoint for `DATABASE_URL`: the platform keeps one `LISTEN` connection per
replica and transaction pooling breaks it.

## 2. Object storage **[$ AWS S3: cents per GB at staging scale]**
Created by step 0b together with the key: the same AWS principal is authorized for both KMS and the bucket, which is
what the code requires (`KMSClient({})` and `S3Client({})` share the default credential chain). **Tigris is not usable yet:** replacing the AWS keys
with Tigris keys would send Tigris credentials to KMS; offering Tigris requires separately configured S3 credentials in
`platform/backup-storage.ts` first (decision 3 in `docs/tenant-infrastructure-decisions.md`).

## 3. Apps **[$ platform 1 × performance-2x = $66/month; provisioner shared-cpu-2x 1 GB ≈ $7.40; gateway ≈ $7.40]**

```sh
flyctl apps create swarm-platform-staging --org <staging-org>
flyctl apps create swarm-provisioner-staging --org <staging-org>
flyctl apps create swarm-gateway-staging --org <staging-org>
flyctl mpg attach swarm-staging-pg --app swarm-platform-staging
```
Staging uses the apps' own `https://<app>.fly.dev` origins (TLS provided by Fly), already set in the manifests; production
replaces them with owned domains via `flyctl certs add`. `PLATFORM_URL`, `APP_URL` and `SERVER_URL` must agree on the
platform origin; `COMPOSIO_GATEWAY_URL` names the gateway origin. Database attachment is connectivity setup, not proof
that the injected URL has the restricted application role or session semantics required by step 1.

## 4. Secrets (names as the manifests list them)
Write each app's secrets as `NAME=VALUE` lines into a protected file (mode 0600, outside the repository) and import
them from stdin; never pass secret values as command arguments. File-mounted secrets (`[[files]]`) must be the
base64 of the PEM.

```sh
umask 077
cat > /secure/platform.env <<EOT
SESSION_SECRET=<32+ random bytes>
DATABASE_URL=<application role, direct or session-pooled endpoint>
TENANT_KMS_KEY_ID=<KMS key ARN>
AWS_ACCESS_KEY_ID=<principal authorized for KMS and the bucket>
AWS_SECRET_ACCESS_KEY=<...>
BACKUP_BUCKET=<private versioned bucket>
COMPOSIO_API_KEY=<platform project credential>
GOOGLE_CLIENT_ID=<...>
GOOGLE_CLIENT_SECRET=<...>
INKBOX_API_KEY=<...>
INKBOX_ADMIN_API_KEY=<...>
INKBOX_IDENTITY_ID=<...>
INKBOX_SIGNING_KEY=<...>
INKBOX_HANDLE=<...>
PLATFORM_PRIVATE_KEY=$(base64 -w0 < /secure/platform-private.pem)
PLATFORM_PUBLIC_KEY=$(base64 -w0 < /secure/platform-public.pem)
EOT
flyctl secrets import --stage -a swarm-platform-staging < /secure/platform.env

cat > /secure/provisioner.env <<EOT
SESSION_SECRET=<same value as the platform>
DATABASE_URL=<application role>
FLY_API_TOKEN=<org-scoped token>
FLY_ORG_SLUG=<staging-org>
TENANT_KMS_KEY_ID=<KMS key ARN>
AWS_ACCESS_KEY_ID=<...>
AWS_SECRET_ACCESS_KEY=<...>
BACKUP_BUCKET=<same bucket>
EOT
flyctl secrets import --stage -a swarm-provisioner-staging < /secure/provisioner.env

cat > /secure/gateway.env <<EOT
DATABASE_URL=<application role>
TENANT_KMS_KEY_ID=<KMS key ARN>
AWS_ACCESS_KEY_ID=<...>
AWS_SECRET_ACCESS_KEY=<...>
COMPOSIO_API_KEY=<platform project credential>
COMPOSIO_WEBHOOK_SECRET=<...>
PLATFORM_PUBLIC_KEY=$(base64 -w0 < /secure/platform-public.pem)
EOT
flyctl secrets import --stage -a swarm-gateway-staging < /secure/gateway.env
shred -u /secure/platform.env /secure/provisioner.env /secure/gateway.env
```
`APP_URL` and `SERVER_URL` are not secrets: they are set in `fly.platform.toml` `[env]` in step 3. After the first
deploy, verify on each machine that the mounted key files decode to the exact PEM by comparing hashes, without
printing them. `COMPOSIO_API_KEY` is needed by both platform and gateway; the webhook secret is gateway-only. Tenants
receive neither. Defer `TENANT_HOST_IMAGE` until step 7 supplies the actual published digest; a placeholder cannot boot.

## 5. Build the platform-role image once and pin its digest

```sh
flyctl deploy -c infra/platform/fly.platform.toml -a swarm-platform-staging --remote-only --build-only --push --image-label platform-<git-sha>
flyctl image show -a swarm-platform-staging        # record the pushed digest and verify it against this build's output
```
Use that one reviewed digest for platform, gateway, provisioner and the migration job. The tenant-image pipeline in
step 7 builds its own APP/RUNNER/MCP artifact with locked base inputs; do not substitute this role image for it.

## 6. Schema migration (dedicated trusted job; see README.md)
Create `swarm-migrate-staging`, import the base64 schema-owner URL with `flyctl secrets import --stage` from a protected
file, run the job with `--file-secret` so the credential is read only by that process, verify the mounted file by hash
without printing it, then unset the secret. Never pass it with `-e` or on argv, and never store it on a serving role.

### 6a. Serving-role grants, including future schema objects

After the owner migration, apply this contract as `directory_owner` or the database administrator in the **dedicated
staging database**. The example uses the default `public` schema and a protected libpq service named
`swarm-staging-owner` in a mode-0600 service/passfile. Do not pass a credential-bearing URL on argv. The schema and
all migration-created objects must actually be owned by `directory_owner`; default privileges only apply to objects
created by the named role. If the migration job uses another login, `SET ROLE directory_owner` for its DDL or apply
matching default privileges for the actual creating role before proceeding. Serving roles must never inherit it.

```sh
psql 'service=swarm-staging-owner' -X -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM app_runtime;
GRANT USAGE ON SCHEMA public TO app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE directory_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE directory_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;
COMMIT;
SQL
```

Also grant `CONNECT` on the selected database to `app_runtime` if not already permitted. These are shared trusted
platform-service DML privileges, not tenant permissions: no tenant receives this connection. They intentionally
exclude schema ownership, CREATE, TRIGGER, TRUNCATE and grant options. The current trigger functions run with invoker
rights and call built-in `pg_notify`; no application SECURITY DEFINER grant is needed. If your database has revoked
built-in function execution, explicitly verify the notification smoke below. Review object privileges again after
each migration. Do not use a schema-owner serving URL to work around a missing grant.

### 6b. Smoke the actual restricted serving connection before deploying roles

Put only the intended restricted `DATABASE_URL` in `/secure/staging-runtime-db.env` (0600, outside the repository).
Use the same direct/session-pooled endpoint and identity that the serving apps will import. Run from the reviewed
checkout with Node 22 and its locked dependencies. The smoke uses two restricted connections, rolls back its test
record, checks DML privileges on all current tables and sequence privileges, and requires a real LISTEN notification
on a private random test channel. It creates no tenant VM, operation, provider call or release-gate receipt.

```sh
env -u DATABASE_URL node --env-file=/secure/staging-runtime-db.env --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Client} from 'pg';
const listener=new Client({connectionString:process.env.DATABASE_URL});
const writer=new Client({connectionString:process.env.DATABASE_URL});
try {
  await listener.connect();await writer.connect();
  for(const client of [listener,writer]) {
    const r=(await client.query(`SELECT current_user AS name,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
      pg_has_role(current_user,'directory_owner','MEMBER') AS owner_member,
      has_schema_privilege(current_user,'public','CREATE') AS can_create
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.equal(r.name,'app_runtime');
    for(const key of ['rolsuper','rolcreatedb','rolcreaterole','rolreplication','rolbypassrls','owner_member','can_create'])assert.equal(r[key],false,key);
  }
  const missing=(await writer.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND (c.relkind IN ('r','p') AND NOT (
      has_table_privilege(c.oid,'SELECT') AND has_table_privilege(c.oid,'INSERT')
      AND has_table_privilege(c.oid,'UPDATE') AND has_table_privilege(c.oid,'DELETE'))
      OR c.relkind='S' AND NOT (has_sequence_privilege(c.oid,'USAGE') AND has_sequence_privilege(c.oid,'SELECT')))`)).rows;
  assert.deepEqual(missing,[]);
  const id='usr_smoke_'+randomUUID().replaceAll('-','');
  await writer.query('BEGIN');
  await writer.query("INSERT INTO tenants(id,display_name,composio_user_id) VALUES($1,'restricted-role smoke',$1)",[id]);
  assert.equal((await writer.query('SELECT id FROM tenants WHERE id=$1',[id])).rowCount,1);
  assert.equal((await writer.query("UPDATE tenants SET display_name='smoke update' WHERE id=$1",[id])).rowCount,1);
  assert.equal((await writer.query('DELETE FROM tenants WHERE id=$1',[id])).rowCount,1);
  await writer.query('ROLLBACK');
  const channel='swarm_role_smoke_'+randomUUID().replaceAll('-','');
  const pid=(await listener.query('SELECT pg_backend_pid() pid')).rows[0].pid;
  await listener.query(`LISTEN ${channel}`);
  let timer;
  const notification=new Promise((resolve,reject)=>{
    listener.on('notification',m=>{if(m.channel===channel&&m.payload===id){clearTimeout(timer);resolve();}});
    timer=setTimeout(()=>reject(new Error('LISTEN timed out: verify grants and session pooling')),5000);
  });
  try{await writer.query('SELECT pg_notify($1,$2)',[channel,id]);await notification;}finally{clearTimeout(timer);}
  assert.equal((await listener.query('SELECT pg_backend_pid() pid')).rows[0].pid,pid);
  await listener.query('UNLISTEN *');
  console.log('Restricted role: DML, current-object privileges and session LISTEN passed.');
} finally {
  await writer.query('ROLLBACK').catch(()=>{});
  await Promise.allSettled([listener.end(),writer.end()]);
}
JS
```

A passing smoke is necessary, not proof of session-pool behavior under load or runtime readiness. Preserve its
nonsecret results and the endpoint/role/schema identity; still exercise reconnect and revocation during qualification.
Stop before role deployment if grants, role checks or LISTEN fail. This document has not executed these commands
against staging or approved infrastructure.

## 7. Tenant host image **[$ build machine while running]**

The component definitions are implemented: [HostBase.Dockerfile](../tenant-host/HostBase.Dockerfile) and
[DesktopBase.Dockerfile](../tenant-host/DesktopBase.Dockerfile), plus Desktop.Dockerfile for the checked-out companion.
The [release guide](../tenant-host/README.md) documents locked Node/Docker/Trixie/Chrome inputs, the desktop-only
seccomp profile and the minimal FFmpeg build from signed, checksum-pinned source with recorded build provenance.
This code is not a published image or a scan/containment pass.

Use the [Tenant host images workflow](../../.github/workflows/tenant-images.yml):

1. Dispatch with the exact reviewed 40-character `source_sha` and `dry_run=true` on suitable disposable build capacity.
   Dry mode builds and scans without signing/registry credentials; failures keep the job failing. Its host cannot boot
   workloads and cannot be used for release gates. No image build should consume the shared development disk.
2. Resolve **every HIGH/CRITICAL finding that has a fix**, and complete the required production-policy image smoke.
   Findings without a fix pass only through a reviewed D2 exception in `infra/tenant-host/scan-exceptions.json` for
   the exact CVE, package and image. The owner approved these exceptions on 2026-12-04 (t210u) for the listed no-fix
   findings, valid until 2027-01-03; after that they block again unless renewed by a new review. There is no
   ignore-unfixed path. Historical scan reports are not current scan clearance; this revision neither refreshes those
   reports nor approves publication.
3. Only after publication authorization and required inputs exist, dispatch from main with `dry_run=false`, a reviewed
   `source_sha` on main, and an existing `registry_app`. Configure the protected `tenant-image-release` environment as
   the release guide specifies: registry push token, cosign signing key/password and the public platform verification
   key. Never supply the platform private key, user credentials or database/AWS credentials to the build.
4. The workflow builds, scans and signs component digests, calls `build-release.sh` with `HOST_IMAGE_TAG`, then scans,
   pushes, signs and verifies the assembled host. Capture its `host_image_digest` output and archive `reports/images.json`,
   `release.json`, scans and smoke results. The image report binds the host, component/base digests, source commit,
   desktop profile hash and FFmpeg provenance. APP/RUNNER/MCP may share a digest; the embedded `MCP_IMAGE.tar` remains required.
5. Verify the published signature and provenance before importing its exact `registry.fly.io/<app>@sha256:...` reference
   as `TENANT_HOST_IMAGE` into the provisioner (protected file and `secrets import --stage`, as in step 4). Keep the
   provisioner stopped until step 9 completes. A signed image alone is not permission to create tenants.

## 8. Deploy platform and gateway only

```sh
role_image='registry.fly.io/swarm-platform-staging@sha256:<digest from step 5>'
flyctl deploy -c infra/platform/fly.platform.toml -a swarm-platform-staging --image "$role_image" --ha=false
flyctl deploy -c infra/platform/fly.composio-gateway.toml -a swarm-gateway-staging --image "$role_image" --ha=false
flyctl machines list -a swarm-platform-staging      # exactly ONE machine before any traffic; destroy extras:
# flyctl machine destroy <id> -a swarm-platform-staging --force
curl --fail --silent --show-error https://swarm-platform-staging.fly.dev/api/health   # expect {"ok":true,"role":"platform"}
curl --fail --silent --show-error https://swarm-gateway-staging.fly.dev/health
```
The process-local TunnelBroker map requires exactly one serving platform machine; a second serving process is not
safe failover. Health responses attest service readiness only. Do not deploy the provisioner yet: it exits until
approved exact-image gate evidence exists or the bounded qualification bootstrap of step 9 is enabled for that image.

## 9. Qualification and release gates **[$ one performance-2x host for containment ≈ $0.09/hour]**

`startProvisioner` checks `fly-network-isolation`, `nested-container-containment`, `signed-runtime-image`,
`provider-hosted-login` and `provider-quotas` for the exact host image. Network isolation and the
[provider harness](../../docs/provider-qualification.md) need two already provisioned isolated tenants, so without a
bootstrap the provisioner could never create them. The owner resolved this circular dependency on 2026-12-04
(decision t210u) by approving **option A, a bounded qualification bootstrap**.

What the bootstrap allows:

- The provisioner may start for an image that is not yet fully qualified **only** while an operator-enabled bootstrap
  for that exact `registry/app@sha256:<digest>` image is active. It logs `{"event":"provisioner_mode","mode":"qualification",...}`
  at startup; a fully qualified image logs `"mode":"qualified"` and behaves exactly as before.
- A bootstrap names who approved it and the owner decision reference (default `t210u`) and expires after at most
  30 days (database CHECK). Only one bootstrap can be enabled at a time.
- At most **two** internal qualification tenants (`tenants.purpose='qualification'`) may exist at once. Every one that is
  not `deleted` counts, including `deleting` and `failed`. The limit is checked under a database advisory lock in the
  same transaction that inserts the tenant and its `create` lifecycle job. These tenants have no identity or invitation
  and never count toward customer capacity.
- While the image is not fully qualified, the lifecycle worker claims only qualification tenant jobs. Customer
  create/wake/suspend/delete jobs stay `queued` (never failed) and environment restore/update work waits. The scope
  is re-read in every claim transaction: when the fifth gate is approved, the running provisioner switches to
  ordinary provisioning without a restart. If the bootstrap is disabled or expires first, the running provisioner
  only processes deletion of qualification tenants; a restarted provisioner refuses to start as before.

What it does not allow:

- Customer signups. Once any bootstrap has been enabled, new customer accounts are refused with a `not_open`
  admission error ("Swarm is not open for new accounts yet") until the image of the most recent bootstrap has all
  five approved gates. Disabling or letting an unqualified bootstrap expire does **not** reopen signups. Existing
  sign-in, OAuth, sessions, phone and Composio behaviour are unchanged; phone attempts are noted on the waitlist.
- Seeded or approved gates. The bootstrap never writes `release_gates`; evidence is recorded and approved only with
  `release-gates-cli` as in item 5 below. `assertQualifiedImage` is unchanged and still guards recovery, migration
  and capacity commands.
- Other images, more than two tenants, a lifetime beyond 30 days or direct tenant inserts.

Operator commands (trusted shell, `DATABASE_URL` supplied out of band, never in a tenant process):

```sh
image='registry.fly.io/<host app>@sha256:<signed digest from step 7>'
node server/dist/platform/tenants-cli.js qualification enable --image "$image" --approved-by '<owner name>' --days 14 --decision t210u
node server/dist/platform/tenants-cli.js qualification create-tenant --label 'Qualification A'
node server/dist/platform/tenants-cli.js qualification create-tenant --label 'Qualification B'
node server/dist/platform/tenants-cli.js qualification status            # bootstrap, tenants, jobs, gate status, signup lock
```

Then deploy the provisioner as in step 10 with `TENANT_HOST_IMAGE` set to the same digest and confirm its log line
reports `"mode":"qualification"` and the bootstrap ID. Run the evidence steps below against the two tenants. Each
internal tenant costs about the same as a running staging tenant in step 10 (about $27/month while running).
Signing in to the internal tenants for the provider harness needs a separately reviewed identity binding; the
bootstrap deliberately creates none (see [tenant qualification](../../docs/tenant-qualification.md)).

Teardown of the two internal tenants after qualification (pass or fail), while the provisioner is still running:

```sh
node server/dist/platform/tenants-cli.js tenants delete --id <usr_...> --confirm <usr_...>   # once per qualification tenant
node server/dist/platform/tenants-cli.js qualification status            # wait until both show state "deleted"
node server/dist/platform/tenants-cli.js qualification disable --by '<operator>'
```

Deletion verifies actual machine, volume and app removal as described under Teardown. If the bootstrap has already
expired and the provisioner was restarted, re-enable a short bootstrap for the same image to process the deletions,
then disable it. Never insert tenant inventory directly, seed gate rows or disable checks to make this sequence proceed.

The eventual evidence requirements are:

1. Containment: the [real-Fly qualification job](../tenant-host/qualification/README.md) uses the exact signed host digest
   and its published images.json in a disposable, credential-free, non-tenant app. It renders the bounded `iad`
   performance-2x/8 GiB Machine, verifies actual kernel/cgroup controls and installed runtime bytes, exercises desktop
   sandbox/firewall probes, and emits evidence only after validation. Add extra-memory/build/storage charges to the
   quoted compute baseline. Its independent preparation/execution does not create the tenant inventory needed by
   the provider harness, and its synthetic app route does not qualify real application auth.
2. Network isolation: two approved tenant apps on separate custom networks; prove no cross-reach and verify Fly's
   reported network/volume identities. A single-host containment job cannot provide this result.
3. Signed image: verify the candidate's cosign signature and archive the component/source provenance and scan evidence.
4. Provider gates: run the merged [provider harness](../../scripts/qualify-providers.mjs) with its documented real test
   identities, two isolated tenants, subscription support, upstream budgets/read-only scopes and independent witnesses.
   Harness simulations and its operator-supplied image label are not remote image attestation or blanket release approval.
5. For actual archived results only, an authorized operator records the image, gate, evidence URI, artifact SHA-256 and
   reviewer using `node server/dist/platform/release-gates-cli.js record ...`. Recording without `--approve` is unapproved
   (and withdraws any previous approval of that gate/image). After independent review, an authorized reviewer may
   record with `--approve`; `verify <image@sha256:...>` must then pass for all five gates with complete provenance.
   The CLI does not fetch or substantiate the artifact. Never approve placeholders to break the bootstrap dependency.

## 10. Ordinary provisioning after qualification **[$ ≈ $25.40/month running, $1.50 volume]**

For ordinary customer provisioning, all five actual evidence gates for the candidate must pass
`release-gates-cli verify`. During step 9 the same deployment runs in qualification mode. Deploy the provisioner using
the same reviewed role-image digest as step 8:

```sh
flyctl deploy -c infra/platform/fly.provisioner.toml -a swarm-provisioner-staging --image "$role_image" --ha=false
flyctl machines list -a swarm-provisioner-staging   # exactly ONE worker; review/destroy extras before use
```

Sign up through the approved platform origin; the provisioner creates the tenant app, network, volume and machine.
Confirm tenant health through the authenticated platform route, the real companion welcome/readiness, a Bot turn,
a Composio call through the gateway and an encrypted backup in the bucket. These checks supplement the already required
two-tenant evidence; they do not replace it. Follow [bounded qualification](../../docs/tenant-qualification.md) for the
remaining recovery, revocation, migration, deletion and capacity tests.

The initial guest remains 4096 MiB. One app + desktop + runner has 3840 MiB of container ceilings, leaving only 256 MiB
before host overhead; two runners total 4608 MiB. The agreed staging target is 8192 MiB through
[reviewed capacity maintenance](../../docs/tenant-capacity-operations.md) after boot and trusted fresh usage, with
exact-image `tenant-capacity-resize` evidence. That optional gate is not required for ordinary provisioning but is
required for resizing. There is no initial-size override or permission to bypass fencing; automatic scheduling is not
implemented. The trusted collector is a separate review-only handoff at this revision, not a merged/enabled prerequisite
to assume. Verify the approved collection path before planning growth or increasing concurrent workload.

## Teardown

Reconcile actual resources with this run's creation inventory and approved retention first. Destroy only reviewed
disposable IDs/apps created for this run; pre-existing apps, volumes and databases need their own teardown decision.
Use the containment job's ID-bound cleanup procedure for its Machine/app. Tenant cleanup must verify actual machine,
volume and network deletion, not merely an accepted stop request. Retain required evidence and backup versions under
the approved policy before removing dedicated platform/gateway/provisioner/migration apps or Managed Postgres.
This path uses AWS S3, not a Fly storage bucket: S3 versions/multipart data and the KMS key require their own reviewed
retention/deletion procedure. Do not replace that procedure with `flyctl storage destroy` or immediate key deletion.

Staging steady state before tenants: about $119/month (Postgres Basic $38 + one platform performance-2x $66 +
provisioner and gateway about $15); each running staging tenant adds about $27/month. Prices from fly.io/pricing-update
(effective 2026-10-01) and docs.fly.io/mpg/overview as read on 2026-11-11; recheck before committing budget.
