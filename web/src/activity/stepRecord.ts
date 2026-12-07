import type { Row, ToolCallBody } from '@shared/types';
import type { ActivityEvent } from '@shared/activity/types';
import { detailText, computerActions, toolReason } from '@shared/activity/details';
import { appName } from '@shared/tool-activity';
import { redactValue } from '@shared/activity/redact';

/** Old/pruned transcripts still expose everything their row retained. */
export function stepRecord(row: Row, event?: ActivityEvent): ActivityEvent {
  const body = row.body as ToolCallBody;
  const args = detailText(body.args);
  const computer = /^(computer_|browser_|open_browser$)/.test(body.name);
  const web = /^(web_search|web_fetch|search_web|fetch_url|read_url)/.test(body.name);
  const slug = body.name === 'SWARM_APPS_EXECUTE' && body.args && typeof body.args === 'object' ? (body.args as { tool_slug?: string }).tool_slug : body.name;
  const toolkit = typeof slug === 'string' && /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(slug) && !/^(SWARM|COMPOSIO)_/.test(slug) ? slug.split('_')[0].toLowerCase() : null;
  const source = computer ? 'computer' : web ? 'web' : toolkit ? 'composio' : body.name.startsWith('mcp_') ? 'mcp' : body.name === 'shell' ? 'shell' : 'swarm';
  const app = toolkit ? appName(toolkit) ?? toolkit : { computer: 'Computer', web: 'Web', shell: 'Shell', mcp: 'MCP', swarm: 'Swarm', composio: 'Connected apps' }[source];
  const fallback: ActivityEvent = {
    id: 0, key: `${row.botId}:${row.generation}:${row.seq}`, botId: row.botId, generation: row.generation, seq: row.seq,
    callId: body.callId, runId: row.body.jobId ?? null, audience: 'user', tool: body.name,
    app, appSlug: toolkit, source,
    action: body.label, stepText: body.label, args: '', argsDetail: args, argsTruncated: args ? false : undefined,
    status: body.status, startedAt: body.startedAt ?? null, completedAt: body.completedAt ?? null,
    durationMs: body.startedAt != null && body.completedAt != null ? Math.max(0, body.completedAt - body.startedAt) : null,
    summary: body.summary ?? null, result: null, resultTruncated: false,
    reason: toolReason(body), actions: computerActions(body.name, body.args),
    ...(body.savedFile?.artifactId && body.savedFile.mimeType?.startsWith('image/') ? { image: { ...body.savedFile, artifactId: body.savedFile.artifactId, mimeType: body.savedFile.mimeType } } : {}),
    createdAt: row.createdAt, updatedAt: row.createdAt,
  };
  const merged = event ? { ...fallback, ...event } : fallback;
  // The transcript may retain full arguments even when an old activity snapshot shortened them.
  if (args && (!event?.argsDetail || event.argsTruncated !== false && args.length > event.argsDetail.length)) {
    merged.argsDetail = args; merged.argsTruncated = false;
  }
  return redactValue(merged) as ActivityEvent;
}

/** Same call restarted in-place or explicitly repeated after an error, never ordinary repeated reads. */
export function stepRecords(rows: Row[], byKey: Record<string, ActivityEvent>) {
  const records = rows.map(row => stepRecord(row, byKey[`${row.botId}:${row.generation}:${row.seq}`]));
  const last = new Map<string, ActivityEvent>();
  for (const event of records) {
    const signature = `${event.tool}:${event.argsDetail}`;
    const previous = last.get(signature);
    if (previous && ['error', 'interrupted'].includes(previous.status)) {
      event.attempts = (previous.attempts ?? 1) + (event.attempts ?? 1);
      event.errors = [...(previous.errors?.length ? previous.errors : previous.summary && previous.summary !== 'failed' ? [previous.summary] : []), ...(event.errors ?? [])];
    }
    last.set(signature, event);
  }
  return records;
}
