import type { DashboardGuideTurnInput, DashboardGuideTurnResponse } from '@shared/ui-config/dashboard-guide';

export async function requestDashboardGuide(input: DashboardGuideTurnInput, signal: AbortSignal, progress: (message: string) => void): Promise<DashboardGuideTurnResponse> {
  const response = await fetch('/api/ui/dashboard-guide/turn', { method: 'POST', credentials: 'include', signal, headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(input) });
  if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
    const result = await response.json();
    if (!response.ok) throw new Error(result.message ?? 'The dashboard agent is unavailable. Retry your message.');
    return result;
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('The connection closed before your agent responded. Retry your message.');
  const decoder = new TextDecoder(); let buffer = '';
  try {
    while (true) {
      const chunk = await reader.read();
      buffer = (buffer + decoder.decode(chunk.value, { stream: !chunk.done })).replace(/\r\n/g, '\n');
      if (buffer.length > 128 * 1024) throw new Error('The agent response was too large. Try a smaller dashboard.');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const event = JSON.parse(data);
        if (event.type === 'error') throw new Error(event.message || 'The dashboard agent could not finish. Retry your message.');
        if (event.type === 'progress' && typeof event.message === 'string') progress(event.message);
        if (event.type === 'result') return event.response;
      }
      if (chunk.done) throw new Error('The connection closed before your agent finished. Retry your message.');
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
