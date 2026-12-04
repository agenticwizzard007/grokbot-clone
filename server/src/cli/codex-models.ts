import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

/**
 * Exact Codex models as the installed Codex CLI reports them (`codex debug models --bundled`).
 * The bundled catalog ships inside the CLI binary: reading it needs no network, account or
 * credentials, so no account data is touched and nothing is invented here.
 */
export interface CodexCatalogModel {
  id: string;
  name: string;
  efforts: string[];
  defaultEffort: string | null;
  vision: boolean;
  /** The service tier id the CLI advertises for Fast mode, when the model has one. */
  fastTier?: string;
  /** The CLI's own description of each level, keyed by level id (for example ultra: "Maximum reasoning with automatic task delegation"). */
  effortNotes?: Record<string, string>;
}

// Every level the app can pass to `codex exec`. 'ultra' is Codex's level above max.
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const SLUG = /^[a-zA-Z0-9][a-zA-Z0-9._:[\]-]{0,119}$/;
const TIER = /^[a-z][a-z0-9_-]{0,39}$/;
const label = (value: unknown, fallback: string) => typeof value === 'string' && value.trim() ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 160) : fallback;

/** Pure: the CLI JSON to picker rows. Hidden models stay hidden; order follows the CLI's priority. */
export function parseCodexModels(raw: unknown): { models: CodexCatalogModel[]; defaultModel: string | null } {
  const list = (raw as { models?: unknown })?.models;
  if (!Array.isArray(list)) throw new Error('Codex returned an invalid model catalog.');
  const rows = list
    .filter((m: any) => m && typeof m.slug === 'string' && SLUG.test(m.slug) && (m.visibility === undefined || m.visibility === 'list'))
    .map((m: any, index: number) => {
      const efforts = Array.isArray(m.supported_reasoning_levels)
        ? [...new Set(m.supported_reasoning_levels.map((l: any) => typeof l === 'string' ? l : l?.effort).filter((e: unknown): e is string => typeof e === 'string' && EFFORTS.has(e)))]
        : [];
      const defaultEffort = typeof m.default_reasoning_level === 'string' && efforts.includes(m.default_reasoning_level) ? m.default_reasoning_level : null;
      const notes = Array.isArray(m.supported_reasoning_levels) ? Object.fromEntries(m.supported_reasoning_levels
        .filter((l: any) => typeof l?.effort === 'string' && efforts.includes(l.effort) && typeof l.description === 'string' && l.description.trim())
        .map((l: any) => [l.effort, label(l.description, '')])) : {};
      // Fast is offered only when the CLI advertises a Fast tier for this exact model.
      const tier = Array.isArray(m.service_tiers) ? m.service_tiers.find((t: any) => typeof t?.id === 'string' && TIER.test(t.id) && /fast/i.test(String(t.name ?? t.id))) : undefined;
      const fastTier = tier?.id ?? (Array.isArray(m.additional_speed_tiers) && m.additional_speed_tiers.includes('fast') ? 'fast' : undefined);
      const vision = Array.isArray(m.input_modalities) ? m.input_modalities.includes('image') : true;
      const priority = Number.isFinite(m.priority) ? Number(m.priority) : 1000 + index;
      return { priority, index, model: { id: `codex/${m.slug}`, name: label(m.display_name, m.slug), efforts, defaultEffort, vision, ...(fastTier ? { fastTier } : {}), ...(Object.keys(notes).length ? { effortNotes: notes } : {}) } as CodexCatalogModel };
    })
    .sort((a, b) => a.priority - b.priority || a.index - b.index);
  const models = rows.map(r => r.model).slice(0, 200);
  return { models, defaultModel: models[0]?.id ?? null };
}

const require = createRequire(import.meta.url);
function codexExecutable(): string {
  if (process.env.SWARM_CLI_CODEX_PATH) return path.resolve(process.env.SWARM_CLI_CODEX_PATH);
  const manifestPath = require.resolve('@openai/codex/package.json');
  return path.resolve(path.dirname(manifestPath), require(manifestPath).bin.codex);
}

type Reader = () => Promise<unknown>;
/** Runs the CLI with an empty, temporary home: no profile, credentials or server keys. */
const readBundled: Reader = async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'swarm-codex-models-'));
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(codexExecutable(), ['debug', 'models', '--bundled'], {
        timeout: 10_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
        env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, LANG: 'C.UTF-8' },
      }, (error, out) => error ? reject(error) : resolve(out));
    });
    return JSON.parse(stdout);
  } finally { await rm(home, { recursive: true, force: true }); }
};

let reader: Reader = readBundled;
let cached: Promise<ReturnType<typeof parseCodexModels> | null> | null = null;

/** Cached for the process: the bundled list only changes when the CLI is upgraded (a deploy). Null when unavailable. */
export function codexModelList(): Promise<ReturnType<typeof parseCodexModels> | null> {
  cached ??= reader().then(raw => {
    const parsed = parseCodexModels(raw);
    return parsed.models.length ? parsed : null;
  }).catch(() => { cached = null; return null; });
  return cached;
}

/** Tests only: replace the CLI read. */
export function setCodexModelReader(next: Reader | null) { reader = next ?? readBundled; cached = null; }

/** A bridge or runner that cannot pass Codex's ultra level never offers it. */
export function withoutUltra<T extends { models: CodexCatalogModel[] }>(list: T | null | undefined): T | null | undefined {
  if (!list) return list;
  return { ...list, models: list.models.map(m => {
    if (!m.efforts.includes('ultra')) return m;
    const { ultra: _ultra, ...notes } = m.effortNotes ?? {};
    return { ...m, efforts: m.efforts.filter(e => e !== 'ultra'), defaultEffort: m.defaultEffort === 'ultra' ? null : m.defaultEffort, ...(m.effortNotes ? { effortNotes: notes } : {}) };
  }) };
}
