import { assertTenant } from './deployment.js';
import { vmAllowed } from './computers/vm-access.js';
import { assertLegacyWorkOpen } from './security/legacy-work.js';
import { publishNativeEvent } from './native/events.js';
import { z } from 'zod';
import { EFFORTS, isEffort, type Effort } from './types.js';
import { BIRD_SHAPES } from './avatar-shapes.js';
import { db, now } from './db.js';
import { env } from './env.js';
import { hub } from './lib/hub.js';
import { newId } from './lib/ids.js';
import { getBot } from './store.js';
import type { AvatarColor, AvatarShape, Bot } from './types.js';
import { saveSetup, removeSetupFiles, type BotBrief, type SetupSource } from './bot-setup.js';

export const AVATAR_SHAPES: AvatarShape[] = [
  ...BIRD_SHAPES,
  'blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex',
  'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf',
  'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star',
];

export const AVATAR_COLORS: AvatarColor[] = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'];

/** Field limits shared by create (POST /bots) and edit (PATCH /bots/:id). */
export const BOT_LIMITS = { name: 60, label: 40, description: 300, instructions: 8000, model: 120, voice: 40, voiceLanguage: 40, voiceSpeedMin: 0.7, voiceSpeedMax: 1.5 } as const;

/** Every field a client may edit on a Bot. Unknown keys are rejected. */
export const botPatchSchema = z.object({
  name: z.string().transform((v) => v.replace(/\s+/g, ' ').trim()).pipe(z.string().min(1, 'Name is required').max(BOT_LIMITS.name)),
  label: z.string().transform((v) => v.replace(/\s+/g, ' ').trim()).pipe(z.string().max(BOT_LIMITS.label)),
  description: z.string().transform((v) => v.trim()).pipe(z.string().max(BOT_LIMITS.description)),
  instructions: z.string().max(BOT_LIMITS.instructions),
  expectedInstructions: z.string().max(100_000),
  avatarShape: z.enum(AVATAR_SHAPES as [AvatarShape, ...AvatarShape[]]),
  avatarColor: z.enum(AVATAR_COLORS as [AvatarColor, ...AvatarColor[]]),
  mode: z.enum(['personal', 'teammate']),
  effort: z.enum(EFFORTS as unknown as [Effort, ...Effort[]]),
  pinned: z.boolean(),
  voice: z.string().trim().min(1).max(BOT_LIMITS.voice),
  voiceSpeed: z.number().finite().min(BOT_LIMITS.voiceSpeedMin).max(BOT_LIMITS.voiceSpeedMax),
  voiceLanguage: z.string().trim().min(1).max(BOT_LIMITS.voiceLanguage),
  model: z.string().max(BOT_LIMITS.model).nullable().transform((v) => v?.trim() || null),
  fast: z.boolean(),
}).partial().strict().superRefine((p, ctx) => {
  if (p.expectedInstructions !== undefined && p.instructions === undefined) ctx.addIssue({ code: 'custom', path: ['instructions'], message: 'Instructions are required with expectedInstructions' });
});
export type BotPatch = z.infer<typeof botPatchSchema>;

/** POST /bots body. Same limits as edit; unknown keys are ignored for older clients. */
export const botCreateSchema = z.object({
  name: z.string().max(BOT_LIMITS.name).optional(),
  label: z.string().max(BOT_LIMITS.label).optional(),
  description: z.string().max(BOT_LIMITS.description).optional(),
  instructions: z.string().max(BOT_LIMITS.instructions).optional(),
  avatarShape: z.enum(AVATAR_SHAPES as [AvatarShape, ...AvatarShape[]]).optional(),
  avatarColor: z.enum(AVATAR_COLORS as [AvatarColor, ...AvatarColor[]]).optional(),
  mode: z.enum(['personal', 'teammate']).optional(),
  effort: z.enum(EFFORTS as unknown as [Effort, ...Effort[]]).optional(),
  model: z.string().max(BOT_LIMITS.model).nullable().optional(),
  brief: z.unknown().optional(),
  expectedUserId: z.string().min(1, 'Confirm the account for this creation.').optional(),
});

