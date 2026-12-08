import { assertLegacyWorkOpen, legacyWorkHeld, withLegacyWork } from '../security/legacy-work.js';
import { localAccess } from './local-access.js';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { hub } from '../lib/hub.js';
import { getLive, setLive } from '../store.js';
import { newId } from '../lib/ids.js';
import type { ComputerState } from '../types.js';
import { keepCloudBrowsersWarm, companionConnected, createPairing, dropCompanion, localProvider, revokeVmTokens, setComputerStateSource, waitForCompanion } from './local.js';
import { ComputerError, ComputerNotReady, type ComputerProvider } from './types.js';
import { BROWSER_TOOLS } from './browser-tools.js';
import { probeLease } from './browser-probe-lease.js';
import { vmAllowed } from './vm-access.js';
import type { VmDriver } from './vm/driver.js';
import { fakeDriver } from './vm/fake.js';
import { flyDriver } from './vm/fly.js';
import { botUsedComputerSince, computerBotsBusy, lastAgentComputerUse, noteAgentComputerUse, PREWARM_RECENT_MS } from './agent-use.js';
import { isDraining } from '../lifecycle/shutdown.js';

/**
 * Cloud VMs (COMPUTER_PROVIDER=cloudvm): every user gets exactly one VM, created automatically
 * through a provider API (VM_DRIVER: Fly.io Machines, or local fake VMs for dev and tests).
 * Inside it the companion runs in --multi mode: each Bot has its own screen (X display), its own
 * Chrome profile and its own folder; the user's Bots share the machine and its shell user.
 *
 * The companion connects out to this server with a token bound to the VM, so the transport,
 * live viewer and tools are the ones in local.ts. This module owns the VM lifecycle:
 * create → boot → (idle) suspend → resume → destroy, and sizing (memory grows with the Bot count).
 *
 * Only agents create or wake a VM: an agent computer tool call (screenshot, click, type, key, scroll, drag,
 * open_browser, browser_*, shell) or a background computer job tool (computers/jobs.ts), both through
 * screen() below. A VM is created lazily on the first such call. Sign-up, Bot setup, deploys, Settings, the
 * /api/computer/ensure route, the live viewer and page views never create, start or resume one, and viewers
 * don't keep one awake (idle.ts). Accounts left out by VM_ALLOWED_USERS never get a VM (vm-access.ts, index.ts).
 */

export const driver: VmDriver = env.vmDriver === 'fake' ? fakeDriver : flyDriver;

db.exec(`
CREATE TABLE IF NOT EXISTS vms (
  vm_id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE REFERENCES users(id) ON DELETE SET NULL,
  driver TEXT NOT NULL,
  ext_id TEXT,
  status TEXT NOT NULL DEFAULT 'creating',
  error TEXT,
  image TEXT,
  memory_mb INTEGER,
  cpus INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);`);
// The VM's disk (Bots' files, browser profiles): kept when a long-idle VM is archived.
try { db.exec('ALTER TABLE vms ADD COLUMN volume_id TEXT'); } catch { /* exists */ }
// Why the VM last went to sleep ('manual' = the user suspended it): pre-wake never undoes a manual suspend.
try { db.exec('ALTER TABLE vms ADD COLUMN sleep_reason TEXT'); } catch { /* exists */ }

export interface VmRow {
  vm_id: string; user_id: string | null; driver: string; ext_id: string | null; volume_id: string | null; sleep_reason?: string | null; status: string; error: string | null;
  image: string | null; memory_mb: number | null; cpus: number | null; created_at: number; updated_at: number;
}

export const vmFor = (userId: string) => db.prepare('SELECT * FROM vms WHERE user_id=?').get(userId) as VmRow | undefined;

const BOOT_TIMEOUT_MS = Number(process.env.VM_BOOT_TIMEOUT_SEC ?? 240) * 1000;
const IMAGE_UPDATE_ON_SLEEP = process.env.VM_IMAGE_UPDATE_ON_SLEEP === '1';
const IMAGE_UPDATE_ON_WAKE = process.env.VM_IMAGE_UPDATE_ON_WAKE === '1';
/** A failed wake-time image update boots the old image; the next attempt waits this long (one cold boot per try). */
const IMAGE_UPDATE_RETRY_MS = Number(process.env.VM_IMAGE_UPDATE_RETRY_MIN ?? 60) * 60_000;
const imageUpdateFailedAt = new Map<string, number>();

