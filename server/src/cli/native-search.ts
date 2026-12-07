import { redactText } from '../activity/redact.js';

export interface NativeSearch { id: string; status: 'in_progress' | 'completed' | 'failed'; query?: string }

/** Only search metadata crosses the runner boundary, never arbitrary tool results. */
export function validateNativeSearch(value: unknown): NativeSearch | undefined {
  const search = value as Partial<NativeSearch> | null;
  if (!search || typeof search.id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(search.id)
    || !['in_progress', 'completed', 'failed'].includes(search.status ?? '')
    || (search.query !== undefined && (typeof search.query !== 'string' || search.query.length > 2000))) return;
  return { id: search.id, status: search.status!, ...(search.query === undefined ? {} : { query: redactText(search.query) }) };
}

