import { inflateRawSync } from 'node:zlib';
import { parseDocument, stringify } from 'yaml';
import { z } from 'zod';
import { agentFileSchema } from './schema.js';
import { Ajv } from 'ajv';
import { Cron } from 'croner';
import { publicHost } from './privacy.js';
import type { AgentFile } from './schema.js';

export const MAX_UPLOAD = 2 * 1024 * 1024;
export const MAX_EXPANDED = 12 * 1024 * 1024;
export const MAX_FILES = 128;
export class AgentFileError extends Error {
  constructor(message: string, public status: 400 | 404 | 409 | 413 | 422 = 400) { super(message); }
}
const fail = (message = 'Invalid agent archive.'): never => { throw new AgentFileError(message); };
// docs/agent-file/agent-file.schema.json is generated from this exact contract.
const schema = z.toJSONSchema(agentFileSchema, { target: 'draft-7' });
const validate = new Ajv({ strict: false, validateFormats: false }).compile(schema);
const decoder = new TextDecoder('utf-8', { fatal: true });
function boundedTree(value: unknown, depth = 0, budget = { nodes: 0 }) {
  if (depth > 32 || ++budget.nodes > 80000) fail('Agent file is too complex.');
  if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) fail('Invalid object key.');
    boundedTree(child, depth + 1, budget);
  }
}
export function validateAgentFile(value: unknown): AgentFile {
  boundedTree(value);
  if (!validate(value)) fail('The file does not match Swarm Agent File v1.');
  const agent = value as AgentFile;
  if (!agent.agent.name.trim() || !Number.isFinite(Date.parse(agent.exportedAt))) fail('Agent name and export date are required.');
  for (const server of agent.mcp_servers_needed) if (server.host !== null && publicHost(`https://${server.host}`) !== server.host) fail('MCP hosts must be public hostnames without paths or credentials.');
  for (const routine of agent.routines) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: routine.timezone });
      if (routine.kind === 'schedule') {
        if (routine.event_trigger || routine.schedule.startsWith('event:')) fail();
        const cron = new Cron(routine.schedule, { paused: true, timezone: routine.timezone }); cron.stop();
      } else if (!routine.event_trigger || routine.schedule !== `event:${routine.event_trigger.trigger_slug}`) fail();
    } catch { fail('A routine has an invalid schedule or timezone.'); }
  }
  return agent;
}
export function crc32(bytes: Uint8Array) {
  let crc = -1;
  for (const byte of bytes) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (crc ^ -1) >>> 0;
}
function checkExtra(extra: Buffer) {
  for (let at = 0; at < extra.length;) {
    if (at + 4 > extra.length) fail();
    const tag = extra.readUInt16LE(at), length = extra.readUInt16LE(at + 2);
    if (tag === 1 || at + 4 + length > extra.length) fail('ZIP64 or malformed extra fields are not supported.');
    at += 4 + length;
  }
}
/** No disk extraction. Preflight every entry, then inflate with an enforced output ceiling. */
export function readZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const data = Buffer.from(bytes);
  if (data.length > MAX_UPLOAD) throw new AgentFileError('Agent files must be 2 MB or smaller.', 413);
  let end = -1;
  for (let at = data.length - 22; at >= Math.max(0, data.length - 65557); at--) {
    if (data.readUInt32LE(at) === 0x06054b50 && at + 22 + data.readUInt16LE(at + 20) === data.length) { end = at; break; }
  }
  if (end < 0) fail();
  if (data.readUInt16LE(end + 4) || data.readUInt16LE(end + 6)) fail();
  const count = data.readUInt16LE(end + 10), size = data.readUInt32LE(end + 12), start = data.readUInt32LE(end + 16);
  if (!count || count > MAX_FILES || data.readUInt16LE(end + 8) !== count || start + size !== end) fail('Archive file count or directory is invalid.');
  const entries: { name: string; offset: number; compressed: number; expanded: number; method: number; crc: number }[] = [];
  const names = new Set<string>(); let at = start, total = 0;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || data.readUInt32LE(at) !== 0x02014b50) fail();
    if (data.readUInt16LE(at + 6) >= 45) fail('ZIP64 archives are not supported.');
    const flags = data.readUInt16LE(at + 8), method = data.readUInt16LE(at + 10), crc = data.readUInt32LE(at + 16);
    const compressed = data.readUInt32LE(at + 20), expanded = data.readUInt32LE(at + 24);
    const n = data.readUInt16LE(at + 28), extra = data.readUInt16LE(at + 30), comment = data.readUInt16LE(at + 32), offset = data.readUInt32LE(at + 42);
    if (at + 46 + n + extra + comment > end || flags & ~0x808 || ![0, 8].includes(method) || data.readUInt16LE(at + 34) || ((data.readUInt32LE(at + 38) >>> 16) & 0xf000) === 0xa000) fail();
    let name: string; try { name = decoder.decode(data.subarray(at + 46, at + 46 + n)); } catch { fail(); }
    if (!name! || name!.length > 240 || /[\\:\x00-\x1f]/.test(name!) || name!.startsWith('/') || name!.split('/').some(p => p === '..' || p === '.') || names.has(name!.toLowerCase())) fail('Unsafe or duplicate archive path.');
    checkExtra(data.subarray(at + 46 + n, at + 46 + n + extra));
    names.add(name!.toLowerCase());
    if (expanded > MAX_UPLOAD || (total += expanded) > MAX_EXPANDED || expanded > Math.max(1, compressed) * 100) fail('Archive expansion limit exceeded.');
    if (offset + 30 > start || data.readUInt32LE(offset) !== 0x04034b50 || data.readUInt16LE(offset + 6) !== flags || data.readUInt16LE(offset + 8) !== method) fail();
    const localN = data.readUInt16LE(offset + 26), localExtra = data.readUInt16LE(offset + 28), body = offset + 30 + localN + localExtra;
    if (body + compressed > start || !data.subarray(offset + 30, offset + 30 + localN).equals(data.subarray(at + 46, at + 46 + n))) fail();
    checkExtra(data.subarray(offset + 30 + localN, body));
    if (!(flags & 8) && (data.readUInt32LE(offset + 18) !== compressed || data.readUInt32LE(offset + 22) !== expanded || data.readUInt32LE(offset + 14) !== crc)) fail();
    entries.push({ name: name!, offset: body, compressed, expanded, method, crc });
    at += 46 + n + extra + comment;
  }
  if (at !== end) fail();
  const result = new Map<string, Uint8Array>();
  for (const entry of entries) {
    const raw = data.subarray(entry.offset, entry.offset + entry.compressed);
    let content: Buffer;
    try { content = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.expanded) }); } catch { fail('Invalid or oversized compressed data.'); }
    if (content!.length !== entry.expanded || crc32(content!) !== entry.crc) fail();
    result.set(entry.name, content!);
  }
  return result;
}
function decodeDocument(bytes: Uint8Array): AgentFile {
  if (!bytes.length || bytes.length > MAX_UPLOAD) throw new AgentFileError('Agent files must be 2 MB or smaller.', 413);
  let value: unknown;
  try {
    const source = decoder.decode(bytes);
    if (source.trimStart().startsWith('{')) value = JSON.parse(source);
    else {
      const doc = parseDocument(source, { uniqueKeys: true, customTags: [] });
      if (doc.errors.length || doc.warnings.length) fail();
      value = doc.toJS({ maxAliasCount: 0 });
    }
  } catch { fail('Invalid JSON or YAML. Aliases and custom tags are not supported.'); }
  return validateAgentFile(value);
}
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
export function parseAgentUpload(bytes: Uint8Array): AgentFile {
  if (bytes.length > MAX_UPLOAD) throw new AgentFileError('Agent files must be 2 MB or smaller.', 413);
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return decodeDocument(bytes);
  const files = readZip(bytes), candidates = ['agent.json', 'agent.yaml', 'agent.yml'].filter(name => files.has(name));
  if (!candidates.length) fail('Archive must contain agent.json or agent.yaml at its root.');
  const agent = decodeDocument(files.get(candidates[0])!);
  for (const name of candidates.slice(1)) if (JSON.stringify(canonical(decodeDocument(files.get(name)!))) !== JSON.stringify(canonical(agent))) fail('JSON and YAML agent documents disagree.');
  return agent;
}
export const slug = (name: string) => name.normalize('NFKD').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80).toLowerCase() || 'agent';
export function archiveFiles(agent: AgentFile): Record<string, string> {
  const routines = agent.routines.map(r => `## ${r.name}\n\n${r.prompt}\n\nSchedule: ${r.schedule}, ${r.timezone}. ${r.enabled ? 'Enabled at source.' : 'Paused at source.'} Always imported paused.\n`).join('\n');
  const connectors = agent.connectors_needed.map(c => `- ${c.display_name} (${c.toolkit})${c.permissions.length ? ': ' + c.permissions.join(', ') : ''}`).join('\n') || 'No app requirements recorded.';
  const mcp = agent.mcp_servers_needed.map(m => `- ${m.name}: ${m.transport}${m.host ? ', ' + m.host : ''}`).join('\n') || 'No MCP requirements recorded.';
  const files: Record<string, string> = {
    'agent.json': JSON.stringify(agent, null, 2) + '\n', 'agent.yaml': stringify(agent),
    'README.md': `# ${agent.agent.name}\n\n${agent.agent.description}\n\n${agent.setup.purpose}\n\n## Instructions\n\nSee prompt.md. Skills are in skills/. Memories are in memory.md.\n\n## Schedules\n\n${routines || 'No routines recorded.'}\n\n## Connect apps\n\n${connectors}\n\n## Configure MCP servers\n\n${mcp}\n\n## Import\n\nIn Swarm, choose Import agent from the Bots list, select this archive, review the preview and choose Import. All routines start paused. Event triggers need a new connection and subscription. Review routines in the new Bot settings before enabling them.\n\nOn other platforms, use agent.json or agent.yaml as the source, prompt.md as instructions, and skills as reusable procedures. Map routines to a scheduler and configure connectors separately. The flow describes the saved definition, with no runtime history or internal identifiers. It is never executable configuration. Sharing and handoff names are intents for review, never access grants. See docs/agent-file/README.md in the Swarm repository for platform mappings.\n\nCredentials, account identity, and account approval and notification policies are excluded. Account check-ins and quiet hours are excluded. Imported reference settings are not applied to the destination account.\n`,
    'prompt.md': agent.agent.instructions + '\n', 'routines.md': '# Routines\n\n' + (routines || 'No routines.\n'),
    'memory.md': '# Memory\n\n' + agent.memories.map(m => `- [${m.kind}] ${m.text}`).join('\n') + '\n',
  };
  for (const [index, skill] of agent.skills.entries()) files[`skills/${slug(skill.name)}-${index + 1}.md`] = `# ${skill.name}\n\n${skill.description}\n\nRevision: ${skill.revision}\n\n${skill.body}\n`;
  return files;
}
/** Stored ZIP entries are portable and make byte-level privacy checks meaningful. */
export function writeZip(files: Record<string, string>): Buffer {
  const local: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const filename = Buffer.from(name), body = Buffer.from(text), crc = crc32(body);
    const header = Buffer.alloc(30); header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6); header.writeUInt32LE(crc, 14); header.writeUInt32LE(body.length, 18); header.writeUInt32LE(body.length, 22); header.writeUInt16LE(filename.length, 26);
    const directory = Buffer.alloc(46); directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6); directory.writeUInt16LE(0x800, 8); directory.writeUInt32LE(crc, 16); directory.writeUInt32LE(body.length, 20); directory.writeUInt32LE(body.length, 24); directory.writeUInt16LE(filename.length, 28); directory.writeUInt32LE(offset, 42);
    local.push(header, filename, body); central.push(directory, filename); offset += header.length + filename.length + body.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
export function encodeAgentZip(agent: AgentFile): Buffer {
  const files = archiveFiles(agent);
  if (Object.keys(files).length > MAX_FILES || Object.values(files).some(s => Buffer.byteLength(s) > MAX_UPLOAD)) throw new AgentFileError('Agent content exceeds archive limits.', 413);
  const zip = writeZip(files);
  if (zip.length > MAX_UPLOAD) throw new AgentFileError('Agent archive exceeds 2 MB. Reduce the content before exporting.', 413);
  return zip;
}