/** Running background computer jobs keep the VM awake (set by computers/jobs.ts; avoids an import cycle). */
let jobsRunning: (userId: string) => number = () => 0;
export function setBackgroundJobSource(fn: (userId: string) => number) { jobsRunning = fn; }
export const backgroundJobsRunning = (userId: string) => jobsRunning(userId) > 0;

/** Why this VM must stay awake now, or null (idle suspend; see idle.ts). Viewers don't count. */
export function vmBusy(userId: string): string | null {
  const probe = probeLease(env.dbPath, userId);
  if (probe) return `a ${probe.mode} browser latency probe is running`;
  const busyBots = computerBotsBusy(userId);
  if (busyBots.length) keepCloudBrowsersWarm(userId, busyBots);
  const jobs = jobsRunning(userId);
  if (jobs) return `${jobs} background job${jobs === 1 ? '' : 's'} running`;
  if (busyBots.length) {
    return 'an agent turn that uses the computer is running';
  }
  return null;
}

const COMPUTER_TOOL = "(tool GLOB 'browser_*' OR tool GLOB 'computer_*' OR tool IN ('open_browser','shell'))";

/** A chat turn the user is watching: not a routine, follow-up, bot-to-bot, room, workflow, learning or internal job. */
function userFacingChat(trigger: any): boolean {
  if (!trigger || !['user', 'resume', 'system'].includes(trigger.type)) return false;
  return trigger.audience !== 'internal' && !trigger.roomId && !trigger.workflowId && !trigger.proactiveSlotKey
    && !trigger.routineId && !trigger.routineRunId && !trigger.waitId && !trigger.coordinationRequestId && !trigger.coordinationWakeId;
}

/**
 * Start waking while the job prepares its model request. Scoped so a VM is not woken for turns that won't use it:
 * only user-facing chat turns of Bots that used the computer in the last PREWARM_RECENT_MS, only an existing VM
 * that idle suspend put to sleep (never one the user suspended, an archived one, or a new one), and the pre-wake
 * itself never counts as computer use, so it neither keeps the VM awake nor extends the idle clock.
 */
export async function prewarmComputerJob(userId: string, botId: string, jobId: string, at = Date.now()) {
  // Parked durable runs retain their VM lease, but must not start browser work until beginJob resumes them.
  const runnable = () => !isDraining() && env.computerProvider === 'cloudvm' && vmAllowed(userId)
    && !localAccess(userId).enabled && !legacyWorkHeld(userId)
    && db.prepare("SELECT 1 FROM agent_jobs WHERE id=? AND user_id=? AND bot_id=? AND state='running' AND parked_at IS NULL").get(jobId, userId, botId);
  if (!runnable()) return;
  const job = db.prepare('SELECT trigger FROM agent_jobs WHERE id=?').get(jobId) as { trigger: string } | undefined;
  let trigger: any; try { trigger = JSON.parse(job?.trigger ?? 'null'); } catch { return; }
  if (!userFacingChat(trigger)) return;
  const since = at - PREWARM_RECENT_MS;
  const recent = botUsedComputerSince(userId, botId, since)
    || db.prepare(`SELECT 1 FROM tool_dispatches WHERE bot_id=? AND created_at>=? AND ${COMPUTER_TOOL} LIMIT 1`).get(botId, since)
    || db.prepare(`SELECT 1 FROM job_checkpoint_steps WHERE job_id=? AND started_at>=? AND ${COMPUTER_TOOL} LIMIT 1`).get(jobId, since);
  if (!recent) return;
  const vm = vmFor(userId);
  if (!vm?.ext_id || vm.status === 'archived' || vm.status === 'error') return;
  if (['suspending', 'suspended', 'stopped'].includes(vm.status) && vm.sleep_reason === 'manual') return;
  await ensureVm(userId);
  if (!runnable()) return;
  keepCloudBrowsersWarm(userId, [botId]);
  const screen = await localProvider.screen(userId, botId);
  if (runnable()) await screen.browser?.('browser_tabs', { action: 'list' });
}

/** Last agent activity on the VM, or when it last changed state (woke up): the idle clock starts there. */
export const vmLastActivity = (userId: string) => Math.max(lastAgentComputerUse(userId), vmFor(userId)?.updated_at ?? 0);

