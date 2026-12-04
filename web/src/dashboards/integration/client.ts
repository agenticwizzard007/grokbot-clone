import type { IntegrationCell, IntegrationPath } from '@shared/ui-config/integration-widget';

export class IntegrationRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function integrationRequest<T>(path: string, { body, signal }: { body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const timeout = AbortSignal.timeout(22_000);
  const options = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  try {
    const response = await fetch(`/api/ui/integrations/${path}`, {
      ...options, credentials: 'same-origin', cache: 'no-store', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new IntegrationRequestError(response.status, result?.message || 'The connected app is unavailable. Try again.');
    return result as T;
  } catch (error) {
    if (timeout.aborted && !signal?.aborted) throw new IntegrationRequestError(504, 'The connected app took too long to respond.');
    throw error;
  }
}

export const fieldName = (path: IntegrationPath, root = 'Root value') => path.length
  ? path.map(part => part.replace(/[_-]/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/^\p{L}/u, first => first.toUpperCase())).join(' › ')
  : root;

const numberFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 21 });
export const formatIntegrationCell = (value: IntegrationCell) => value === null ? 'None'
  : typeof value === 'boolean' ? value ? 'Yes' : 'No'
  : typeof value === 'number' ? numberFormat.format(value)
  : value;
