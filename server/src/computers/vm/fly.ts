import { env } from '../../env.js';
import type { VmDriver, VmInfo, VmSpec, VmState } from './driver.js';

/**
 * Fly.io Machines (Firecracker microVMs) through the Machines API.
 * One app (FLY_VM_APP) holds every user's VM. Each VM gets a volume mounted at /home/agent
 * (the Bots' files and browser profiles survive restarts and image updates), the pairing token as
 * a file, and metadata linking it back to our VM and user ids.
 *
 * Needs FLY_API_TOKEN (a token scoped to FLY_VM_APP) and an image built from infra/vm-image.
 */

class FlyError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  if (!env.flyApiToken || !env.flyApp) throw new Error('Cloud VMs need FLY_API_TOKEN and FLY_VM_APP.');
  const r = await fetch(`${env.flyApiBase}/v1/apps/${encodeURIComponent(env.flyApp)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.flyApiToken}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await r.text();
  if (!r.ok) throw new FlyError(`Fly ${method} ${path.split('?')[0]}: ${r.status} ${text.slice(0, 300)}`, r.status);
  return (text ? JSON.parse(text) : {}) as T;
}

const gone = (e: unknown) => e instanceof FlyError && e.status === 404;
/** Fly refuses to start a machine while its config update is still replacing it (412 failed_precondition). */
const replacing = (e: unknown) => e instanceof FlyError && (e.status === 412 || /getting replaced|failed_precondition/i.test(e.message));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** How long an image replace may take (the image pull dominates: about 20 s measured) and how often to poll. */
export const flyTiming = { settleMs: 120_000, pollMs: 2_000 };
const BUSY = new Set(['replacing', 'updating', 'created', 'starting', 'stopping', 'suspending']);

/**
 * Wait until a machine leaves Fly's transitional states, preferring Fly's wait endpoint (bound to an instance,
 * when known) and polling the machine as a fallback. Returns the settled machine; throws after flyTiming.settleMs.
 */
async function settled(id: string, opts: { state?: 'stopped'; instanceId?: string } = {}): Promise<any> {
  const deadline = Date.now() + flyTiming.settleMs;
  for (;;) {
    const left = deadline - Date.now();
    if (opts.state && opts.instanceId && left > 1000) {
      // Fly's wait endpoint accepts at most 60 s. A failure here (timeout, older API) falls back to polling.
      await api('GET', `/machines/${id}/wait?state=${opts.state}&instance_id=${encodeURIComponent(opts.instanceId)}&timeout=${Math.max(1, Math.min(60, Math.floor(left / 1000)))}`).catch(() => {});
    }
    const m = await api('GET', `/machines/${id}`);
    const instanceOk = !opts.instanceId || !m.instance_id || m.instance_id === opts.instanceId;
    if (opts.state ? m.state === opts.state && instanceOk : !BUSY.has(m.state)) return m;
    if (Date.now() >= deadline) throw new Error(`The computer is still ${m.state === 'replacing' || m.state === 'updating' ? 'updating' : m.state}. Try again in a minute.`);
    await sleep(Math.min(flyTiming.pollMs, Math.max(0, deadline - Date.now())));
  }
}

const STATES: Record<string, VmState> = {
  created: 'creating', starting: 'starting', started: 'started', stopping: 'stopping', stopped: 'stopped',
  suspending: 'suspending', suspended: 'suspended', destroying: 'destroying', destroyed: 'destroyed', replacing: 'updating', updating: 'updating',
};

const info = (m: any): VmInfo => ({
  id: m.id,
  state: STATES[m.state] ?? 'unknown',
  vmId: m.config?.metadata?.swarm_vm,
  userId: m.config?.metadata?.swarm_user,
  image: m.config?.image,
  memoryMb: m.config?.guest?.memory_mb,
});

export const flyDriver: VmDriver = {
  name: 'fly',

  async create(spec: VmSpec) {
    const region = spec.region || undefined;
    // A returning user's kept disk is reused (their Bots' logins and files); otherwise a new one.
    const kept = spec.volumeId ? await api<{ id: string; region: string; state: string }>('GET', `/volumes/${spec.volumeId}`).catch(() => null) : null;
    const volume = kept && kept.state !== 'destroyed' ? kept : await api<{ id: string; region: string }>('POST', '/volumes', { name: 'agent_home', size_gb: spec.volumeGb, region, encrypted: true });
    try {
      const m = await api<{ id: string }>('POST', '/machines', {
        name: `sw-${spec.vmId.replace(/[^a-zA-Z0-9-]/g, '').toLowerCase()}`,
        region: volume.region,
        config: {
          image: spec.image,
          guest: { cpu_kind: 'shared', cpus: spec.cpus, memory_mb: spec.memoryMb },
          env: { SWARM_SERVER: spec.serverUrl },
          files: [{ guest_path: '/run/swarm/token', raw_value: Buffer.from(spec.token).toString('base64') }],
          mounts: [{ volume: volume.id, path: '/home/agent' }],
          metadata: { swarm_vm: spec.vmId, swarm_user: spec.userId },
          restart: { policy: 'on-failure', max_retries: 5 },
        },
      });
      return { id: m.id, volumeId: volume.id };
    } catch (e) {
      if (volume !== kept) await api('DELETE', `/volumes/${volume.id}`).catch(() => {});
      throw e;
    }
  },

  async archive(id) {
    let m: any;
    try { m = await api('GET', `/machines/${id}`); } catch (e) { if (gone(e)) return {}; throw e; }
    const volumeId = m?.config?.mounts?.[0]?.volume as string | undefined;
    await api('DELETE', `/machines/${id}?force=true`).catch((e) => { if (!gone(e)) throw e; });
    return { volumeId };
  },

  async destroyVolume(volumeId) {
    await api('DELETE', `/volumes/${volumeId}`).catch((e) => { if (!gone(e)) throw e; });
  },

  async start(id) {
    for (let attempt = 1; ; attempt++) {
      try { await api('POST', `/machines/${id}/start`); return; }
      catch (e) {
        if (gone(e)) throw Object.assign(new Error('VM not found'), { gone: true });
        // A just-applied image or config update is still replacing the machine: wait for it to settle, then start.
        if (!replacing(e) || attempt >= 3) throw e;
        const m = await settled(id);
        if (m.state === 'started') return;
      }
    }
  },

  async settle(id) {
    try { return info(await settled(id)); }
    catch (e) { if (gone(e)) return null; throw e; }
  },

  async suspend(id) { await api('POST', `/machines/${id}/suspend`); },

  async stop(id) { await api('POST', `/machines/${id}/stop`, {}); },

  async destroy(id) {
    let m: any;
    try { m = await api('GET', `/machines/${id}`); } catch (e) { if (gone(e)) return; throw e; }
    await api('DELETE', `/machines/${id}?force=true`).catch((e) => { if (!gone(e)) throw e; });
    for (const mount of m?.config?.mounts ?? []) await api('DELETE', `/volumes/${mount.volume}`).catch(() => {});
  },

  async get(id) {
    try { const m = await api('GET', `/machines/${id}`); return m.state === 'destroyed' ? null : info(m); }
    catch (e) { if (gone(e)) return null; throw e; }
  },

  async list() {
    const ms = await api<any[]>('GET', '/machines');
    return ms.filter((m) => m.config?.metadata?.swarm_vm && m.state !== 'destroyed').map(info);
  },

  async setImage(id, image) {
    const m = await api('GET', `/machines/${id}`);
    if (m.config?.image === image) return;
    // Never turn an image update into a restart of a live machine. Preserve the full config,
    // including the volume mount, token file and metadata, and wait for stop to actually finish.
    let state = m.state;
    if (!['stopped', 'stopping', 'suspended', 'suspending'].includes(state)) throw new Error('VM must be asleep before its image can be updated.');
    const wait = (target: string) => api('GET', `/machines/${id}/wait?state=${target}&instance_id=${encodeURIComponent(m.instance_id)}&timeout=60`);
    if (state === 'suspending') { await wait('suspended'); state = 'suspended'; }
    if (state === 'suspended') await api('POST', `/machines/${id}/stop`, {});
    if (state !== 'stopped') await wait('stopped');
    const updated = await api<{ instance_id?: string }>('POST', `/machines/${id}`, { config: { ...m.config, image }, skip_launch: true });
    // Fly accepts the update before the replace (including the image pull) finishes; starting earlier fails with
    // 412 "machine getting replaced". Wait for the new instance to reach stopped.
    await settled(id, { state: 'stopped', instanceId: updated?.instance_id });
  },

  async resize(id, memoryMb, cpus) {
    const m = await api('GET', `/machines/${id}`);
    // The Machines API replaces the whole config. Stop a suspended machine first, and keep it down
    // (skip_launch): it boots with the new size the next time it's needed.
    if (m.state === 'suspended') { await api('POST', `/machines/${id}/stop`, {}); await api('GET', `/machines/${id}/wait?state=stopped&instance_id=${m.instance_id}&timeout=60`).catch(() => {}); }
    await api('POST', `/machines/${id}`, { config: { ...m.config, guest: { ...m.config.guest, cpus, memory_mb: memoryMb } }, skip_launch: true });
  },
};
