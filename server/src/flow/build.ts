import { canonicalJson, hashValue, stepsHash } from './hash.js';
import type { FlowModel, FlowNode, FlowLaneId } from './model-types.js';
import type { FlowSummaryInput } from '../handoffs/contracts.js';
import { safeText as flowText } from './facts.js';
import { extractSteps } from './extract-steps.js';

export interface FlowInputs {
  bot: { id: string; name: string; avatar: string; instructions: string };
  skills: { id: string; name: string; body: string; revisions?: number; lastUsed?: number | null; state?: FlowNode['state'] }[];
  routines: ({ id: string; name: string; schedule: string; enabled: boolean; createdAt: number; event?: boolean; timezone?: string; activationError?: string | null; activationPending?: boolean } & Partial<FlowNode>)[];
  apps: { id: string; name: string; attention?: boolean; status?: string; lastUsed?: number | null; state?: FlowNode['state']; evidence?: string; lastError?: string | null; lastStatus?: string }[];
  mcp: { id: string; name: string; enabled: boolean; attention?: boolean; lastUsed?: number | null; state?: FlowNode['state']; status?: string; lastError?: string | null; lastStatus?: string }[];
  suggestions: { id: string; name: string; kind: 'app' | 'mcp' }[];
  knowledge: number;
  outputs: { files: number; reports: number; tasks: number; channels: string[]; purpose: string };
  links: ({ id: string; fromBotId: string; toBotId: string; name: string; mode: 'off' | 'suggest' | 'auto'; trigger?: string; template?: string; autoApproveLoops?: boolean } & Partial<FlowNode>)[];
  loops: ({ id: string; name: string } & Partial<FlowNode>)[];
  inbound: boolean;
  connectionsKnown: boolean;
  definitionHash?: string;
  message?: Partial<FlowNode>;
  runtime?: Partial<Record<FlowLaneId, FlowNode[]>>;
}

const sorted = <T extends { id: string }>(items: T[]) => [...items].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
export const canonical = canonicalJson;
export const digest = hashValue;
export const stepHash = (input: FlowInputs) => digest({ steps: stepsHash(input.bot.instructions, input.skills.map(s => ({ id: s.id, name: s.name, bodyHash: digest(s.body) }))), definition: input.definitionHash ?? null });
/** Nodes per lane. Longer lanes report the remainder in lane.more, so the payload stays small. */
export const LANE_CAP = 8;
const STEPS_CAP = 12;
/** Empty or missing timezones mean UTC, everywhere a schedule is read or shown. */
export const timezoneOf = (value: unknown): string => typeof value === 'string' && value.trim() ? value.trim() : 'UTC';
export const bucket = (n: number) => n < 2 ? n : n < 6 ? '2 to 5' : '6+';
const outputCount = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
export function flowInputsHash(input: FlowInputs): string {
  // Hash the displayed count copy so old bucketed cache entries refresh as well.
  return digest({ ...input, skills: sorted(input.skills), routines: sorted(input.routines), apps: sorted(input.apps), mcp: sorted(input.mcp), suggestions: sorted(input.suggestions), links: sorted(input.links), loops: sorted(input.loops), knowledge: bucket(input.knowledge), outputs: { ...input.outputs, files: outputCount(input.outputs.files, 'file'), reports: outputCount(input.outputs.reports, 'report'), tasks: outputCount(input.outputs.tasks, 'task'), channels: [...input.outputs.channels].sort() } });
}
export { safeText as flowText } from './facts.js';
export function scheduleLabel(schedule: string): string {
  if (schedule.startsWith('event:')) return `When ${schedule.slice(6).replace(/_/g, ' ').toLowerCase()}`;
  const [minute, hour, day, month, weekday, extra] = schedule.trim().split(/\s+/);
  if (extra || !weekday) return schedule;
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && day === '*' && month === '*') {
    const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
    if (weekday === '*') return `Daily ${time}`;
    if (weekday === '1-5') return `Weekdays ${time}`;
    if (/^[0-6]$/.test(weekday)) return `${['Sundays','Mondays','Tuesdays','Wednesdays','Thursdays','Fridays','Saturdays'][+weekday]} ${time}`;
  }
  if (minute === '0' && hour === '*' && day === '*' && month === '*' && weekday === '*') return 'Every hour';
  if (/^\*\/\d+$/.test(minute) && hour === '*' && day === '*' && month === '*' && weekday === '*') return `Every ${minute.slice(2)} minutes`;
  if (minute === '0' && /^\*\/\d+$/.test(hour) && day === '*' && month === '*' && weekday === '*') return `Every ${hour.slice(2)} hours`;
  return schedule;
}

