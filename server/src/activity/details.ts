import { redactText, redactValue } from './redact.js';
import type { ActivityEvent } from './types.js';

/** Parse structured text before redacting so quoted secrets with spaces stay private. */
export function detailText(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); if (parsed && typeof parsed === 'object') return JSON.stringify(redactValue(parsed), null, 2); } catch { /* plain text */ }
    return redactText(value);
  }
  return JSON.stringify(redactValue(value), null, 2) ?? null;
}

/** Only explicit tool rationale, never inferred from the label or private model reasoning. */
export function toolReason(call: unknown, output?: unknown[]): string | undefined {
  if (!call || typeof call !== 'object') return undefined;
  const c = call as Record<string, unknown>;
  let args = c.args ?? c.arguments;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { /* Not structured input. */ } }
  const reason = c.reason ?? c.commentary ?? (args && typeof args === 'object' ? (args as Record<string, unknown>).reason : undefined);
  if (typeof reason === 'string' && reason.trim()) return redactText(reason).slice(0, 8000);
  // Only explicitly public commentary preceding this call, never reasoning payloads.
  const index = output?.indexOf(call) ?? -1;
  if (index < 0) return undefined;
  const commentary = output!.slice(0, index).reverse().find(item => item && typeof item === 'object' && (item as any).type === 'message' && (item as any).role === 'assistant' && (item as any).channel === 'commentary') as { content?: { text?: string }[] } | undefined;
  const text = Array.isArray(commentary?.content) ? commentary.content.map(part => typeof part.text === 'string' ? part.text : '').filter(Boolean).join('\n') : '';
  return text ? redactText(text).slice(0, 8000) : undefined;
}

export function computerActions(tool: string, ...values: unknown[]): NonNullable<ActivityEvent['actions']> {
  if (!/^(computer_|browser_|open_browser$)/.test(tool)) return [];
  const actions: NonNullable<ActivityEvent['actions']> = [];
  const defaultAction = tool.replace(/^(computer_|browser_)/, '').replace(/_/g, ' ');
  const add = (action: string, url?: string) => {
    const entry = { action: redactText(action).slice(0, 500), ...(url ? { url: redactText(url).slice(0, 2000) } : {}) };
    if (actions.length < 100 && !actions.some(a => a.action === entry.action && a.url === entry.url)) actions.push(entry);
  };
  const visit = (value: unknown, depth = 0) => {
    if (depth > 6 || actions.length >= 100) return;
    if (typeof value === 'string') {
      try { visit(JSON.parse(value), depth + 1); } catch {
        for (const url of value.match(/https?:\/\/[^\s<>"']+/g) ?? []) add('Visited or referenced URL', url);
      }
    } else if (Array.isArray(value)) value.slice(0, 100).forEach(v => visit(v, depth + 1));
    else if (value && typeof value === 'object') {
      const v = value as Record<string, unknown>;
      const action = typeof v.action === 'string' ? v.action : typeof v.type === 'string' ? v.type : defaultAction;
      let hasUrl = false;
      for (const [key, item] of Object.entries(v)) {
        if (/^(url|uri|href|page_url|current_url|target_url)$/.test(key) && typeof item === 'string' && /^https?:\/\//.test(item)) { add(action, item); hasUrl = true; }
        else if (item && typeof item === 'object') visit(item, depth + 1);
      }
      if (typeof v.action === 'string' && !hasUrl) add(v.action);
    }
  };
  values.forEach(v => visit(redactValue(v)));
  if (!actions.length) add(defaultAction);
  return actions;
}

/** Repeated successful reads with no lexical reference are candidates, never proven waste. */
export function summarizeRun(events: ActivityEvent[], reply = '', complete = false) {
  const durations: Record<string, number> = {};
  const failed = events.filter(e => ['error', 'denied', 'interrupted', 'uncertain'].includes(e.status));
  const possiblyUnused: ActivityEvent[] = [];
  events.forEach((event, index) => {
    if (event.durationMs !== null) durations[event.app || event.tool] = (durations[event.app || event.tool] ?? 0) + event.durationMs;
    if (!complete || event.status !== 'done' || !event.result || event.image || event.resultTruncated) return;
    // Do not infer waste for writes, images, missing results, or steps in a live run.
    if (!/read|search|fetch|list|find|snapshot|get_/i.test(event.tool)) return;
    const later = events.slice(index + 1);
    if (!later.some(e => e.tool === event.tool && e.argsDetail === event.argsDetail && e.status === 'done')) return;
    const identifiers = [...new Set((event.result.toLowerCase().match(/[a-z0-9_./:-]{6,}/g) ?? []).filter(w => !['redacted', 'success', 'result', 'status', 'content'].includes(w)))];
    const references = `${reply} ${later.map(e => `${e.argsDetail ?? ''} ${e.reason ?? ''}`).join(' ')}`.toLowerCase();
    if (identifiers.length && !identifiers.some(word => references.includes(word))) possiblyUnused.push(event);
  });
  return { count: events.length, durations, failed, possiblyUnused };
}
