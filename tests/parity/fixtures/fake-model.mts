// A local OpenAI-compatible Responses endpoint for parity fault injection.
// Each scenario installs a handler: (request body, call index) => a step.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';

export type Step =
  | { output: any[]; delayMs?: number; streamDelayMs?: number }
  | { status: number; headers?: Record<string, string>; error: { message: string; code?: string; type?: string } }
  | { breakAfterText: string };
export type Handler = (body: any, index: number) => Step | Promise<Step>;

export const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
export const call = (name: string, args: unknown, id = `call_${Math.random().toString(36).slice(2, 10)}`) =>
  ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

export async function startFakeModel() {
  let handler: Handler = () => ({ output: [msg('ok')] });
  const requests: any[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [] })); return; }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const index = requests.length; requests.push(body);
    let step: Step;
    try { step = await handler(body, index); } catch (e) { step = { status: 500, error: { message: String(e) } }; }
    if ('status' in step) {
      res.writeHead(step.status, { 'content-type': 'application/json', ...(step.headers ?? {}) });
      res.end(JSON.stringify({ error: { type: step.error.type ?? 'error', code: step.error.code ?? null, message: step.error.message } })); return;
    }
    const response = (output: any[]) => ({ id: `resp_${index}`, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model: body.model, output,
      usage: { input_tokens: Math.ceil(JSON.stringify(body.input ?? '').length / 4), output_tokens: 20, total_tokens: Math.ceil(JSON.stringify(body.input ?? '').length / 4) + 20, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } });
    if ('breakAfterText' in step) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: step.breakAfterText, sequence_number: 1 })}\n\n`);
      setTimeout(() => res.socket?.destroy(), 30); return;
    }
    if (step.delayMs) await new Promise(r => setTimeout(r, step.delayMs));
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let seq = 0;
      for (const item of step.output) if (item.type === 'message') for (const part of item.content) res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: part.text, sequence_number: ++seq })}\n\n`);
      if (step.streamDelayMs) await new Promise(r => setTimeout(r, step.streamDelayMs));
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: response(step.output), sequence_number: ++seq })}\n\n`);
      res.end();
    } else { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response(step.output))); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as any).port}/v1`,
    requests,
    use(h: Handler) { handler = h; requests.length = 0; },
    close: () => new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); }),
  };
}