/** Pure projection. All runtime observations and clocks are supplied by the reader. */
export function buildFlowModel(input: FlowInputs, meta: { version: number; generatedAt: number; summary?: FlowSummaryInput; summaryHash?: string } = { version: 1, generatedAt: 0 }): FlowModel {
  const base = `#bot/${encodeURIComponent(input.bot.id)}`;
  const definitions: [FlowLaneId, string, string][] = [
    ['triggers', 'Triggers', 'No schedules. This bot runs when you message it.'],
    ['inputs', 'Connections and tools', 'No connected apps used yet.'],
    ['sources', 'Sources', 'No sources configured or ingested yet.'],
    ['steps', 'Reasoning and learning', 'No reasoning configuration recorded.'],
    ['memory', 'Memory and knowledge', 'No memories or shared knowledge yet.'],
    ['handoffs', 'Handoffs', 'No handoffs or loops yet.'],
    ['outputs', 'Outputs', 'No files, reports, tasks or sent messages yet.'],
  ];
  const lanes: FlowModel['lanes'] = definitions.map(([id,label,emptyText]) => ({id,label,emptyText,nodes:[],more:0}));
  const add = (lane: FlowLaneId, kind: FlowNode['kind'], id: string, label: string, hash: string, extra: Partial<FlowNode> = {}) => {
    lanes.find(l => l.id === lane)!.nodes.push({state:'ok', lastRun:null, nextRun:null, lastError:null, ...extra,
      id:`${lane}:${kind}:${id}`,kind,label:flowText(label,60),target:extra.target ?? {hash}, ...(extra.detail ? {detail:flowText(extra.detail,240)} : {})});
  };
  for (const r of [...input.routines].sort((a,b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
    add('triggers',r.event?'event':'routine',r.id,r.name,`${base}/settings/routines`, {lastRun:r.lastRun,nextRun:r.nextRun,lastError:r.lastError,lastStatus:r.lastStatus,lastEvent:r.lastEvent,facts:r.facts,
      state:r.activationError?'error':r.activationPending?'attention':!r.enabled?'paused':r.state ?? 'ok', badge:!r.enabled?'Paused':r.event?'Event / webhook':'Schedule',
      detail:`${scheduleLabel(r.schedule)}${!r.event ? ` · ${timezoneOf(r.timezone)}` : ''}`,
      target:{hash:`${base}/settings/routines`,focus:`routine:${r.id}`}});
  }
  // Every agent is reachable in chat, so this node always leads the lane.
  add('triggers','message','chat','Messages from you',base,input.message);
  const message = lanes[0].nodes.pop()!;
  for (const link of sorted(input.links).filter(l => l.toBotId === input.bot.id && l.mode !== 'off')) add('triggers','inbound_handoff',link.id,`From ${link.name}`,`${base}/details/flow?link=${encodeURIComponent(link.id)}`, {lastRun:link.lastRun, detail:link.detail});
  if (!input.routines.length) lanes[0].notes = ['No schedules. This bot runs when you message it.'];
  for (const app of sorted(input.apps)) add('inputs','app',app.id,app.name,'#settings/apps', {
    state:app.state ?? (app.attention?'attention':'ok'), detail:app.status ?? 'Status unknown', lastUsed:app.lastUsed,lastError:app.lastError,lastStatus:app.lastStatus,
    badge:app.evidence, logo:{kind:'toolkit',id:app.id}, target:{hash:'#settings/apps',focus:`app:${app.id}`}});
  for (const m of sorted(input.mcp)) add('inputs','mcp',m.id,m.name,'#settings/mcp', {
    state:m.state ?? (!m.enabled?'paused':m.attention?'attention':'ok'), detail:m.status, lastUsed:m.lastUsed,lastError:m.lastError,lastStatus:m.lastStatus,
    target:{hash:'#settings/mcp',focus:`mcp:${m.id}`}});
  const current = !!meta.summary?.steps.length && meta.summaryHash === stepHash(input);
  const steps = current ? meta.summary!.steps : extractSteps(input.bot.instructions);
  steps.forEach((step,i) => add('steps','step',String(i),step.label,`${base}/details/setup/responsibilities`, {
    badge:current?'Agent summary':'From instructions', detail:'detail' in step ? step.detail : undefined}));
  for (const skill of sorted(input.skills)) add('steps','skill',skill.id,skill.name,`${base}/settings/skills`, {
    detail:`${skill.revisions ?? 1} revision${(skill.revisions ?? 1)===1?'':'s'}`, lastUsed:skill.lastUsed, state:skill.state ?? 'ok',
    target:{hash:`${base}/settings/skills`,focus:`skill:${skill.id}`}});
  for (const link of sorted(input.links)) add('handoffs',link.fromBotId===input.bot.id?'handoff_to':'handoff_from',link.id,link.name,`${base}/details/flow?link=${encodeURIComponent(link.id)}`, {
    state:link.mode==='off'?'paused':link.state ?? 'ok', lastRun:link.lastRun, lastStatus:link.lastStatus, lastError:link.lastError,
    badge:link.mode==='auto'?'Auto':link.mode==='off'?'Off':'Suggest',detail:link.detail ?? (link.fromBotId===input.bot.id?'Sends work':'Receives work'),
    target:{hash:`${base}/details/flow?link=${encodeURIComponent(link.id)}`,focus:`link-source:${link.fromBotId}`},
    logo:{kind:'bot',id:link.fromBotId===input.bot.id?link.toBotId:link.fromBotId}});
  for (const loop of sorted(input.loops)) add('handoffs','loop',loop.id,loop.name,`#loop/${encodeURIComponent(loop.id)}`,{state:loop.state ?? 'ok',lastRun:loop.lastRun,detail:loop.detail});
  for (const lane of lanes) {
    // Configured plan/act/check/learn precede instruction excerpts. Long lanes keep a count, not every node.
    const all = [...(lane.id === 'triggers' ? [message] : []), ...(input.runtime?.[lane.id] ?? []), ...lane.nodes];
    const cap = lane.id === 'steps' ? STEPS_CAP : LANE_CAP;
    lane.more = Math.max(0, all.length - cap);
    lane.nodes = all.slice(0, cap).map((node,order) => ({...node,lastRun:node.lastRun??null,nextRun:node.nextRun??null,lastError:node.lastError??null,order}));
  }
  const repeats=input.routines.some(r=>r.enabled&&!r.event)||input.loops.length>0;
  return {v:2,botId:input.bot.id,purpose:flowText(input.outputs.purpose,500),version:meta.version,inputsHash:flowInputsHash(input),generatedAt:meta.generatedAt,
    source:current?'agent+auto':'auto',lanes,loopBack:{kind:repeats?'repeats':'waits',label:repeats?'Repeats':'Waits for the next trigger'},
    warnings:!input.connectionsKnown && input.apps.length ? ['Open Connected apps to refresh app status.'] : []};
}
