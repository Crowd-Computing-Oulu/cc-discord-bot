import { test, describe, beforeEach, afterEach, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { fakeClient, fakeMessage, HUMAN_ALICE, NOON_HELSINKI, HOUR_MS } from './autonomy-fakes.js';

process.env.DB_PATH = ':memory:';
const { default: db } = await import('../src/database.js');
const autonomy = await import('../src/autonomy.js');
const config = await import('../src/autonomy-config.js');

const { JournalEntry, BotMemory, AutonomousPost, AutonomySession, ConversationLog } = db;
const {
  getSessionTools, createSessionExecutor, runWake, triggerWake, isAutonomyEnabled, isDryRunEnabled,
} = autonomy;
const {
  CHANNEL_INTERESTING_CONTENT, CHANNEL_GENERAL, SESSION_MAX_LOOPS, SESSION_MAX_TOKENS, AUTONOMY_USER_ID,
  ENV_AUTONOMY_ENABLED, ENV_AUTONOMY_DRY_RUN, SESSION_TRIGGER_MANUAL,
} = config;

const ARTICLE_URL = 'https://example.org/crowd-pay-study';
const POST_TEXT = `Finished this one on fair pay for crowd workers: ${ARTICLE_URL}. The wage-floor experiment is the only part I'd defend in a reviewer's face.`;
const POST_TOPIC = 'crowd worker pay study';
const JOURNAL_TEXT = 'Read the pay study properly. The headline is oversold, the experiment is solid.';
const OPINION = 'Fair-pay studies are only as good as their wage floor.';

// Tools that must never be reachable while she is alone.
const FORBIDDEN_TOOLS = ['send_dm', 'send_email', 'post_embed', 'create_poll', 'set_reminder', 'memory_delete', 'fs_delete', 'send_image', 'pin_message', 'react_to_message', 'leave_channel_and_erase_memory'];

// ─── Scripted OpenRouter ──────────────────────────────────────────────────────

const toolCall = (name, args, id = `call-${name}`) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const completion = ({ calls, content = '', tokens = 100 }) => ({
  data: {
    choices: [{ finish_reason: calls ? 'tool_calls' : 'stop', message: { role: 'assistant', content, ...(calls ? { tool_calls: calls } : {}) } }],
    usage: { total_tokens: tokens },
  },
});

let modelRequests;
function scriptModel(...responses) {
  modelRequests = [];
  const queue = [...responses];
  mock.method(axios, 'post', async (url, body) => {
    modelRequests.push(JSON.parse(JSON.stringify(body)));
    const next = queue.shift();
    if (!next) throw new Error(`model script exhausted at request ${modelRequests.length}`);
    if (next instanceof Error) throw next;
    return next;
  });
}

// Stand-in for the real tool executor so no network tools run.
function fakeTools() {
  const calls = [];
  const baseExecute = async (name, args, _client, userId) => {
    calls.push({ name, args, userId });
    if (name === 'hn_front_page') return { stories: [{ id: 1, title: 'Crowd pay study', url: ARTICLE_URL, discussion_url: 'https://news.ycombinator.com/item?id=1' }] };
    if (name === 'fetch_url') return { url: args.url, content: 'Page about wage floors, links to https://other.example/unrelated' };
    return { ok: true };
  };
  return { calls, baseExecute };
}

const quietGeneral = () => ({
  [CHANNEL_GENERAL]: [fakeMessage({ author: HUMAN_ALICE, content: 'back later', at: new Date(NOON_HELSINKI.getTime() - 5 * HOUR_MS) })],
  [CHANNEL_INTERESTING_CONTENT]: [fakeMessage({ author: HUMAN_ALICE, content: 'old link', at: new Date(NOON_HELSINKI.getTime() - 9 * HOUR_MS) })],
});

before(async () => { await db.initialize(); });
beforeEach(async () => {
  for (const model of [JournalEntry, BotMemory, AutonomousPost, AutonomySession, ConversationLog]) await model.destroy({ where: {} });
});
afterEach(() => mock.restoreAll());

describe('getSessionTools', () => {
  const names = () => getSessionTools().map(t => t.function.name);

  test('contains her two autonomy tools and the research/making tools, each defined exactly once', () => {
    const list = names();
    console.log('  tools:', list.join(', '));
    for (const expected of ['post_to_channel', 'finish_session', 'hn_front_page', 'web_search', 'fetch_url', 'arxiv_search', 'semantic_scholar_search', 'python_run', 'fs_write', 'generate_image', 'memory_write']) {
      assert.ok(list.includes(expected), `${expected} missing`);
    }
    assert.equal(new Set(list).size, list.length, 'duplicate tool names');
  });

  test('exposes none of the tools that could message, remind, email or delete', () => {
    const leaked = FORBIDDEN_TOOLS.filter(name => names().includes(name));
    assert.deepEqual(leaked, []);
  });
});

describe('createSessionExecutor', () => {
  const build = (extra = {}) => {
    const tools = fakeTools();
    const { client, sent } = fakeClient(quietGeneral());
    const state = { seenUrls: new Set(), posts: [], finish: null };
    const executor = createSessionExecutor({ client, now: NOON_HELSINKI, dryRun: false, state, baseExecute: tools.baseExecute, ...extra });
    return { executor, state, sent, ...tools };
  };

  test('refuses forbidden tools without running them', async () => {
    const { executor, calls } = build();
    for (const name of FORBIDDEN_TOOLS) {
      const result = await executor(name, { user_id: 'u-alice', message: 'hi' });
      assert.match(result.error, /not available/, `${name} -> ${JSON.stringify(result)}`);
    }
    assert.equal(calls.length, 0, 'the real tool executor must not be reached');
  });

  test('sandbox tools are pinned to her own directory even if the model asks for another user\'s', async () => {
    const { executor, calls } = build();
    await executor('fs_read', { path: 'secrets.txt', user_id: 'u-alice' });
    await executor('python_run', { code: 'print(1)', user_id: 'u-alice' });
    assert.deepEqual(calls.map(c => c.args.user_id), [AUTONOMY_USER_ID, AUTONOMY_USER_ID]);
    assert.deepEqual(calls.map(c => c.userId), [AUTONOMY_USER_ID, AUTONOMY_USER_ID]);
  });

  test('generate_image can only save: channel_id and user_id are stripped', async () => {
    const { executor, calls } = build();
    await executor('generate_image', { prompt: 'a moose reading', channel_id: 'c-general', user_id: 'u-alice' });
    assert.deepEqual(calls[0].args, { prompt: 'a moose reading' });
  });

  test('only a page she opened (fetch_url) counts as read, not the links inside it or in a listing', async () => {
    const { executor, state } = build();
    await executor('hn_front_page', {});
    assert.equal(state.seenUrls.size, 0, 'a front-page listing is not reading');
    await executor('fetch_url', { url: `${ARTICLE_URL}?utm_source=hn` });
    console.log('  seen:', [...state.seenUrls]);
    assert.deepEqual([...state.seenUrls], ['example.org/crowd-pay-study']);
  });

  test('post_to_channel is refused for a link she never opened, and nothing is sent', async () => {
    const { executor, sent, state } = build();
    const result = await executor('post_to_channel', { channel: CHANNEL_INTERESTING_CONTENT, message: POST_TEXT, topic: POST_TOPIC });
    assert.match(result.error, /unread_link/, JSON.stringify(result));
    assert.equal(sent.length, 0);
    assert.equal(state.posts.length, 0);
  });

  test('post_to_channel after reading the link sends once, remembers the post in context, and a second post is refused', async () => {
    const { executor, sent, state } = build();
    await executor('fetch_url', { url: ARTICLE_URL });
    const first = await executor('post_to_channel', { channel: CHANNEL_INTERESTING_CONTENT, message: POST_TEXT, topic: POST_TOPIC });
    assert.equal(first.success, true, JSON.stringify(first));
    assert.equal(sent.length, 1);
    assert.equal(state.posts.length, 1);
    const logged = await ConversationLog.findAll({ where: { channelId: `c-${CHANNEL_INTERESTING_CONTENT}` } });
    assert.deepEqual(logged.map(r => [r.role, r.content]), [['assistant', POST_TEXT]], 'her own post must be in her conversation memory');
    const second = await executor('post_to_channel', { channel: CHANNEL_GENERAL, message: 'One more thing.', topic: 'another thing' });
    assert.match(second.error, /session_limit/, JSON.stringify(second));
    assert.equal(sent.length, 1);
  });

  test('dry run captures the post in session state, sends nothing and logs nothing to her context', async () => {
    const { executor, sent, state } = build({ dryRun: true });
    await executor('fetch_url', { url: ARTICLE_URL });
    const result = await executor('post_to_channel', { channel: CHANNEL_INTERESTING_CONTENT, message: POST_TEXT, topic: POST_TOPIC });
    assert.deepEqual(result, { success: true, dry_run: true });
    assert.equal(sent.length, 0);
    assert.equal(state.posts[0].dryRun, true);
    assert.equal(await ConversationLog.count(), 0);
    assert.equal(await AutonomousPost.count(), 0);
  });

  test('finish_session validates before saving: a bad call writes nothing and lets her retry', async () => {
    const { executor, state } = build();
    const bad = await executor('finish_session', { decision: 'think', journal: '' });
    assert.match(bad.error, /journal/);
    assert.equal(state.finish, null);
    assert.equal(await JournalEntry.count(), 0);
    const good = await executor('finish_session', { decision: 'think', journal: JOURNAL_TEXT, interests: [{ topic: 'fair pay', opinion: OPINION }] });
    assert.equal(good.success, true, JSON.stringify(good));
    assert.equal(state.finish.decision, 'think');
    assert.equal(await JournalEntry.count(), 1);
    assert.equal((await BotMemory.findByPk('interests/fair_pay')).value, OPINION);
  });
});

describe('runWake: full sessions against a scripted model', () => {
  test('browse -> read -> share -> journal: the whole path, live', async () => {
    const tools = fakeTools();
    const { client, sent } = fakeClient(quietGeneral());
    await BotMemory.create({ key: 'interests/finnish_weather', value: 'A personal affront.', category: 'preferences', updatedAt: NOON_HELSINKI });
    scriptModel(
      completion({ calls: [toolCall('hn_front_page', {})], tokens: 500 }),
      completion({ calls: [toolCall('fetch_url', { url: ARTICLE_URL })], tokens: 900 }),
      completion({ calls: [toolCall('post_to_channel', { channel: CHANNEL_INTERESTING_CONTENT, message: POST_TEXT, topic: POST_TOPIC })], tokens: 1200 }),
      completion({ calls: [toolCall('finish_session', { decision: 'chat', journal: JOURNAL_TEXT, interests: [{ topic: 'fair pay', opinion: OPINION }] })], tokens: 1400 }),
    );

    const { session, state, loop } = await runWake({ client, trigger: SESSION_TRIGGER_MANUAL, dryRun: false, now: NOON_HELSINKI, baseExecute: tools.baseExecute });
    console.log('  session:', JSON.stringify(session.toJSON()));

    assert.equal(session.decision, 'chat');
    assert.deepEqual(JSON.parse(session.toolsUsed), ['hn_front_page', 'fetch_url', 'post_to_channel', 'finish_session']);
    assert.equal(session.posts, 1);
    assert.equal(session.loops, 4);
    assert.equal(session.tokensUsed, 500 + 900 + 1200 + 1400);
    assert.equal(session.dryRun, false);
    assert.ok(session.finishedAt, 'finishedAt must be set');
    assert.equal(loop.stopReason, 'stop_tool', 'the loop ends as soon as finish_session succeeds');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].channel, CHANNEL_INTERESTING_CONTENT);
    assert.equal(state.finish.decision, 'chat');
    assert.equal((await JournalEntry.findAll())[0].content, JOURNAL_TEXT);
    assert.equal((await BotMemory.findByPk('interests/fair_pay')).value, OPINION);
    assert.ok(await BotMemory.findByPk('interests/finnish_weather'), 'earlier interests survive');

    // What the model was actually shown
    const first = modelRequests[0];
    const system = first.messages[0].content;
    const wakeMessage = first.messages[1].content;
    assert.match(system, /You are Sissy/, 'persona is reused');
    assert.match(system, /Your own time/, 'wake instructions are present');
    assert.match(system, /interests\/finnish_weather/, 'persistent memory is injected');
    assert.match(wakeMessage, /finnish_weather: A personal affront\./, 'interests are in the wake prompt');
    assert.match(wakeMessage, /#interesting-content \[OPEN\]/);
    assert.match(wakeMessage, /alice: old link/, 'recent channel activity is shown');
    const offered = first.tools.map(t => t.function.name);
    assert.deepEqual(FORBIDDEN_TOOLS.filter(n => offered.includes(n)), []);
  });

  test('dry run: the same session captures the post and leaves Discord and her post history untouched', async () => {
    const tools = fakeTools();
    const { client, sent } = fakeClient(quietGeneral());
    scriptModel(
      completion({ calls: [toolCall('fetch_url', { url: ARTICLE_URL })] }),
      completion({ calls: [toolCall('post_to_channel', { channel: CHANNEL_INTERESTING_CONTENT, message: POST_TEXT, topic: POST_TOPIC })] }),
      completion({ calls: [toolCall('finish_session', { decision: 'chat', journal: JOURNAL_TEXT })] }),
    );
    const { session, state } = await triggerWake(client, { now: NOON_HELSINKI, baseExecute: tools.baseExecute });
    assert.equal(session.dryRun, true, 'manual triggers default to dry run');
    assert.equal(session.trigger, SESSION_TRIGGER_MANUAL);
    assert.equal(sent.length, 0);
    assert.equal(state.posts[0].message, POST_TEXT);
    assert.equal(await AutonomousPost.count(), 0);
  });

  test('a refused post is reported to the model, which then journals instead; the session still completes', async () => {
    const tools = fakeTools();
    const { client, sent } = fakeClient({ [CHANNEL_GENERAL]: [fakeMessage({ author: HUMAN_ALICE, content: 'live chat!', at: new Date(NOON_HELSINKI.getTime() - 60000) })] });
    scriptModel(
      completion({ calls: [toolCall('post_to_channel', { channel: CHANNEL_GENERAL, message: 'Tram schedule remains fiction.', topic: 'trams' })] }),
      completion({ calls: [toolCall('finish_session', { decision: 'think', journal: 'Wanted to say something about trams but people were talking.' })] }),
    );
    const { session } = await runWake({ client, trigger: SESSION_TRIGGER_MANUAL, dryRun: false, now: NOON_HELSINKI, baseExecute: tools.baseExecute });
    const toolResultSeenByModel = modelRequests[1].messages.find(m => m.role === 'tool').content;
    console.log('  model was told:', toolResultSeenByModel);
    assert.match(toolResultSeenByModel, /active_conversation/);
    assert.equal(sent.length, 0);
    assert.equal(session.posts, 0);
    assert.equal(session.decision, 'think');
  });

  test('"nothing" is a valid decision: no journal entry, no posts', async () => {
    const { client, sent } = fakeClient(quietGeneral());
    scriptModel(completion({ calls: [toolCall('finish_session', { decision: 'nothing' })] }));
    const { session } = await runWake({ client, trigger: SESSION_TRIGGER_MANUAL, dryRun: false, now: NOON_HELSINKI });
    assert.equal(session.decision, 'nothing');
    assert.equal(await JournalEntry.count(), 0);
    assert.equal(sent.length, 0);
  });

  test('cost cap: stops after the round that exhausts the token budget and records it as incomplete', async () => {
    const tools = fakeTools();
    const { client } = fakeClient(quietGeneral());
    scriptModel(
      completion({ calls: [toolCall('fetch_url', { url: ARTICLE_URL })], tokens: SESSION_MAX_TOKENS + 1 }),
      completion({ calls: [toolCall('finish_session', { decision: 'nothing' })] }),
    );
    const { session, loop } = await runWake({ client, trigger: SESSION_TRIGGER_MANUAL, dryRun: true, now: NOON_HELSINKI, baseExecute: tools.baseExecute });
    assert.equal(loop.stopReason, 'token_budget');
    assert.equal(modelRequests.length, 1, 'no further model calls once over budget');
    assert.equal(session.decision, 'incomplete');
    assert.match(session.note, /token_budget/);
  });

  test('cost cap: a model that never finishes is cut off after SESSION_MAX_LOOPS rounds', async () => {
    const tools = fakeTools();
    const { client } = fakeClient(quietGeneral());
    scriptModel(...Array.from({ length: SESSION_MAX_LOOPS + 5 }, () => completion({ calls: [toolCall('fetch_url', { url: ARTICLE_URL })] })));
    const { session, loop } = await runWake({ client, trigger: SESSION_TRIGGER_MANUAL, dryRun: true, now: NOON_HELSINKI, baseExecute: tools.baseExecute });
    assert.equal(modelRequests.length, SESSION_MAX_LOOPS);
    assert.equal(loop.stopReason, 'max_loops');
    assert.equal(session.loops, SESSION_MAX_LOOPS);
    assert.equal(session.decision, 'incomplete');
  });

  test('a model answer without finish_session is recorded as incomplete, keeping her final words in the note', async () => {
    const { client } = fakeClient(quietGeneral());
    scriptModel(completion({ content: '<think>hmm</think>Quiet day, really.' }));
    const { session } = await runWake({ client, trigger: SESSION_TRIGGER_MANUAL, dryRun: true, now: NOON_HELSINKI });
    assert.equal(session.decision, 'incomplete');
    assert.match(session.note, /Quiet day, really\./);
    assert.doesNotMatch(session.note, /think/, 'reasoning tags are stripped');
  });

  test('an OpenRouter failure is logged on the session row and does not throw into the bot loop', async () => {
    const { client } = fakeClient(quietGeneral());
    const apiError = Object.assign(new Error('Request failed with status code 502'), { name: 'AxiosError', isAxiosError: true, response: { status: 502 } });
    scriptModel(apiError);
    const { session } = await runWake({ client, trigger: SESSION_TRIGGER_MANUAL, dryRun: false, now: NOON_HELSINKI });
    console.log('  note:', session.note);
    assert.equal(session.decision, 'error');
    assert.match(session.note, /HTTP 502/);
    assert.ok(session.finishedAt);
  });

  test('a tool that throws is reported to the model as an error result and the session carries on', async () => {
    const { client } = fakeClient(quietGeneral());
    const baseExecute = async () => { throw new Error('firecrawl timeout'); };
    scriptModel(
      completion({ calls: [toolCall('fetch_url', { url: ARTICLE_URL })] }),
      completion({ calls: [toolCall('finish_session', { decision: 'think', journal: 'Page would not load.' })] }),
    );
    const { session } = await runWake({ client, trigger: SESSION_TRIGGER_MANUAL, dryRun: true, now: NOON_HELSINKI, baseExecute });
    assert.match(modelRequests[1].messages.find(m => m.role === 'tool').content, /firecrawl timeout/);
    assert.equal(session.decision, 'think');
  });
});

describe('environment switches', () => {
  afterEach(() => {
    delete process.env[ENV_AUTONOMY_ENABLED];
    delete process.env[ENV_AUTONOMY_DRY_RUN];
  });

  test('autonomy is on by default and off only when explicitly disabled', () => {
    assert.equal(isAutonomyEnabled(), true);
    process.env[ENV_AUTONOMY_ENABLED] = 'false';
    assert.equal(isAutonomyEnabled(), false);
  });

  test('dry run is off by default and on only when explicitly enabled', () => {
    assert.equal(isDryRunEnabled(), false);
    process.env[ENV_AUTONOMY_DRY_RUN] = 'true';
    assert.equal(isDryRunEnabled(), true);
  });
});