/** Memory and CPUs for a user's VM: a base plus one screen per Bot, up to VM_MAX_MEMORY_MB (Fly allows 2 GB per shared vCPU). */
export function sizeFor(userId: string): { memoryMb: number; cpus: number } {
  const bots = (db.prepare("SELECT COUNT(*) n FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 AND COALESCE(kind,'agent')<>'room'").get(userId) as { n: number }).n;
  let memoryMb = Math.ceil((env.vmBaseMemoryMb + Math.max(1, bots) * env.vmScreenMemoryMb) / 256) * 256;
  // Capped (VM_MAX_MEMORY_MB, default 2048): Fly only suspends machines of 2 GB or less, and idle suspend must work.
  if (env.vmMaxMemoryMb > 0) memoryMb = Math.max(256, Math.min(memoryMb, Math.floor(env.vmMaxMemoryMb / 256) * 256));
  // Shared vCPUs come in 1, 2, 4 or 8, each allowing up to 2 GB.
  const cpus = [1, 2, 4, 8].find((c) => c >= env.vmCpus && c * 2048 >= memoryMb) ?? 8;
  memoryMb = Math.min(memoryMb, cpus * 2048);
  return { memoryMb, cpus };
}

function setStatus(vmId: string, status: string, extra: { error?: string | null; ext_id?: string | null } = {}) {
  db.prepare('UPDATE vms SET status=?, error=?, ext_id=COALESCE(?, ext_id), updated_at=? WHERE vm_id=?').run(status, extra.error ?? null, extra.ext_id ?? null, now(), vmId);
  const row = db.prepare('SELECT user_id FROM vms WHERE vm_id=?').get(vmId) as { user_id: string | null } | undefined;
  if (row?.user_id && !localAccess(row.user_id).enabled) hub.emit(row.user_id, { type: 'computer', state: state(row.user_id) });
}

const STATUS: Record<string, ComputerState['status']> = {
  creating: 'creating', starting: 'starting', resuming: 'resuming', running: 'running', suspending: 'suspending',
  suspended: 'suspended', stopped: 'stopped', error: 'error',
  // Moving to a new image before a wake: shown as starting.
  updating: 'starting',
  // Archived: the VM was deleted after a long sleep; its disk is kept and a new VM boots on it when needed.
  archived: 'suspended',
};

function state(userId: string): ComputerState {
  const vm = vmFor(userId);
  const connected = companionConnected(userId);
  const asleep = vm && ['suspending', 'suspended', 'stopped', 'archived'].includes(vm.status);
  const status: ComputerState['status'] = !vm ? 'absent' : connected && !asleep ? 'running' : STATUS[vm.status] ?? 'starting';
  return {
    status,
    orgoId: null,
    error: vm?.status === 'error' ? vm.error : null,
    screens: connected ? localProvider.state(userId).screens : [],
    provider: 'cloudvm',
    device: null,
  };
}
if (env.computerProvider === 'cloudvm') setComputerStateSource(state);

// ---------- lifecycle ----------

const inflight = new Map<string, Promise<VmRow>>();

/** Shown on the running step while a wake also moves the VM to a new image (one cold boot, mostly the image pull). */
export const UPDATING_DETAIL = 'Updating your computer, about 30 s';
/** Boot to companion takes about 5 s; past this, look at the machine instead of waiting out the boot timeout. */
const ONLINE_CHECK_MS = Number(process.env.VM_ONLINE_CHECK_SEC ?? 20) * 1000;
const wakeListeners = new Map<string, Set<(detail: string) => void>>();
/** Tell the steps waiting on this account's computer what the wake is doing. */
function wakeProgress(userId: string, detail: string) {
  for (const listener of wakeListeners.get(userId) ?? []) { try { listener(detail); } catch { /* display only */ } }
}
export function onWakeProgress(userId: string, listener: (detail: string) => void) {
  const set = wakeListeners.get(userId) ?? new Set();
  set.add(listener); wakeListeners.set(userId, set);
  return () => { set.delete(listener); if (!set.size) wakeListeners.delete(userId); };
}
const settleVm = (id: string) => driver.settle ? driver.settle(id) : driver.get(id);

/**
 * Wait for the companion, but never silently for the whole boot timeout: if it has not connected after
 * ONLINE_CHECK_MS, look at the machine. One that is stopped or suspended (a start the provider dropped) is
 * started again, and one still updating is first allowed to settle.
 */
