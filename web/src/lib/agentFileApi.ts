import { requireActiveSession } from './session';
import { useStore } from '../store';

export interface AgentImportSummary {
  botId?: string; name: string;
  created: { skills: number; routines: number; memories: number; eventTriggers: number };
  connectorsToConnect: { toolkit: string; display_name: string; permissions: string[] }[];
  mcpServersToConnect: { name: string; host: string | null; transport: string }[];
  pausedRoutines: string[]; skipped: { section: string; reason: string }[];
}
async function check(response: Response) {
  requireActiveSession();
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.error ?? 'Agent file operation failed. Try again.');
  }
}
export async function uploadAgent(file: File, account: string, preview: boolean): Promise<AgentImportSummary> {
  requireActiveSession();
  if (useStore.getState().user?.id !== account) throw new Error('Your account changed. Select the file again.');
  if (file.size > 2 * 1024 * 1024) throw new Error('Choose an agent file smaller than 2 MB.');
  // Sending the file directly leaves the full byte budget for its content.
  const response = await fetch(`/api/bots/import${preview ? '?preview=1' : ''}`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/octet-stream', 'X-Swarm-Import-Account': account }, body: file });
  await check(response);
  if (useStore.getState().user?.id !== account) throw new Error('Your account changed. Select the file again.');
  return response.json();
}
export async function downloadAgent(botId: string) {
  requireActiveSession();
  const account = useStore.getState().user?.id;
  const response = await fetch(`/api/bots/${encodeURIComponent(botId)}/export`, { credentials: 'include' });
  await check(response);
  const blob = await response.blob();
  if (useStore.getState().user?.id !== account) throw new Error('Your account changed. Try exporting again.');
  const filename = response.headers.get('Content-Disposition')?.match(/filename="([a-z0-9-]+\.swarm-agent\.zip)"/)?.[1] ?? 'agent.swarm-agent.zip';
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
