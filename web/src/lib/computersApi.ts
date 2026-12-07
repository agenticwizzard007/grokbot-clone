import type { ComputerState, Row } from '@shared/types';
export interface ComputerInventory {
  revision: number; selected: 'mac' | 'cloud';
  mac: { available: boolean; stopped: boolean };
  cloud: (Omit<ComputerState, 'screens'> & { screens: { botId: string; name: string; status: ComputerState['status'] | 'closed' | 'asleep' }[] }) | null;
  approvals: { row: Row; computer: 'mac' | 'cloud'; botName: string }[];
}
async function request<T>(path = '', method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(`/api/computers${path}`, { method, credentials: 'include', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Could not update the computer.');
  return result;
}
export const computersApi = {
  inventory: () => request<ComputerInventory>(),
  select: (computer: 'mac' | 'cloud', revision: number) => request<{ selected: 'mac' | 'cloud'; revision: number }>('/selection', 'PUT', { computer, revision }),
  wake: () => request<{ computer: ComputerState }>('/cloud/wake', 'POST'),
};