async function waitOnline(userId: string, vmId: string, extId: string): Promise<boolean> {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (let restarts = 0; ;) {
    if (await waitForCompanion(userId, Math.max(0, Math.min(ONLINE_CHECK_MS, deadline - Date.now())))) return true;
    if (Date.now() >= deadline) return false;
    let m = await driver.get(extId);
    assertLegacyWorkOpen(userId);
    if (!m) throw new Error('The computer was removed while it was starting.');
    if (m.state === 'updating') {
      setStatus(vmId, 'updating');
      wakeProgress(userId, UPDATING_DETAIL);
      m = await settleVm(extId);
      assertLegacyWorkOpen(userId);
      if (!m) throw new Error('The computer was removed while it was updating.');
    }
    if (['stopped', 'suspended'].includes(m.state)) {
      if (restarts++ >= 2) return false;
      console.warn(`[cloudvm] VM for user=${userId} is ${m.state} while waking; starting it again`);
      setStatus(vmId, m.state === 'suspended' ? 'resuming' : 'starting');
      await driver.start(extId);
    }
  }
}

/** Make sure the user's VM exists, is running and its companion is connected. One VM per user, always. */
export function ensureVm(userId: string): Promise<VmRow> {
  return withLegacyWork(userId, () => ensureVmOpen(userId));
}

