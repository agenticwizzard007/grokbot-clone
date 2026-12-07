import { randomUUID } from 'node:crypto';
import { AgentFileError, encodeAgentZip, slug } from './archive.js';
import { exportAgentReport, ownedBot } from './service.js';

export const EXPORT_REVIEW_TTL_MS = 2 * 60_000;
const MAX_REVIEWS = 32, MAX_BYTES = 16 * 1024 * 1024;
type CachedExport = { userId: string; botId: string; expiresAt: number; bytes: Buffer; filename: string; redacted: number };
const reviews = new Map<string, CachedExport>();
function prune() {
  for (const [id, entry] of reviews) if (entry.expiresAt <= Date.now()) reviews.delete(id);
}
function prepare(userId: string, botId: string) {
  const { agent, redactions } = exportAgentReport(userId, botId);
  const entry: CachedExport = { userId, botId, expiresAt: Date.now() + EXPORT_REVIEW_TTL_MS, bytes: encodeAgentZip(agent),
    filename: `${slug(agent.agent.name)}.swarm-agent.zip`, redacted: redactions.reduce((n, r) => n + r.count, 0) };
  return { entry, agent, redactions };
}
/** Cache only the sanitized archive that was reviewed, bounded by age, entry count and total bytes. */
export function reviewExport(userId: string, botId: string) {
  prune();
  const { entry, agent, redactions } = prepare(userId, botId), reviewId = randomUUID();
  let bytes = [...reviews.values()].reduce((sum, value) => sum + value.bytes.length, 0);
  while (reviews.size && (reviews.size >= MAX_REVIEWS || bytes + entry.bytes.length > MAX_BYTES)) {
    const oldest = reviews.keys().next().value!;
    bytes -= reviews.get(oldest)!.bytes.length;
    reviews.delete(oldest);
  }
  reviews.set(reviewId, entry);
  return { reviewId, name: agent.agent.name, filename: entry.filename, redacted: entry.redacted, redactions,
    counts: { skills: agent.skills.length, routines: agent.routines.length, memories: agent.memories.length,
      connectors: agent.connectors_needed.length, mcpServers: agent.mcp_servers_needed.length } };
}
export function downloadExport(userId: string, botId: string, reviewId?: string) {
  // A cache handle is not authorization. Recheck ownership and visibility on every download.
  ownedBot(userId, botId);
  prune();
  if (reviewId === undefined) return prepare(userId, botId).entry;
  const entry = reviews.get(reviewId);
  if (!entry || entry.userId !== userId || entry.botId !== botId) throw new AgentFileError('This export review expired. Close it and choose Export agent again.', 409);
  return entry;
}