/** Brief relevant fields: changing one of these is a new setup revision (MF-013). */
export const BRIEF_FIELDS = ['name', 'label', 'description', 'instructions', 'mode'] as const;

export interface CreateBotInput {
  name: string;
  label?: string;
  description?: string;
  instructions?: string;
  avatarShape?: string;
  avatarColor?: string;
  mode?: string;
  isPrimary?: boolean;
  effort?: string;
  model?: string | null;
  brief?: BotBrief;
  source?: SetupSource;
  /** Defaults to active for the primary Bot and interviewing otherwise. */
  onboardingStatus?: 'active' | 'interviewing';
}

function hashPick<T>(id: string, list: T[]): T {
  let h = 0x811c9dc5;
  for (const ch of id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return list[h % list.length];
}

function clean(value: unknown, max: number) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function createBot(userId: string, b: CreateBotInput): Bot {
  const id = newId('bot');
  try { db.transaction(() => insertBotRows(userId, id, b))(); }
  catch (e) { removeSetupFiles(id); throw e; }
  botCreatedEffects(userId, b);
  return getBot(id)!;
}

/** The validated rows createBot writes. Call inside a transaction; on rollback call removeSetupFiles(id). */
export function insertBotRows(userId: string, id: string, b: CreateBotInput): void {
  const shape = AVATAR_SHAPES.includes(b.avatarShape as AvatarShape) ? b.avatarShape : hashPick(id, BIRD_SHAPES);
  const color = AVATAR_COLORS.includes(b.avatarColor as AvatarColor) ? b.avatarColor : hashPick(id, AVATAR_COLORS.filter((c) => c !== 'black'));
  const effort = isEffort(b.effort) ? b.effort : 'medium';
  const model = typeof b.model === 'string' ? b.model.trim().slice(0, BOT_LIMITS.model) || null : null;
  db.prepare(
    `INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,effort,model,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    userId,
    cleanBotName(b.name) || 'New Bot',
    clean(b.label, BOT_LIMITS.label),
    clean(b.description, BOT_LIMITS.description),
    String(b.instructions ?? '').trim().slice(0, BOT_LIMITS.instructions),
    shape,
    color,
    b.mode === 'teammate' ? 'teammate' : 'personal',
    b.isPrimary ? 1 : 0,
    effort,
    model,
    now(),
    now(),
  );
  const purpose = b.brief?.purpose || String(b.description || b.label || 'Help the user with their assigned work.');
  saveSetup(id, b.brief ?? {
    purpose, responsibilities: [purpose], out_of_scope: [], success_criteria: ['Complete the user’s assigned work and report results and blockers.'],
    context_summary: String(b.instructions || purpose), shared_resources: [], handoff_notes: [],
  }, b.source ?? { messages: [] }, b.onboardingStatus ?? (b.isPrimary ? 'active' : 'interviewing'));
}

/** Observable work after the Bot rows commit. */
export function botCreatedEffects(userId: string, b: Pick<CreateBotInput, 'isPrimary'>): void {
  hub.emit(userId, { type: 'roster' });
  // Cloud VMs: every Bot has its own screen, so an existing VM grows to fit (a background job; it waits until no Bot is
  // working). A Bot never creates a VM: that happens on an agent's first computer tool call.
  if (env.computerProvider === 'cloudvm' && !b.isPrimary && vmAllowed(userId) && hasVm(userId)) void import('./provisioning.js').then((m) => m.enqueueVmJob('resize', { userId })).catch(() => {});
}

/** The stored form of a Bot name: whitespace collapsed, trimmed and length limited. */
export const cleanBotName = (value: unknown) => clean(value, BOT_LIMITS.name);

/** Does this account already have a cloud VM (possibly asleep or archived)? */
const hasVm = (userId: string) => { try { return !!db.prepare('SELECT 1 FROM vms WHERE user_id=?').get(userId); } catch { return false; } };

export interface BotTarget { bot_id?: string; bot_name?: string }

const visibleAgents = "SELECT * FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 AND COALESCE(kind,'agent')<>'room'";

export function listVisibleAgents(userId: string) {
  return db.prepare(`${visibleAgents} ORDER BY id`).all(userId) as any[];
}

export function botTargetChoice(bot: { id: string; name: string; label: string; description: string }) {
  return { bot_id: bot.id, name: bot.name, label: bot.label, description: bot.description };
}

/** Legacy names are safe only when exactly one eligible Bot matches. */
export function visibleAgentByName(userId: string, name: string) {
  const matches = db.prepare(`${visibleAgents} AND lower(name)=lower(?) ORDER BY id`).all(userId, name.trim()) as any[];
  if (matches.length > 1) throw new Error(`Multiple Bots match ${JSON.stringify(name.trim())}. Ask which Bot is intended, then retry with bot_id. Choices: ${JSON.stringify(matches.map(botTargetChoice))}`);
  return matches[0];
}

/** An explicit ID never falls back to a name, including after a rename or deletion. */
export function resolveBotTarget(userId: string, target: BotTarget) {
  if (target.bot_id !== undefined) {
    if (typeof target.bot_id !== 'string' || !target.bot_id.trim()) throw new Error('Provide a nonempty bot_id.');
    return db.prepare(`${visibleAgents} AND id=?`).get(userId, target.bot_id.trim()) as any;
  }
  if (typeof target.bot_name !== 'string' || !target.bot_name.trim()) throw new Error('Provide bot_id, or a unique bot_name from the team roster.');
  return visibleAgentByName(userId, target.bot_name);
}

/** Call inside the same transaction as deletion/demotion. */
export function assertPrimaryRemovalAllowed(userId:string,botId:string) {
  assertTenant(userId);assertLegacyWorkOpen(userId);
  const bot=db.prepare('SELECT is_primary FROM bots WHERE id=? AND user_id=?').get(botId,userId) as any;
  if(!bot)throw new Error('Bot not found.');
  if(bot.is_primary && !db.prepare("SELECT 1 FROM bots b JOIN bot_setups s ON s.bot_id=b.id WHERE b.user_id=? AND b.id!=? AND b.is_primary=1 AND COALESCE(b.hidden,0)=0 AND b.parent_bot_id IS NULL AND COALESCE(b.kind,'agent')!='room' AND s.onboarding_status='active'").get(userId,botId))throw new Error('Transfer the primary role to an activated teammate before removing this Bot.');
}
/** Atomic compare-and-transfer; permanent teammates keep their job lineage. */
export function transferPrimary(userId:string,fromBotId:string,toBotId:string) {
  assertTenant(userId);assertLegacyWorkOpen(userId);
  return db.transaction(()=>{
    const from=db.prepare('SELECT * FROM bots WHERE id=? AND user_id=? AND is_primary=1').get(fromBotId,userId) as any;
    const to=db.prepare(`SELECT b.* FROM bots b JOIN bot_setups s ON s.bot_id=b.id WHERE b.id=? AND b.user_id=? AND COALESCE(b.hidden,0)=0 AND b.parent_bot_id IS NULL AND COALESCE(b.kind,'agent')!='room' AND s.onboarding_status='active'`).get(toBotId,userId) as any;
    if(!from||!to||fromBotId===toBotId)throw new Error('Primary transfer requires the current primary and an activated permanent teammate.');
    db.prepare('UPDATE bots SET is_primary=CASE WHEN id=? THEN 1 ELSE 0 END,updated_at=? WHERE user_id=? AND (is_primary=1 OR id=?)').run(toBotId,now(),userId,toBotId);
    publishNativeEvent({userId,botId:toBotId,kind:'coordination.primary_transferred',sourceType:'bot',sourceId:toBotId,audience:'internal',data:{fromBotId,toBotId}});
    hub.emit(userId,{type:'roster'});return getBot(toBotId)!;
  })();
}
