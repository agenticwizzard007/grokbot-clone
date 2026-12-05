/**
 * PAR-35: record why this server process started.
 *
 * One singleton row in boot_heartbeats describes the running process: its boot id, revision, a heartbeat
 * refreshed at most once per 60 s from tickProactive (with a memory sample), and a stop marker written
 * from the 'exit' event (code 0 after the SIGTERM/SIGINT/SIGHUP handler is a clean stop, anything else a crash).
 * On the next boot the previous row is classified:
 *   clean marker            -> 'deploy' when the revision changed, else 'clean_stop'
 *   crash marker            -> 'crash' (exit code and uncaught error origin in detail)
 *   no marker, heartbeat < 2 min old -> 'oom_suspected' when the last sample was near the memory limit, else 'crash_or_kill'
 *   no marker, older heartbeat       -> 'machine_restart' when the machine booted after it, else 'unknown'
 * It logs one "[boot] ..." line and writes one gate_observations row (flag 'boot'). Nothing here throws.
 */
import fs from 'node:fs';
import os from 'node:os';
import { db, now } from '../db.js';
import { newId } from './ids.js';
import { redactText } from '../activity/redact.js';
import { flagMode, observe, SYSTEM_USER_ID } from './flags.js';

export type BootReason = 'deploy' | 'clean_stop' | 'crash' | 'oom_suspected' | 'crash_or_kill' | 'machine_restart' | 'unknown';
export type MemorySample = { rss: number; heapUsed: number; sysTotal: number; sysFree: number; cgroupCurrent?: number; cgroupMax?: number };
export type BootRow = {
  boot_id: string; revision: string | null; started_at: number; heartbeat_at: number; info: string | null;
  stop_kind: string | null; stop_code: number | null; stop_signal: string | null; stop_detail: string | null; stopped_at: number | null;
};

const HEARTBEAT_EVERY_MS = 60_000;
const FRESH_HEARTBEAT_MS = 2 * 60_000;
const NEAR_MEMORY_LIMIT = 0.9;

let bootId: string | undefined;
let lastHeartbeatAt = 0;
let stopSignal: string | undefined;
let crash: { origin: string; name: string; message: string } | undefined;
let listening = false;

function readNumber(file: string): number | undefined {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch { return undefined; }
}

export function memorySample(): MemorySample {
  const m = process.memoryUsage();
  // cgroup v2 first, then v1. An unlimited cgroup reads 'max' (v2) or a huge number (v1); both are ignored.
  const max = readNumber('/sys/fs/cgroup/memory.max') ?? readNumber('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  const current = readNumber('/sys/fs/cgroup/memory.current') ?? readNumber('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  const sample: MemorySample = { rss: m.rss, heapUsed: m.heapUsed, sysTotal: os.totalmem(), sysFree: os.freemem() };
  if (max && max < 2 ** 60 && current) Object.assign(sample, { cgroupCurrent: current, cgroupMax: max });
  return sample;
}

/** True when the sample shows the process or machine within 10 % of its memory limit. */
export function nearMemoryLimit(s: Partial<MemorySample> | undefined): boolean {
  if (!s) return false;
  if (s.cgroupCurrent && s.cgroupMax && s.cgroupCurrent / s.cgroupMax >= NEAR_MEMORY_LIMIT) return true;
  return !!(s.sysTotal && s.sysFree !== undefined && (s.sysTotal - s.sysFree) / s.sysTotal >= NEAR_MEMORY_LIMIT);
}

function readRevision(): string | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(new URL('../release-manifest.json', import.meta.url), 'utf8'));
    if (typeof manifest.revision === 'string' && /^[a-f0-9]{40}$/.test(manifest.revision)) return manifest.revision;
  } catch { /* development and tests have no release manifest */ }
  const fromEnv = process.env.SWARM_BUILD_REVISION;
  return fromEnv && /^[a-f0-9]{40}$/.test(fromEnv) ? fromEnv : null;
}

function machineInfo() {
  // Fly identifiers are not secrets; they let a restart be matched to Fly machine events.
  const pick = (k: string) => process.env[k] || undefined;
  return { flyMachineId: pick('FLY_MACHINE_ID'), flyMachineVersion: pick('FLY_MACHINE_VERSION'), flyImageRef: pick('FLY_IMAGE_REF'), flyRegion: pick('FLY_REGION'), pid: process.pid };
}

const parse = (text: string | null) => { try { return text ? JSON.parse(text) : undefined; } catch { return undefined; } };

/** Pure classification of the previous process from its row. */
export function classifyBoot(prev: BootRow | undefined, ctx: { now: number; revision: string | null; machineBootedAt: number }): {
  reason: BootReason; heartbeatAgeS: number | null; machineBootedAfterHeartbeat: boolean | null;
} {
  if (!prev) return { reason: 'unknown', heartbeatAgeS: null, machineBootedAfterHeartbeat: null };
  const age = Math.max(0, ctx.now - prev.heartbeat_at);
  const heartbeatAgeS = Math.round(age / 1000);
  const machineBootedAfterHeartbeat = ctx.machineBootedAt > prev.heartbeat_at;
  let reason: BootReason;
  if (prev.stop_kind === 'clean') reason = prev.revision && ctx.revision && prev.revision !== ctx.revision ? 'deploy' : 'clean_stop';
  else if (prev.stop_kind === 'crash') reason = 'crash';
  else if (age < FRESH_HEARTBEAT_MS) reason = nearMemoryLimit(parse(prev.info)?.memory) ? 'oom_suspected' : 'crash_or_kill';
  else reason = machineBootedAfterHeartbeat ? 'machine_restart' : 'unknown';
  return { reason, heartbeatAgeS, machineBootedAfterHeartbeat };
}

