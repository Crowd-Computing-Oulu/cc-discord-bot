import { test, describe, beforeEach, afterEach, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';

// respondTo and runAutonomousSession share one tool-calling loop; these tests
// pin the respondTo behaviour that the loop extraction must not change.
process.env.DB_PATH = ':memory:';
const { default: db } = await import('../src/database.js');
const { respondTo } = await import('../src/ai.js');

const { BotMemory, ConversationLog } = db;

const CHANNEL_ID = 'c-loop-test';
const MEMORY_KEY = 'facts/loop_test';
const MEMORY_VALUE = 'the loop test was here';
const MAX_LOOPS_IN_RESPOND_TO = 8;
const UNPARSEABLE_ARGS = '{not json';
const LOOP_FAILURE_REPLY ='Ran into an issue processing that — sorry.';

const answer = content => ({ data: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] } });
const toolCalls = (...calls) => ({
  data: {
    choices: [{
      finish_reason: 'tool_calls',
      message: { role: 'assistant', content: '', tool_calls: calls.map(([name, args], i) => ({ id: `t${i}`, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } })) },
    }],
  },
});

let requests;
function scriptModel(...responses) {
  requests = [];
  const queue = [...responses];
  mock.method(axios, 'post', async (url, body) => {
    requests.push(JSON.parse(JSON.stringify(body)));
    const next = queue.shift();
    if (!next) throw new Error('model script exhausted');
    return next;
  });
}

const ask = input => respondTo({ channelId: CHANNEL_ID, userId: 'u-1', username: 'alice', input });

before(async () => { await db.initialize(); });
beforeEach(async () => {
  await BotMemory.destroy({ where: {} });
  await ConversationLog.destroy({ where: {} });
});
afterEach(() => mock.restoreAll());

describe('respondTo (shared tool loop)', () => {
  test('a plain answer is returned and both turns are persisted to the channel log', async () => {
    scriptModel(answer('Rain again, naturally.'));
    const reply = await ask('how is the weather');
    assert.equal(reply, 'Rain again, naturally.');
    const rows = await ConversationLog.findAll({ order: [['id', 'ASC']] });
    console.log('  log:', rows.map(r => `${r.role}: ${r.content.slice(-40)}`));
    assert.deepEqual(rows.map(r => r.role), ['user', 'assistant']);
  });

  test('tool calls run through the real executor, results go back to the model, and the follow-up answer is returned', async () => {
    scriptModel(
      toolCalls(['memory_write', { key: MEMORY_KEY, value: MEMORY_VALUE, category: 'facts' }]),
      answer('Noted.'),
    );
    const reply = await ask('remember this');
    assert.equal(reply, 'Noted.');
    assert.equal((await BotMemory.findByPk(MEMORY_KEY)).value, MEMORY_VALUE);
    const toolMessage = requests[1].messages.find(m => m.role === 'tool');
    assert.match(toolMessage.content, /"success":true/);
  });

  test('a reply cut off by max_tokens (finish_reason=length) is not run as a tool call and tells the user instead of staying silent', async () => {
    const cutOffToolCall = toolCalls(['memory_write', '{"key":"facts/cut","value":"<html>half a game'])
    cutOffToolCall.data.choices[0].finish_reason = 'length';
    scriptModel(cutOffToolCall);
    const reply = await ask('make me a huge game');
    console.log('  reply:', reply, '| model calls:', requests.length);
    assert.match(reply, /too big for me to write in one go/);
    assert.equal(requests.length, 1);
    assert.equal(await BotMemory.findByPk('facts/cut'), null);
  });

  test('an empty reply with finish_reason=length also gets the explanation, not null', async () => {
    const emptyCutOff = answer('');
    emptyCutOff.data.choices[0].finish_reason = 'length';
    scriptModel(emptyCutOff);
    assert.match(await ask('write a novel'), /too big for me to write in one go/);
  });

  test('think tags are stripped from the answer', async () => {
    scriptModel(answer('<think>should I?</think>Yes.'));
    assert.equal(await ask('well?'), 'Yes.');
  });

  test('NULL_RESPONSE (even quoted) means stay silent', async () => {
    scriptModel(answer('"NULL_RESPONSE".'));
    assert.equal(await ask('unrelated chatter'), null);
  });

  test('a model that keeps calling tools is cut off after the loop limit with the standard apology, and nothing is logged', async () => {
    scriptModel(...Array.from({ length: MAX_LOOPS_IN_RESPOND_TO + 2 }, () => toolCalls(['memory_list', {}])));
    const reply = await ask('go on forever');
    assert.equal(reply, LOOP_FAILURE_REPLY);
    assert.equal(requests.length, MAX_LOOPS_IN_RESPOND_TO);
    assert.equal(await ConversationLog.count(), 0);
  });

  test('unparseable tool arguments do not crash the loop; the tool is called with empty args', async () => {
    scriptModel(toolCalls(['memory_list', UNPARSEABLE_ARGS]), answer('Recovered.'));
    assert.equal(await ask('bad json please'), 'Recovered.');
    assert.match(requests[1].messages.find(m => m.role === 'tool').content, /"count":0/, 'memory_list ran with empty args');
  });
});
