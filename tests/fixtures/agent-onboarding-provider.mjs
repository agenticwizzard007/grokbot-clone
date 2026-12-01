import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';

export const goal = 'Turn the meeting notes I share into a recap with decisions, owners, and due dates.';
export const clarification = 'When I share meeting notes and request a recap, list decisions and action items with owners and due dates. Flag missing details, reply here, and never contact anyone.';
export const meetingNotes = 'Sam will update the launch checklist by Friday. We agreed to delay the launch to next week.';
export const taskResult = 'Decision: Delay the launch to next week. Action: Sam will update the launch checklist by Friday.';

export const workflow = {
  name: 'Meeting recap',
  trigger: 'The user shares meeting notes and requests a recap.',
  steps: ['Extract decisions and action items.', 'Record owners and deadlines, and flag missing details.'],
  output: 'A recap with decisions, owners, and due dates in this chat.',
};

export const actionLimits = 'Summarize the supplied notes and reply in this chat. Never contact anyone.';
export const successCriteria = ['Every decision and action item is included, with its owner and due date when provided.'];
export const readyReply = 'The meeting recap setup is ready for your review.';
const setupTool = 'save_agent_setup';

export async function startOnboardingProvider() {
  let nextId = 0;
  const requests = [];
  const errors = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'openai/gpt-4.1', object: 'model' }] }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const input = body.input ?? [];
      const userIndex = input.findLastIndex(item => item.role === 'user');
      const prompt = input.find(item => item.role === 'system')?.content;
      const user = input[userIndex]?.content;
      const output = input.slice(userIndex + 1).find(item => item.type === 'function_call_output');
      const id = ++nextId;
      let item;

      // Derive the source message number and revision from the real setup prompt.
      if (typeof user === 'string' && user.includes(clarification) && !output) {
        assert.match(prompt, /^You are the setup consultant for Wren /);
        assert.ok(prompt.includes(goal));
        assert.ok(body.tools.some(tool => tool.name === setupTool));
        const revision = Number(prompt.match(/^Current revision for save_agent_setup: (\d+)$/m)?.[1]);
        const answer = [...prompt.matchAll(/^Message (\d+): (".*")$/gm)]
          .find(([, , text]) => JSON.parse(text) === user);
        assert.ok(revision > 0 && answer, 'The model prompt identifies the current revision and original answer');
        const spec = {
          revision,
          stage: 'review',
          purpose: goal,
          responsibilities: ['Summarize user-supplied meeting notes.'],
          out_of_scope: ['Contacting anyone outside this chat.'],
          success_criteria: successCriteria,
          context_summary: clarification,
          handoff_notes: ['Return each recap to the requester in this chat.'],
          action_boundaries: actionLimits,
          workflows: [workflow],
          open_questions: [],
          instructions: 'Make the recap factual and flag missing owners or due dates.',
          source_message_seqs: [Number(answer[1])],
        };
        item = { type: 'function_call', id: `fc_onboarding_${id}`, call_id: `call_onboarding_${id}`, name: setupTool, arguments: JSON.stringify(spec), status: 'completed' };
        requests.push({ prompt, user, spec });
      } else {
        let text = 'Ready for your next message.';
        if (typeof user === 'string' && user.includes(clarification) && output) {
          text = readyReply;
        } else if (typeof user === 'string' && user.endsWith(meetingNotes)) {
          assert.match(prompt, /^You are Wren /, 'The first task reaches the active Bot');
          assert.ok(prompt.includes(actionLimits), 'The first task uses the approved limits');
          assert.ok(!body.tools.some(tool => tool.name === setupTool));
          requests.push({ prompt, user });
          text = taskResult;
        }
        item = { type: 'message', id: `msg_onboarding_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
      }
      const result = {
        id: `resp_onboarding_${id}`, object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model,
        status: 'completed', output: [item], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      };
      if (!body.stream) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(result));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let seq = 0;
      const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
      event('response.created', { response: { ...result, status: 'in_progress', output: [] } });
      event('response.output_item.added', { output_index: 0, item });
      if (item.type === 'message') event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text });
      event('response.output_item.done', { output_index: 0, item });
      event('response.completed', { response: result });
      res.end();
    } catch (error) {
      errors.push(error);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    base: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    errors,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}