/** Called by the existing SIGTERM/SIGINT/SIGHUP handler just before it exits. */
export function noteStopSignal(signal: string) {
  stopSignal = signal;
}

/** Writes the stop marker for this process. Runs from the 'exit' event; exported for tests. */
export function markExit(code: number | string | null | undefined, time = now()) {
  try {
    if (!bootId || !db.open) return;
    const exitCode = typeof code === 'number' ? code : Number(code ?? 0) || 0;
    const kind = exitCode === 0 ? 'clean' : 'crash';
    db.prepare('UPDATE boot_heartbeats SET stop_kind=?,stop_code=?,stop_signal=?,stop_detail=?,stopped_at=? WHERE singleton=1 AND boot_id=?')
      .run(kind, exitCode, stopSignal ?? null, crash ? JSON.stringify(crash) : null, time, bootId);
  } catch { /* exiting: nothing useful to do */ }
}

function noteCrash(error: unknown, origin: string) {
  const e = error as { name?: unknown; message?: unknown } | undefined;
  crash = { origin, name: String(e?.name ?? typeof error).slice(0, 80), message: redactText(String(e?.message ?? error)).slice(0, 300) };
}

/** Refreshes this process's heartbeat at most once per 60 s. Called from tickProactive; never throws. */
export function bootHeartbeat(time = now()): boolean {
  try {
    if (!bootId || !db.open || time - lastHeartbeatAt < HEARTBEAT_EVERY_MS) return false;
    lastHeartbeatAt = time;
    const info = JSON.stringify({ ...machineInfo(), memory: memorySample() });
    db.prepare('UPDATE boot_heartbeats SET heartbeat_at=?,info=? WHERE singleton=1 AND boot_id=?').run(time, info, bootId);
    return true;
  } catch (e) {
    console.warn('[boot] heartbeat failed:', (e as Error)?.message ?? String(e));
    return false;
  }
}

export type BootRecord = { reason: BootReason; previousRevision: string | null; heartbeatAgeS: number | null; bootId: string };

/**
 * Classifies the previous process, logs one line, writes one observation and claims the heartbeat row.
 * `listen: false` (tests) skips the process 'exit' and uncaught error listeners. Never throws.
 */
export function recordBoot(opts: { now?: number; revision?: string | null; uptimeSec?: number; listen?: boolean } = {}): BootRecord | null {
  try {
    if (flagMode('boot', SYSTEM_USER_ID) === 'off' || !db.open) return null;
    const time = opts.now ?? now();
    const revision = opts.revision !== undefined ? opts.revision : readRevision();
    const machineBootedAt = time - (opts.uptimeSec ?? os.uptime()) * 1000;
    const prev = db.prepare('SELECT * FROM boot_heartbeats WHERE singleton=1').get() as BootRow | undefined;
    const { reason, heartbeatAgeS, machineBootedAfterHeartbeat } = classifyBoot(prev, { now: time, revision, machineBootedAt });
    const id = newId('boot');
    const info = { ...machineInfo(), memory: memorySample() };
    db.prepare(`INSERT INTO boot_heartbeats(singleton,boot_id,revision,started_at,heartbeat_at,info) VALUES (1,?,?,?,?,?)
      ON CONFLICT(singleton) DO UPDATE SET boot_id=excluded.boot_id,revision=excluded.revision,started_at=excluded.started_at,
      heartbeat_at=excluded.heartbeat_at,info=excluded.info,stop_kind=NULL,stop_code=NULL,stop_signal=NULL,stop_detail=NULL,stopped_at=NULL`)
      .run(id, revision, time, time, JSON.stringify(info));
    bootId = id; lastHeartbeatAt = time; stopSignal = undefined; crash = undefined;
    if (opts.listen !== false && !listening) {
      listening = true;
      // 'uncaughtExceptionMonitor' observes without changing Node's default crash behavior.
      process.on('uncaughtExceptionMonitor', noteCrash);
      process.on('exit', code => markExit(code));
    }
    const previousRevision = prev?.revision ?? null;
    console.log(`[boot] reason=${reason} previous_revision=${previousRevision ?? 'none'} heartbeat_age_s=${heartbeatAgeS ?? 'none'}`);
    const previous = prev ? {
      bootId: prev.boot_id, revision: prev.revision, startedAt: prev.started_at, heartbeatAt: prev.heartbeat_at,
      stopKind: prev.stop_kind, exitCode: prev.stop_code, signal: prev.stop_signal, error: parse(prev.stop_detail), stoppedAt: prev.stopped_at,
      memory: parse(prev.info)?.memory, flyMachineVersion: parse(prev.info)?.flyMachineVersion,
    } : null;
    observe({ flag: 'boot', kind: 'boot', decision: reason, userId: SYSTEM_USER_ID,
      detail: { reason, heartbeatAgeS, machineBootedAfterHeartbeat, revision, previous, current: info } });
    return { reason, previousRevision, heartbeatAgeS, bootId: id };
  } catch (e) {
    console.warn('[boot] boot reason not recorded:', (e as Error)?.message ?? String(e));
    return null;
  }
}
