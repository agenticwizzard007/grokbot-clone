// Claude Code replies stream into the draft while they are written: the Claude child gets
// fine-grained tool input streaming, and the preview parser handles any chunk split.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mockCliProvider } from './fixtures/real-cli-provider.mjs';
import { runGeneration, claudeGenerationEnvironment, claudeReplyPreview, envelopeTextPrefix } from '../companion/cli-bridge.mjs';

const schema = { type: 'object', properties: { text: { type: 'string' }, tool_calls: { type: 'array', items: { type: 'object' }, maxItems: 0 } }, required: ['text', 'tool_calls'], additionalProperties: false };

test('Claude child environment forces fine-grained tool streaming and still drops inherited secrets', () => {
  const env = claudeGenerationEnvironment({
    PATH: '/usr/bin', HOME: '/home/fixture',
    ANTHROPIC_API_KEY: 'fixture-key', CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token', OPENAI_API_KEY: 'fixture-openai',
    SWARM_SERVER_TOKEN: 'fixture-swarm', NODE_OPTIONS: '--require /tmp/preload.js',
    CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0',
  });
  assert.equal(env.CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING, '1');
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(env.PATH, '/usr/bin'); assert.equal(env.HOME, '/home/fixture');
  for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'SWARM_SERVER_TOKEN', 'NODE_OPTIONS']) assert.equal(env[key], undefined, key);
  assert.equal(Object.values(env).some(value => String(value).startsWith('fixture-')), false);
});

test('real Claude Code: StructuredOutput streamed in small chunks reaches onTextDelta as growing previews', { timeout: 60000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-stream-'));
  // Non-ASCII arrives from the fixture as \uXXXX escapes, so chunks also split inside escapes.
  const reply = Array.from({ length: 20 }, (_, i) => `${i + 1}. Item "${i + 1}" café 😀 line`).join('\n');
  const fixture = await mockCliProvider(directory, () => ({ structured: reply, chunk: 7, delayMs: 15 }));
  t.after(async () => { await fixture.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const previews: string[] = [];
  const result = await runGeneration({ provider: 'claude', model: 'default', timeoutMs: 45000, prompt: 'List 20 items.', schema }, {
    claudePath: fixture.install('claude'),
    env: { PATH: process.env.PATH, HOME: directory, CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: '0', ANTHROPIC_API_KEY: 'fixture-inherited' },
    onTextDelta: (text: string) => previews.push(text),
  });
  assert.deepEqual(fixture.errors, []);
  // The bridge set the flag itself and dropped the inherited key, so the CLI asked for eager input streaming.
  const env = fixture.env('claude')[0];
  assert.equal(env.CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING, '1');
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  const tool = fixture.requests.map(r => r.body.tools?.find((t: any) => t.name === 'StructuredOutput')).find(Boolean);
  assert.equal(tool?.eager_input_streaming, true);
  assert.equal(JSON.parse(result.text).text, reply);
  assert.ok(previews.length >= 10, `expected progressive previews, got ${previews.length}`);
  for (let i = 0; i < previews.length; i++) {
    assert.ok(reply.startsWith(previews[i]), `preview ${i} is a prefix of the reply`);
    if (i) assert.ok(previews[i].length > previews[i - 1].length && previews[i].startsWith(previews[i - 1]), `preview ${i} grows`);
  }
  assert.equal(previews.at(-1), reply);
});

test('claudeReplyPreview never emits a broken or shrinking prefix, wherever the JSON chunks split', () => {
  const text = 'He said "hi" \\ path/to\n\tcafé 😀 done';
  // ASCII-only JSON, so \uXXXX escapes and the surrogate pair are in the stream as escapes.
  const source = JSON.stringify({ text, tool_calls: [] }).replace(/[\u007f-￿]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace('path/to', 'path\\/to');
  assert.equal(JSON.parse(source).text, text);
  const check = (values: string[]) => {
    for (let i = 0; i < values.length; i++) {
      assert.ok(text.startsWith(values[i]), `${JSON.stringify(values[i])} is a prefix`);
      assert.doesNotMatch(values[i], /[\ud800-\udbff]$/);
      if (i) assert.ok(values[i].length > values[i - 1].length, 'previews grow');
    }
    assert.equal(values.at(-1), text);
  };
  const run = (chunks: string[]) => {
    const values: string[] = [];
    const feed = claudeReplyPreview((value: string) => values.push(value));
    feed({ type: 'message_start' });
    feed({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'StructuredOutput', input: {} } });
    for (const partial_json of chunks) feed({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } });
    return values;
  };
  for (let cut = 1; cut < source.length; cut++) check(run([source.slice(0, cut), source.slice(cut)]));
  for (let a = 1; a < source.length; a += 3) for (let b = a + 1; b < source.length; b += 5) check(run([source.slice(0, a), source.slice(a, b), source.slice(b)]));
  check(run([...source]));
  // Every prefix of the raw JSON decodes to a prefix of the text (or nothing yet), and never shrinks.
  let previous = '';
  for (let end = 0; end <= source.length; end++) {
    const value = envelopeTextPrefix(source.slice(0, end));
    if (value === null) { assert.equal(previous, '', `no regression to null at ${end}`); continue; }
    assert.ok(text.startsWith(value), `prefix at ${end}`);
    assert.ok(value.length >= previous.length, `no shrink at ${end}`);
    previous = value;
  }
  assert.equal(previous, text);
});
