import { randomUUID } from 'node:crypto';
import { validateNativeSearch } from '../cli/native-search.js';
import { appendRow, getBotRow, updateRow } from '../store.js';
import { recordToolResult } from '../activity/events.js';
import type { ToolCallBody } from '../types.js';

/** Search rows are observations, not executable function calls or approval requests. */
export function nativeSearchLog(botId: string, audience: { audience?: 'user' | 'internal'; jobId?: string }) {
  const prefix = randomUUID(), rows = new Map<string, { seq: number; body: ToolCallBody }>();
  return {
    observe(value: unknown) {
      const search = validateNativeSearch(value);
      if (!search) return;
      const prior = rows.get(search.id);
      if ((!prior && rows.size >= 512) || (prior && prior.body.status !== 'running')) return;
      const body: ToolCallBody = { ...prior?.body, type: 'tool-call', callId: `search_${prefix}_${search.id}`, name: 'web_search',
        label: 'Searching the web', status: search.status === 'in_progress' ? 'running' : search.status === 'completed' ? 'done' : 'error',
        startedAt: prior?.body.startedAt ?? Date.now(), ...(search.status === 'in_progress' ? {} : { completedAt: Date.now() }),
        ...(search.query === undefined ? {} : { args: { query: search.query } }), ...audience };
      const row = prior ? updateRow(botId, prior.seq, body) : appendRow(botId, 'tool-call', body);
      if (row) rows.set(search.id, { seq: row.seq, body });
      if (row && search.status !== 'in_progress') {
        const userId = getBotRow(botId)?.user_id;
        if (userId) recordToolResult(userId, botId, row.generation, row.seq, search.result?.trim()
          ? search.result : `${search.status === 'failed' ? 'Search failed.' : 'Search completed.'} The provider did not return search results.`, undefined, search.resultTruncated);
      }
    },
    close() {
      for (const row of rows.values()) if (row.body.status === 'running') {
        row.body = { ...row.body, status: 'interrupted', completedAt: Date.now() };
        updateRow(botId, row.seq, row.body);
      }
    },
  };
}
