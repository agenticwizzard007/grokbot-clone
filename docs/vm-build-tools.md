# Cloud VM build tools and v2 rollout

Wake-time image updates are temporarily disabled in production until the image-replacement wait is fixed in `cb-browser-fix3`; sleeping VMs keep their current image.

`registry.fly.io/swarm-team-app-vms:v2` adds Debian `build-essential` (including `make`, GCC and G++), `python3-venv` and `pkg-config`. Python 3 and Git remain installed. This fixes native Node dependency builds that failed with `node-gyp: not found: make`, and provides Python virtual environments for shell jobs. Packages use `--no-install-recommends`; apt lists are removed from the image.

The companion still runs as `swarm`, and Bots' shells and browsers run as `agent`. The token permissions, sudo rules and metadata/private-network firewall in `infra/vm-image/entrypoint.sh` are unchanged.

## Build, verify and publish

Run these commands from the repository root. The x86_64 platform is required for the Chrome package, including when building on an Apple Silicon Mac.

```sh
fly auth docker
docker build --platform linux/amd64 -f infra/vm-image/Dockerfile -t registry.fly.io/swarm-team-app-vms:v2 .
node tests/vm-build-tools.mjs registry.fly.io/swarm-team-app-vms:v2
docker push registry.fly.io/swarm-team-app-vms:v2
```

The smoke test runs as `agent` with networking disabled. It compiles and loads a C++ Node addon using offline `npm ci` and the image's Node headers, creates a Python venv, invokes Git and `pkg-config`, checks that apt lists were removed, and checks that `agent` cannot obtain root with sudo. All inputs are local fixtures. It does not start the production entrypoint or read any user files or credentials.

v2 is published: `registry.fly.io/swarm-team-app-vms:v2`, digest `sha256:bf616184bcbb11a84a01cedab166eeacd2281f4692c1890039efd41bf20700f0`. Pin that digest when you need to know exactly which build a machine runs.

Publish the image before releasing the app configuration that selects it. `fly.toml` sets `VM_IMAGE` to v2 and enables `VM_IMAGE_UPDATE_ON_WAKE=1`. Building or pushing the image alone does not change existing machines.

## Existing VMs

- New VMs and archived VMs restored with their retained volume use v2 when created.
- A stopped or suspended VM on an older image updates before the next agent-triggered wake. In-progress suspend/stop transitions are waited out. The provider stops it, waits for `stopped`, then applies the new image with `skip_launch`. Fly accepts that update before the replace (including the image pull, about 20 s) has finished, and a start during the replace fails with `412 failed_precondition: machine getting replaced`. So the driver then waits for the new instance to reach `stopped`, using the machine wait endpoint with the update's new `instance_id` and polling as a fallback, bounded at 120 s. Only then does the ordinary wake path start the VM.
- While this happens, the computer shows as starting, and the Bot's running step reads "Updating your computer, about 30 s". It does not show an error.
- A start that still gets the 412 waits for the machine to settle and is retried, up to 3 attempts. Fly's `replacing` and `updating` states are reported as `updating`, never as `starting`. A wake that finds the machine updating waits for it to settle and then starts it.
- If the companion has not connected 20 s after a start (`VM_ONLINE_CHECK_SEC`), the server checks the machine instead of silently waiting out the 240 s boot timeout. Boot to companion normally takes about 5 s. A machine found stopped or suspended is started again, up to twice, and a machine still updating is left to settle first.
- A running VM is not restarted for the rollout. It updates after it next sleeps and an agent wakes it.
- A VM with a background job recorded as starting/running resumes its old image. Migration is deferred until those jobs settle and a later wake is safe.
- The same machine ID, volume mount, pairing file, metadata and resource configuration are retained. No machine or volume is deleted or resized. Files, Chrome profiles and logins on `/home/agent` remain. The upgrade is one cold boot, so in-memory programs and unsaved tab state do not survive it. Later wakes use normal memory-preserving suspend/resume.
- If the stop wait or the image update fails, the wake still succeeds: the VM boots the image it still has, and the database keeps that image. The failure is logged, and the update is retried on a wake at least 60 minutes later (`VM_IMAGE_UPDATE_RETRY_MIN`), so a broken registry does not force a cold boot on every wake. Because the provider may already have stopped a suspended VM, that boot can be cold. The volume, files and logins are kept.

`VM_IMAGE_UPDATE_ON_WAKE=0` disables future wake-time replacements; it does not revert already updated machines. The older `VM_IMAGE_UPDATE_ON_SLEEP=1` option remains separate and opt-in. The current production configuration uses wake-time updates, so no fleet restart is required.

## Validation

```sh
npm run typecheck
npm run build
node --import tsx --test --test-concurrency=1 tests/cloud-computer.test.mts tests/vm-image.test.mts
node --test --test-concurrency=1 companion/tests/jobs.test.mjs
```

Typecheck and build pass. Image lifecycle tests pass 22/22, companion job tests pass 3/3, and the combined cloud/image suite passes 49/50. The same missing Activity-row assertion fails on an untouched `661fbc5e` baseline (30/31). The image was built locally as `cb-vm-build-tools:verify` and passed the offline smoke test above. v2 was then pushed to the registry with the digest above. No production VM was resized or deleted by this change.
