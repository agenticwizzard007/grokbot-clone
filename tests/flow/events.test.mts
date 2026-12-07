import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flowEventBot } from '../../web/src/flow/events.js';

test('only events that name a bot refetch that bot; account-wide events never do; flow events go through notifyFlow', () => {
  assert.equal(flowEventBot({ type: 'activity', event: { botId: 'b2' } }), 'b2');
  assert.equal(flowEventBot({ type: 'bot', bot: { id: 'b3' } }), 'b3');
  for (const event of [{ type: 'heartbeat' }, { type: 'live' }, { type: 'activity' }, { type: 'connections' }, { type: 'hello' }, { type: 'flow', botId: 'b1', version: 3 }, { type: 'usage', botId: 'b1' }, { type: 'heartbeat', botId: '' }, null, 'flow', {}])
    assert.equal(flowEventBot(event), undefined, JSON.stringify(event));
});