function ensureVmOpen(userId: string): Promise<VmRow> {
  const existing = inflight.get(userId);
  if (existing) return existing;
  const p = (async () => {
    let vm = vmFor(userId);
    if (vm?.ext_id && companionConnected(userId) && vm.status === 'running') return vm;
    if (!vm) {
      // The UNIQUE user_id makes a second VM for the same user impossible, even across retries.
      const vmId = newId('vm');
      db.prepare('INSERT INTO vms(vm_id,user_id,driver,status,image,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(vmId, userId, driver.name, 'creating', env.vmImage, now(), now());
      vm = vmFor(userId)!;
      if (!localAccess(userId).enabled) hub.emit(userId, { type: 'computer', state: state(userId) });
    }
    try {
      if (!vm.ext_id) {
        // Adopt a VM created before a crash rather than making a second one.
        const adopted = (await driver.list()).find((v) => v.vmId === vm!.vm_id);
        assertLegacyWorkOpen(userId);
        if (adopted) setStatus(vm.vm_id, 'starting', { ext_id: adopted.id });
        else {
          const size = sizeFor(userId);
          const restoring = vm.status === 'archived' && vm.volume_id;
          if (restoring) setStatus(vm.vm_id, 'starting');
          revokeVmTokens(vm.vm_id);
          const token = createPairing(userId, vm.vm_id);
          console.log(`[cloudvm] ${restoring ? 'restoring archived' : 'creating'} VM for user=${userId} (${size.memoryMb} MB, ${size.cpus} vCPU, ${driver.name})`);
          const created = await driver.create({ vmId: vm.vm_id, userId, token, serverUrl: env.serverUrl, image: env.vmImage, region: env.vmRegion || undefined, volumeGb: env.vmVolumeGb, volumeId: vm.volume_id ?? undefined, ...size });
          db.prepare('UPDATE vms SET memory_mb=?, cpus=?, image=?, volume_id=COALESCE(?, volume_id) WHERE vm_id=?').run(size.memoryMb, size.cpus, env.vmImage, created.volumeId ?? null, vm.vm_id);
          setStatus(vm.vm_id, 'starting', { ext_id: created.id });
        }
        vm = vmFor(userId)!;
      } else {
        let info = await driver.get(vm.ext_id);
        assertLegacyWorkOpen(userId);
        if (!info) {
          // Deleted outside Swarm: forget it and start over with a fresh VM.
          console.warn(`[cloudvm] VM ${vm.ext_id} for user=${userId} is gone; recreating`);
          db.prepare('UPDATE vms SET ext_id=NULL WHERE vm_id=?').run(vm.vm_id);
          inflight.delete(userId);
          return ensureVm(userId);
        }
        // A machine the provider is still replacing (an image or config update) cannot start yet: let it settle.
        if (info.state === 'updating') {
          setStatus(vm.vm_id, 'updating');
          wakeProgress(userId, UPDATING_DETAIL);
          info = await settleVm(vm.ext_id);
          assertLegacyWorkOpen(userId);
          if (!info) throw new Error('The computer was removed while it was updating.');
        }
        // Only replace an asleep machine's root image. A frozen background job must resume intact.
        const retryAt = (imageUpdateFailedAt.get(vm.vm_id) ?? -Infinity) + IMAGE_UPDATE_RETRY_MS;
        if (IMAGE_UPDATE_ON_WAKE && ['suspended', 'suspending', 'stopped', 'stopping'].includes(info.state)
            && (info.image ?? vm.image) !== env.vmImage && !backgroundJobsRunning(userId) && Date.now() >= retryAt) {
          dropCompanion(userId, 'computer updating');
          setStatus(vm.vm_id, 'updating');
          wakeProgress(userId, UPDATING_DETAIL);
          console.log(`[cloudvm] updating VM image for user=${userId} (${info.image ?? vm.image} → ${env.vmImage}) before waking it`);
          try {
            // Resolves once the provider has finished replacing the machine, so the start below is accepted.
            await driver.setImage(vm.ext_id, env.vmImage);
            assertLegacyWorkOpen(userId);
            db.prepare('UPDATE vms SET image=? WHERE vm_id=?').run(env.vmImage, vm.vm_id);
            imageUpdateFailedAt.delete(vm.vm_id);
            info = { ...info, state: 'stopped' };
          } catch (e: any) {
            if (legacyWorkHeld(userId)) throw e;
            // The update is optional; the computer is not. Boot the image the machine still has, and retry later.
            imageUpdateFailedAt.set(vm.vm_id, Date.now());
            console.warn(`[cloudvm] image update failed for user=${userId}; booting its current image: ${String(e?.message ?? e).slice(0, 300)}`);
            const current = await settleVm(vm.ext_id);
            assertLegacyWorkOpen(userId);
            if (!current) throw e;
            info = current;
            if (current.image) db.prepare('UPDATE vms SET image=? WHERE vm_id=?').run(current.image, vm.vm_id);
          }
        }
        if (info.state === 'suspended' || info.state === 'suspending') { setStatus(vm.vm_id, 'resuming'); await driver.start(vm.ext_id); }
        else if (info.state === 'stopped' || info.state === 'stopping' || info.state === 'creating') { setStatus(vm.vm_id, 'starting'); await driver.start(vm.ext_id); }
      }
      if (!(await waitOnline(userId, vm.vm_id, vm.ext_id!))) throw new Error('The computer started but did not come online in time.');
      setStatus(vm.vm_id, 'running');
      return vmFor(userId)!;
    } catch (e: any) {
      const msg = String(e?.message ?? e).slice(0, 300);
      console.warn(`[cloudvm] ensure failed for user=${userId}: ${msg}`);
      if (!legacyWorkHeld(userId)) setStatus(vm.vm_id, 'error', { error: msg });
      throw new ComputerNotReady(`Your Bots' computer couldn't start: ${msg}`, 503);
    }
  })();
  inflight.set(userId, p);
  p.finally(() => { if (inflight.get(userId) === p) inflight.delete(userId); }).catch(() => {});
  return p;
}

/** Freeze the user's VM (idle or on request). The next computer action resumes it. */
export async function suspendVm(userId: string, reason = 'manual') {
  return withLegacyWork(userId, () => suspendVmOpen(userId, reason));
}

async function suspendVmOpen(userId: string, reason = 'manual') {
  const vm = vmFor(userId);
  if (!vm?.ext_id || !['running', 'starting', 'resuming'].includes(vm.status)) return;
  db.prepare('UPDATE vms SET sleep_reason=? WHERE vm_id=?').run(reason, vm.vm_id);
  // Sleeping always suspends (memory and running processes kept). Opt in with VM_IMAGE_UPDATE_ON_SLEEP=1 to
  // instead stop a VM on an outdated image and move it to the current one; otherwise it moves to the new
  // image when it is archived after a long sleep (a fresh VM boots from the current image on its disk).
  if (IMAGE_UPDATE_ON_SLEEP && vm.image && vm.image !== env.vmImage && !backgroundJobsRunning(userId)) {
    console.log(`[cloudvm] stopping VM for user=${userId} to update its image (${vm.image} → ${env.vmImage}; ${reason})`);
    setStatus(vm.vm_id, 'suspending');
    try {
      await driver.stop(vm.ext_id);
      dropCompanion(userId, 'computer updating');
      assertLegacyWorkOpen(userId);
      await driver.setImage(vm.ext_id, env.vmImage);
      db.prepare('UPDATE vms SET image=? WHERE vm_id=?').run(env.vmImage, vm.vm_id);
      setStatus(vm.vm_id, 'stopped');
    } catch (e: any) {
      if (!legacyWorkHeld(userId)) setStatus(vm.vm_id, 'running', { error: String(e?.message ?? e) });
      throw e;
    }
    return;
  }
  console.log(`[cloudvm] suspending VM for user=${userId} (${reason})`);
  setStatus(vm.vm_id, 'suspending');
  try {
    try {
      await driver.suspend(vm.ext_id);
    } catch (e: any) {
      // Last resort: a VM the provider refuses to suspend must not stay on forever. Stop it instead (its disk
      // is kept; running programs and open windows are lost), but never while a background job runs.
      if (backgroundJobsRunning(userId)) throw e;
      console.error(`[cloudvm] SUSPEND FAILED for user=${userId} (${vm.memory_mb ?? '?'} MB); falling back to stop, disk kept: ${String(e?.message ?? e).slice(0, 300)}`);
      await driver.stop(vm.ext_id);
      dropCompanion(userId, 'computer stopped');
      setStatus(vm.vm_id, 'stopped');
      return;
    }
    // The frozen companion can't say goodbye; drop its connection so nobody waits on it.
    dropCompanion(userId, 'computer suspended');
    setStatus(vm.vm_id, 'suspended');
  } catch (e: any) {
    if (!legacyWorkHeld(userId)) setStatus(vm.vm_id, 'running', { error: String(e?.message ?? e) });
    throw e;
  }
}

/** Delete a VM and its disk (account deleted, or an orphan found by the reconcile loop). */
export async function destroyVm(vmId: string) {
  const owner = (db.prepare('SELECT user_id FROM vms WHERE vm_id=?').get(vmId) as { user_id: string | null } | undefined)?.user_id;
  return withLegacyWork(owner, () => destroyVmOpen(vmId));
}

async function destroyVmOpen(vmId: string) {
  const vm = db.prepare('SELECT * FROM vms WHERE vm_id=?').get(vmId) as VmRow | undefined;
  if (!vm) return;
  console.log(`[cloudvm] destroying VM ${vm.ext_id ?? '(not created)'} (user=${vm.user_id ?? 'none'})`);
  if (vm.ext_id) await driver.destroy(vm.ext_id);
  else if (vm.volume_id) await driver.destroyVolume(vm.volume_id); // archived: only the disk is left
  revokeVmTokens(vmId);
  if (vm.user_id) dropCompanion(vm.user_id, 'computer deleted');
  db.prepare('DELETE FROM vms WHERE vm_id=?').run(vmId);
  if (vm.user_id && !localAccess(vm.user_id).enabled) hub.emit(vm.user_id, { type: 'computer', state: state(vm.user_id) });
}

/**
 * Archive a long-sleeping VM: delete the VM itself (no more charges for it) but keep its disk.
 * The next computer task boots a fresh VM, from the current image, on the same disk.
 */
export async function archiveVm(userId: string) {
  return withLegacyWork(userId, () => archiveVmOpen(userId));
}

async function archiveVmOpen(userId: string) {
  const vm = vmFor(userId);
  if (!vm?.ext_id || !['suspended', 'stopped'].includes(vm.status)) return;
  console.log(`[cloudvm] archiving VM ${vm.ext_id} for user=${userId} (asleep since ${new Date(vm.updated_at).toISOString()}); keeping its disk`);
  const { volumeId } = await driver.archive(vm.ext_id);
  revokeVmTokens(vm.vm_id);
  db.prepare("UPDATE vms SET ext_id=NULL, volume_id=COALESCE(?, volume_id), status='archived', updated_at=? WHERE vm_id=?").run(volumeId ?? null, now(), vm.vm_id);
}

/** Grow (or shrink) the VM to fit the user's Bots: one screen each. Called while the VM sleeps; applies at its next boot. */
export async function resizeVm(userId: string) {
  return withLegacyWork(userId, () => resizeVmOpen(userId));
}

async function resizeVmOpen(userId: string) {
  const vm = vmFor(userId);
  if (!vm?.ext_id) return;
  const size = sizeFor(userId);
  if (size.memoryMb === vm.memory_mb && size.cpus === vm.cpus) return;
  console.log(`[cloudvm] resizing VM for user=${userId}: ${vm.memory_mb} → ${size.memoryMb} MB, ${size.cpus} vCPU`);
  await driver.resize(vm.ext_id, size.memoryMb, size.cpus);
  // A resized VM boots fresh next time (its suspended memory is discarded).
  db.prepare("UPDATE vms SET memory_mb=?, cpus=?, status='stopped', updated_at=? WHERE vm_id=?").run(size.memoryMb, size.cpus, now(), vm.vm_id);
}

// ---------- the provider ----------

export const PROMPT =
  "You have your own hosted cloud computer: a Linux desktop with Google Chrome (your own logged-in profile) and a bash shell, run by Swarm for you. It sleeps when idle and wakes on its own when you use it, so just use your tools; never ask the user to connect, start or wake a computer, and never suggest outside browser services. Your teammates (the user's other Bots) each have their own screen on the same machine. " +
  "For public information, use built-in web search or search_web/research_web and fetch_url without opening the computer. Use browser_* only for signing in, forms, booking, buying, posting, interactive or JS-only pages that fetch_url cannot read, or when the user asks to watch. The browser_* tools drive your Chrome through Playwright: browser_navigate to open a page, browser_snapshot to read it (every element has a ref, e.g. e12), then browser_click, browser_type, browser_fill_form, browser_select_option and browser_press_key on those refs; browser_tabs for tabs, browser_wait_for to wait for text, browser_file_upload for files on your computer, browser_take_screenshot to see the page. browser_navigate returns a compact page with URL, title and element refs. Clicks return changed elements; typing returns the field region. Work from those results. Use browser_find for omitted elements and browser_snapshot only when you need the complete page. A result saying the page is still loading is incomplete; wait for the specific text or element you need before relying on it. Do not navigate again just to observe the current page. Fill related fields together with browser_fill_form. When your CLI supports several tool calls in one turn, group independent observations and submit known actions in order; same-browser actions are serialized. Do not issue dependent actions until their targets are known. Check URL, title and ready state from the result instead of taking a screenshot after each browser step. Keep tasks to as few steps as possible. " +
  "Use the computer_* tools only for things outside the browser (other apps, system dialogs) or to look at your whole screen, and shell for commands and files (your folder is your shell's starting folder; files there persist). " +
  "For anything that runs longer than a minute or two (builds, downloads, data processing, test suites), start a background job with computer_job_start: it keeps running on your computer while you do other work and survives app restarts. Check it with computer_job_poll (status, exit code, last heartbeat; wait_seconds waits for it), read its output with computer_job_tail, list jobs with computer_job_list and stop one with computer_job_cancel. " +
  "CAPTCHAs and 'verify you are human' checks: never try to solve or get around them. When one appears, the system automatically asks the user to solve it on your screen and waits; you'll then be told to continue (or that it's still waiting, in which case tell the user and stop that step). Save finished deliverables (reports, notes, data) with save_file so they appear in the user's Library. To show an image or file from your computer in the chat (for example a chart you rendered to a png), call show_image or attach_file with its path.";

export const cloudvmProvider: ComputerProvider = {
  kind: 'cloudvm',
  capabilities: { shell: true, browser: true, jobs: true },
  promptLine: PROMPT,
  toolDescriptions: {
    computer_screenshot: 'Take a screenshot of your screen. Use this before acting on it.',
    computer_click: 'Click at pixel coordinates on your screen. Returns a fresh screenshot.',
    computer_type: 'Type text into whatever has keyboard focus on your screen. A newline presses Enter. Returns a fresh screenshot.',
    computer_key: 'Press a key or key combination on your screen, using X11 keysym names joined by "+", e.g. "Return", "Tab", "Escape", "BackSpace", "Page_Down", "ctrl+l" (Chrome address bar), "ctrl+t" (new tab), "ctrl+w" (close tab), "alt+Left" (back).',
    computer_scroll: 'Scroll the mouse wheel at a position on your screen.',
    computer_drag: 'Drag with the left mouse button from one point to another on your screen.',
    open_browser: 'Open a web page (http/https) in your Chrome on your screen and return a screenshot. For interactive work use browser_navigate; for reading or researching use web search, research_web or fetch_url.',
    shell: "Run a bash command on your cloud computer (as the Bots' user, in your own folder). Use for files, scripts, CLIs and quick data work. Output is truncated to 20k characters.",
  },

  state,
  async refresh(userId) {
    const vm = vmFor(userId);
    if (vm?.ext_id && !companionConnected(userId) && vm.status === 'running') {
      const info = await driver.get(vm.ext_id).catch(() => null);
      if (!info) setStatus(vm.vm_id, 'stopped');
      else if (info.state === 'suspended') setStatus(vm.vm_id, 'suspended');
      else if (info.state === 'stopped') setStatus(vm.vm_id, 'stopped');
    }
    return state(userId);
  },
  // Never wakes or creates a VM: only agents do, through screen() below (and background jobs, which use it).
  // A UI or route asking to "ensure" the computer gets a clear answer instead.
  ensure: async (userId) => {
    const vm = vmFor(userId);
    if (vm?.status === 'running' && companionConnected(userId)) return;
    throw new ComputerError('The computer wakes on its own when a Bot uses it.', 409);
  },
  suspend: (userId) => suspendVm(userId),

  // Agent computer tools: the one path that wakes a sleeping VM, and agent activity for idle suspend.
  async screen(userId, botId) {
    const started = performance.now();
    noteAgentComputerUse(userId);
    // The running step says what a slow wake is doing (an image update), instead of looking stuck.
    const stop = onWakeProgress(userId, detail => {
      const live = getLive(botId);
      if (live.isRunning && live.activity) setLive(botId, { activity: { ...live.activity, detail } });
    });
    try { await ensureVm(userId); } finally { stop(); }
    noteAgentComputerUse(userId);
    const screen = await localProvider.screen(userId, botId);
    const vmReadyMs = performance.now() - started;
    if (screen.browser) {
      const browser = screen.browser;
      screen.browser = async (tool, args) => {
        const result = await browser(tool, args);
        const measured = result as typeof result & { timing?: Record<string, number> };
        measured.timing = { ...measured.timing, vmReadyMs };
        if (process.env.SWARM_BROWSER_TIMING === '1') console.log('[cloud-browser-timing]', JSON.stringify({ tool: BROWSER_TOOLS.find(t => t.name === tool)?.name, timing: measured.timing }));
        return result;
      };
    }
    return screen;
  },
  peek: (userId, botId) => (companionConnected(userId) ? localProvider.peek(userId, botId) : Promise.resolve(null)),
  resetScreen: (userId, botId) => (companionConnected(userId) ? localProvider.resetScreen(userId, botId) : Promise.resolve({ ok: true as const, note: 'The computer is asleep.' })),
  screens: (userId) => localProvider.screens(userId),
  files: localProvider.files,

  // Watching never wakes the VM: an asleep VM closes the viewer (the UI says it wakes when an agent uses it).
  async viewer(client, userId, botId, mode, options) {
    const vm = vmFor(userId);
    if (!vm || ['suspending', 'suspended', 'stopped', 'archived'].includes(vm.status)) {
      try { client.close(4404, 'The computer is asleep. It wakes when an agent uses it.'); } catch { /* */ }
      return;
    }
    // Deploys briefly disconnect the companion while the VM remains awake. This is retryable.
    if (!companionConnected(userId)) {
      client.close(1013, 'Reconnecting to the computer.');
      return;
    }
    return localProvider.viewer(client, userId, botId, mode, options);

  },

  start() {
    // Lazy: idle.ts imports the agent loop, which imports the provider index.
    void import('../idle.js').then(({ startIdleWatcher }) => startIdleWatcher({
      computers: () => (db.prepare("SELECT user_id FROM vms WHERE user_id IS NOT NULL AND ext_id IS NOT NULL AND status='running'").all() as { user_id: string }[])
        .map((r) => ({ userId: r.user_id, status: 'running' })),
      suspend: (userId) => suspendVm(userId, 'idle'),
      busy: vmBusy,
      lastActivity: vmLastActivity,
    }));
    void import('./jobs.js').then(({ startComputerJobMonitor }) => startComputerJobMonitor());
    void import('../provisioning.js').then(({ startProvisioning }) => startProvisioning());
  },
};
