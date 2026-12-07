# Decision: cloud VM provider (Phase 0 spike, 2026-11-10)

**Decision: Fly.io Machines** for per-user cloud VMs (`COMPUTER_PROVIDER=cloudvm`, `VM_DRIVER=fly`). Self-hosted Firecracker comes later as another driver.

The production configuration targets `registry.fly.io/swarm-team-app-vms:v2`; see [build tools and safe rollout](../vm-build-tools.md). The v1 tags below describe the historical spike.

## What was tested

- **Image:** the Swarms VM image in `infra/vm-image`, built and pushed to the Fly registry for staging tests.
- **Server:** a temporary Swarms staging server on Fly in cloud-VM mode, plus an app holding the user VMs in region `iad`.
- **Flow:** real sign-ups through the API, with each VM created by the server's Fly driver. Everything was torn down afterwards.
- **Production (2026-11-10):** `swarm-team` runs with `COMPUTER_PROVIDER=cloudvm` (commit 92801fd). User VMs live in `swarm-team-vms` (image `registry.fly.io/swarm-team-vms:v1`). A test account created in production got its VM and first Bot screen in ~24 s, and deleting the account destroyed the VM and its disk. The temporary Swarms staging app has been deleted.

## Results

| Measure | Result |
|---|---|
| Sign-up → VM created, booted, companion online, first Bot screen ready | **26–31 s** (three clean runs) |
| Another Bot's screen on the running VM | **< 1 s** |
| Suspend (machine fully `suspended` on Fly) | **0.2–3.8 s** |
| Resume → companion back online, all screens listed | **~2 s** (1.7–4.9 s) |
| Open programs across suspend → resume (60 s asleep) | **Survive**: same Chrome processes, uptime advanced 0.7 s (memory restored, no reboot) |
| Machines kept running past 5 minutes (payment method added) | **Yes** (staging ran 12+ min with no forced stop) |
| Memory: base + 2 Bot screens (Xvfb, XFCE, companion) | **~470 MB** of 4 GB |
| Memory: 2 screens + a Wikipedia page in each Bot's Chrome | **~940–960 MB** of 4 GB |
| Orphan cleanup (VM whose account is gone) | Destroyed automatically by the reconcile loop |
| Provider errors (e.g. volume quota) | Retried with backoff; recovered on its own once capacity freed |

**Sizing:** about 110 MB per empty screen and 250 MB per Chrome on a light page. The defaults (2 GB base + 768 MB per Bot) leave headroom for heavier sites.

## Issues found and fixed

- **Resize interrupted active VMs.** Adding a Bot resized the VM immediately, and on Fly that restarts it, losing every screen. Resizing now waits until the VM sleeps and applies at its next boot (`skip_launch`).
- **The VM firewall blocked `fly ssh`.** Replies over Fly's private network were rejected. Replies to established connections are now allowed; new outbound connections to the private network stay blocked.
- **Suspend is asynchronous on Fly.** The server marks the VM suspended while Fly is still `suspending`. Resume handles both states.

## Blockers before real users

- **Add a payment method to the Fly account.** Without one, Fly stops every machine after **5 minutes**, including the app server and user VMs, and caps volumes at **20 GB** total (two users' 10 GB disks).
- **Keep the Swarms VM image and server configuration aligned.** The server and image must agree on the token path (`/run/swarm/token`) and the server URL variable.
- **Keep the server's database on a volume** (the production `fly.toml` does). The spike's staging server used `/tmp`, so each Fly stop wiped it.

## Resizing behaviour (by design)

Adding a Bot queues a resize, which waits until the VM is asleep (rechecked every 60 s) and applies at its next boot. **That one wake is a fresh boot**, so the Bots' open tabs are lost (profiles and logins on the volume are kept). Later wakes restore everything.

Measured use was about **325 MB per Bot** (screen plus Chrome on a light page; 2 Bots ≈ 650 MB). So the defaults (2 GB base + 768 MB per Bot) are generous. `VM_BASE_MEMORY_MB=2048 VM_SCREEN_MEMORY_MB=384` would let users with up to about 4 Bots never need a resize, at lower cost. Revisit with heavier sites.

## Separate browser per Bot in a 2048 MB VM (2026-12-04)

Every Bot on a VM has its own Xvfb display, its own Chrome with its own profile (`profiles/<botId>`) and CDP port, and its own Playwright MCP process. Since #329 every VM is capped at `VM_MAX_MEMORY_MB=2048` (Fly suspends machines of 2 GB or less), so the per-Bot growth (`VM_SCREEN_MEMORY_MB`) no longer changes the size: every VM is 2048 MB.

Re-measured with the real companion (`--multi`), proportional set size (PSS, shared libraries counted once), Chrome on a light page:

| Bots with a browser | Chrome | Playwright MCP | Xvfb | Companion | Total |
|---|---|---|---|---|---|
| 1 | 501 MB | 98 MB | 30 MB | 44 MB | 675 MB |
| 2 | 777 MB | 193 MB | 61 MB | 44 MB | 1075 MB |
| 3 | 1056 MB | 285 MB | 91 MB | 44 MB | 1477 MB |
| 3, one on Wikipedia | 1143 MB | 289 MB | 90 MB | 46 MB | 1569 MB |

So each additional Bot browser costs about 400 MB (Chrome about 280, Playwright MCP about 95, Xvfb about 30), plus about 40 MB for its window manager and desktop on the VM image (XFCE, from the earlier 110 MB per empty screen). The OS, page cache and network stack need about 250 MB.

**Estimate for 2048 MB:** about 1750 MB is left for the companion and Bot browsers. Three Bot browsers (about 1.4 to 1.6 GB with light pages) fit with roughly 300 MB of headroom. A fourth fits only with light pages and no headroom. Five or more open at once would exceed the VM's memory (heavy pages make this worse), so Chrome tabs or processes could be killed. A follow-up could close a Bot's browser after it has been idle for a while (logins are kept in its profile).

**Idle Bot browsers close (companion 1.6.4).** On a cloud VM, a Bot's whole screen (Chrome, its Playwright MCP, Xvfb and window manager, about 400 MB) closes after `SWARM_BROWSER_IDLE_CLOSE_MIN` minutes without browser use (default 10 on cloud VMs, 30 for local companions, `--idle-minutes` on the command line; 0 = never). Chrome shuts down in order (SIGINT), so the profile keeps cookies and logins, and the Bot's next browser or screen call reopens it. A screen is never closed while it is watched, while that Bot has a request in flight, or while it has a running background job. Before a new screen starts with less than `SWARM_BROWSER_MIN_FREE_MB` (default 450) of free memory, the least recently used idle screen of another Bot (unused for at least a minute, same guards) closes first. Settings, Computer keeps closed browsers in Screens in use ("Browser closed · logins kept"); watching one never reopens it. With this, any number of Bots can have a browser on a 2 GB VM as long as about three are in use at the same time.

## Not yet verified

- **Behaviour under many concurrent sign-ups on Fly.** The worker runs 5 at a time; 50 concurrent sign-ups were only tested with the fake driver.
