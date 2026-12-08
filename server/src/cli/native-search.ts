import { redactText } from '../activity/redact.js';

export interface NativeSearch { id: string; status: 'in_progress' | 'completed' | 'failed'; query?: string; result?: string; resultTruncated?: boolean }

/** Bounded search observations only, with the same redactor used by other tool results. */
export function validateNativeSearch(value: unknown): NativeSearch | undefined {
  const search = value as Partial<NativeSearch> | null;
  if (!search || typeof search.id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(search.id)
    || !['in_progress', 'completed', 'failed'].includes(search.status ?? '')
    || (search.query !== undefined && (typeof search.query !== 'string' || search.query.length > 2000))
    || (search.result !== undefined && typeof search.result !== 'string')
    || (search.resultTruncated !== undefined && typeof search.resultTruncated !== 'boolean')) return;
  // Older runners may send larger bodies. Redact before truncation and preserve the terminal update.
  const result = search.result === undefined || search.status === 'in_progress' ? undefined : redactText(search.result);
  return { id: search.id, status: search.status!, ...(search.query === undefined ? {} : { query: redactText(search.query) }),
    ...(result === undefined ? {} : { result: result.slice(0, 16_000), ...(search.resultTruncated || result.length > 16_000 ? { resultTruncated: true } : {}) }) };
}
