import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';
import {
  decideTurn,
  decideTurnForMessage,
  isTaggedDiscordMessage,
  fetchTurnSnapshot,
  formatTurnLog,
  hardRuleDecision,
  verifyJudgement,
  MIN_TALK_CONFIDENCE,
  MIN_UNSOLICITED_CONFIDENCE,
  RECENT_MESSAGES_FETCHED,
  REASONS,
  SOURCE_JUDGE,
  SOURCE_JUDGE_FAILURE,
  SOURCE_RULE,
} from '../src/turnTaking.js';
import { extractSignals } from '../src/turnSignals.js';
import {
  ADDRESSEE_GROUP,
  ADDRESSEE_OTHER,
  ADDRESSEE_SISSY,
  ADDRESSEE_UNCLEAR,
  DECISION_SKIP,
  DECISION_TALK,
  JudgeResponseError,
} from '../src/turnJudge.js';
import { BOT, SCENARIOS, USERS, buildSnapshot } from './turnFixtures.js';

const IDEAL_TALK = { decision: DECISION_TALK, addressee: ADDRESSEE_SISSY, confidence: 0.95, reason: 'stub: ideal talk' };
const IDEAL_SKIP = { decision: DECISION_SKIP, addressee: ADDRESSEE_OTHER, confidence: 0.95, reason: 'stub: ideal skip' };

function failIfJudgeCalled() {
  throw new Error('judge must not be called for a rule-decided scenario');
}

for (const scenario of SCENARIOS) {
  test(`scenario [${scenario.decidedBy}]: ${scenario.name} -> ${scenario.expectTalk ? 'TALK' : 'SKIP'}`, async () => {
    const snapshot = buildSnapshot(scenario);
    const judge = scenario.decidedBy === 'rule' ? failIfJudgeCalled : async () => (scenario.expectTalk ? IDEAL_TALK : IDEAL_SKIP);

    const decision = await decideTurn(snapshot, judge);
    console.log(formatTurnLog(snapshot, decision));

    assert.equal(decision.talk, scenario.expectTalk, `expected talk=${scenario.expectTalk}, got "${decision.reason}"`);
    assert.equal(decision.source, scenario.decidedBy === 'rule' ? SOURCE_RULE : SOURCE_JUDGE);
  });
}

test('hard rules: closing beats every direct-address signal', () => {
  const direct = { isDM: true, tagged: true, replyToBot: true, closing: true };
  const decision = hardRuleDecision(direct);
  assert.equal(decision.talk, false);
  assert.equal(decision.reason, REASONS.CLOSING);
});

test('hard rules: a reply to Sissy that also tags someone else is ambiguous and goes to the judge', () => {
  const signals = extractSignals(buildSnapshot({
    chat: [{ from: 'sissy', text: 'Try Dawid-Skene.', ago: 100 }],
    latest: { from: 'alice', text: '@bob did you see this?', tags: ['bob'], replyTo: 'sissy' },
  }));
  assert.equal(signals.replyToBot, true);
  assert.equal(signals.addressedToOther, true);
  assert.equal(hardRuleDecision(signals), null);
});

test('hard rules: addressed to someone else never talks, even when her name appears', () => {
  const signals = extractSignals(buildSnapshot({
    chat: [{ from: 'bob', text: 'ready', ago: 20 }],
    latest: { from: 'alice', text: 'bob, would sissy agree?' },
  }));
  const decision = hardRuleDecision(signals);
  assert.equal(decision.talk, false);
  assert.equal(decision.reason, REASONS.ADDRESSED_TO_OTHER);
});

function signalsForJudgeCase(text, from = 'carol') {
  return extractSignals(buildSnapshot({ chat: [{ from: 'bob', text: 'hi', ago: 900 }], latest: { from, text } }));
}

test('verifyJudgement: skip stays skip', () => {
  const verdict = verifyJudgement(signalsForJudgeCase('anyone know sissy?'), IDEAL_SKIP);
  assert.equal(verdict.talk, false);
  assert.equal(verdict.reason, REASONS.JUDGE_SKIP);
});

test('verifyJudgement: judge talk but addressee is someone else -> skip', () => {
  const verdict = verifyJudgement(signalsForJudgeCase('what do you think?'), { ...IDEAL_TALK, addressee: ADDRESSEE_OTHER });
  assert.equal(verdict.talk, false);
  assert.equal(verdict.reason, REASONS.JUDGE_ADDRESSED_OTHER);
  const unclear = verifyJudgement(signalsForJudgeCase('what do you think?'), { ...IDEAL_TALK, addressee: ADDRESSEE_UNCLEAR });
  assert.equal(unclear.talk, false);
});

test('verifyJudgement: unsolicited chime-in needs high confidence, addressed-to-her needs normal confidence', () => {
  const unsolicited = signalsForJudgeCase('does anyone know how to compute alpha?');
  const addressed = signalsForJudgeCase('which one is better sissy?');
  const between = (MIN_TALK_CONFIDENCE + MIN_UNSOLICITED_CONFIDENCE) / 2;

  assert.equal(verifyJudgement(unsolicited, { ...IDEAL_TALK, addressee: ADDRESSEE_GROUP, confidence: between }).talk, false);
  assert.equal(verifyJudgement(unsolicited, { ...IDEAL_TALK, addressee: ADDRESSEE_GROUP, confidence: MIN_UNSOLICITED_CONFIDENCE }).talk, true);
  assert.equal(verifyJudgement(addressed, { ...IDEAL_TALK, confidence: between }).talk, true);
  assert.equal(verifyJudgement(addressed, { ...IDEAL_TALK, confidence: MIN_TALK_CONFIDENCE - 0.01 }).talk, false);
});

test('verifyJudgement: unsolicited chime-in is limited to questions even if the judge insists', () => {
  const statement = signalsForJudgeCase('inter-annotator agreement is low on this batch');
  const verdict = verifyJudgement(statement, { ...IDEAL_TALK, addressee: ADDRESSEE_GROUP });
  assert.equal(verdict.talk, false);
  assert.equal(verdict.reason, REASONS.JUDGE_UNSOLICITED_NOT_QUESTION);
});

test('decideTurn: judge parse failure and HTTP failure make her stay quiet, with the cause recorded', async () => {
  const snapshot = buildSnapshot({ chat: [{ from: 'bob', text: 'hi', ago: 900 }], latest: { from: 'carol', text: 'lol sissy moment' } });

  const garbled = await decideTurn(snapshot, async () => { throw new JudgeResponseError('no JSON object in judge reply', 'blah'); });
  assert.equal(garbled.talk, false);
  assert.equal(garbled.source, SOURCE_JUDGE_FAILURE);
  assert.match(garbled.judgeReason, /no JSON object/);

  const httpError = Object.assign(new Error('Request failed with status code 404'), { isAxiosError: true });
  const down = await decideTurn(snapshot, async () => { throw httpError; });
  assert.equal(down.talk, false);
  assert.equal(down.source, SOURCE_JUDGE_FAILURE);
  assert.match(down.judgeReason, /404/);
});

test('decideTurn: unexpected programming errors are not swallowed', async () => {
  const snapshot = buildSnapshot({ chat: [], latest: { from: 'carol', text: 'lol sissy moment' } });
  await assert.rejects(decideTurn(snapshot, async () => { throw new TypeError('bug'); }), TypeError);
});

test('decideTurn: judge failure never blocks a rule-decided direct reply', async () => {
  const snapshot = buildSnapshot({
    chat: [{ from: 'sissy', text: 'Try alpha.', ago: 300 }],
    latest: { from: 'alice', text: 'what about kappa?', replyTo: 'sissy' },
  });
  const decision = await decideTurn(snapshot, failIfJudgeCalled);
  assert.equal(decision.talk, true);
  assert.equal(decision.source, SOURCE_RULE);
});

test('formatTurnLog: shows verdict, source, reason and the active signals', async () => {
  const snapshot = buildSnapshot({
    chat: [{ from: 'sissy', text: 'Try alpha.', ago: 300 }],
    latest: { from: 'alice', text: 'what about kappa?', replyTo: 'sissy' },
  });
  const line = formatTurnLog(snapshot, await decideTurn(snapshot, failIfJudgeCalled));
  console.log(line);
  assert.match(line, /^\[turn\] TALK via rule: Discord reply to her message/);
  assert.match(line, /alice: "what about kappa\?"/);
  assert.match(line, /replyToBot/);
  assert.doesNotMatch(line, /tagged/, 'inactive signals are omitted');
});

test('formatTurnLog: judge decisions include addressee, confidence and the judge reason', async () => {
  const snapshot = buildSnapshot({ chat: [], latest: { from: 'carol', text: 'which test is better sissy?' } });
  const line = formatTurnLog(snapshot, await decideTurn(snapshot, async () => IDEAL_TALK));
  console.log(line);
  assert.match(line, /TALK via judge/);
  assert.match(line, /addressee=sissy confidence=0.95 judge="stub: ideal talk"/);
});

// ─── Discord adapter ─────────────────────────────────────────────────────────

function fakeDiscordMessage({ id, author, content, createdTimestamp, mentioned = [], repliedUser = null, referenceFetch = null, channel = {} }) {
  return {
    id,
    author: { id: author.id, username: author.name },
    cleanContent: content,
    createdTimestamp,
    mentions: { users: new Map(mentioned.map(u => [u.id, u])), repliedUser },
    attachments: new Map(),
    reference: referenceFetch ? { messageId: 'ref-1' } : null,
    fetchReference: referenceFetch,
    channel,
  };
}

function fakeChannel(history) {
  const calls = [];
  return {
    calls,
    isDMBased: () => false,
    messages: {
      // discord.js returns newest first
      fetch: async options => { calls.push(options); return new Map(history.map(m => [m.id, m])); },
    },
  };
}

test('fetchTurnSnapshot: builds plain snapshot with oldest-first history and reply references', async () => {
  const sissyMsg = fakeDiscordMessage({ id: '2', author: BOT, content: 'Try alpha.', createdTimestamp: 2000, repliedUser: USERS.alice });
  const aliceMsg = fakeDiscordMessage({ id: '1', author: USERS.alice, content: 'which agreement measure?', createdTimestamp: 1000 });
  const channel = fakeChannel([sissyMsg, aliceMsg]);
  const incoming = fakeDiscordMessage({
    id: '3', author: USERS.alice, content: 'and kappa?', createdTimestamp: 3000, channel,
    referenceFetch: async () => ({ author: { id: BOT.id, username: 'Sissy' }, cleanContent: 'Try alpha.' }),
  });

  const snapshot = await fetchTurnSnapshot(incoming, { id: BOT.id });
  console.log('snapshot:', JSON.stringify(snapshot));

  assert.equal(snapshot.isDM, false);
  assert.deepEqual(snapshot.recent.map(m => m.id), ['1', '2'], 'history must be oldest first');
  assert.equal(snapshot.recent[1].replyToAuthorId, USERS.alice.id);
  assert.deepEqual(snapshot.message.reference, { authorId: BOT.id, authorName: 'Sissy', content: 'Try alpha.' });
  assert.deepEqual(channel.calls, [{ limit: RECENT_MESSAGES_FETCHED, before: '3' }], 'new message must be excluded from the fetch');

  const decision = await decideTurn(snapshot, failIfJudgeCalled);
  assert.equal(decision.talk, true, 'untagged reply to Sissy through the real adapter must talk');
});

test('fetchTurnSnapshot: deleted referenced message becomes no reference, other API errors propagate', async () => {
  const channel = fakeChannel([]);
  const unknownMessage = new DiscordAPIError({ code: RESTJSONErrorCodes.UnknownMessage, message: 'Unknown Message' }, RESTJSONErrorCodes.UnknownMessage, 404, 'GET', '/x', {});
  const deletedRef = fakeDiscordMessage({ id: '3', author: USERS.alice, content: 'hm', createdTimestamp: 3000, channel, referenceFetch: async () => { throw unknownMessage; } });
  assert.equal((await fetchTurnSnapshot(deletedRef, BOT)).message.reference, null);

  const forbidden = new DiscordAPIError({ code: RESTJSONErrorCodes.MissingAccess, message: 'Missing Access' }, RESTJSONErrorCodes.MissingAccess, 403, 'GET', '/x', {});
  const noAccess = fakeDiscordMessage({ id: '4', author: USERS.alice, content: 'hm', createdTimestamp: 3000, channel, referenceFetch: async () => { throw forbidden; } });
  await assert.rejects(fetchTurnSnapshot(noAccess, BOT), DiscordAPIError);
});

test('isTaggedDiscordMessage: real mention and literal @sissy tag, not the bare name', () => {
  const channel = fakeChannel([]);
  const make = (content, mentioned = []) => fakeDiscordMessage({ id: '1', author: USERS.alice, content, createdTimestamp: 1, mentioned, channel });
  assert.equal(isTaggedDiscordMessage(make('hi', [BOT]), BOT), true);
  assert.equal(isTaggedDiscordMessage(make('ping @sissy'), BOT), true);
  assert.equal(isTaggedDiscordMessage(make('sissy would love this'), BOT), false);
});

test('decideTurnForMessage: fetches, decides and logs the reasoning line', async () => {
  const sissyMsg = fakeDiscordMessage({ id: '2', author: BOT, content: 'Try alpha.', createdTimestamp: 2000, repliedUser: USERS.alice });
  const channel = fakeChannel([sissyMsg]);
  const incoming = fakeDiscordMessage({ id: '3', author: USERS.alice, content: 'and kappa?', createdTimestamp: 3000, channel,
    referenceFetch: async () => ({ author: { id: BOT.id, username: 'Sissy' }, cleanContent: 'Try alpha.' }) });

  const logged = [];
  const originalLog = console.log;
  console.log = line => logged.push(line);
  let decision;
  try {
    decision = await decideTurnForMessage(incoming, BOT, failIfJudgeCalled);
  } finally {
    console.log = originalLog;
  }
  console.log('logged:', logged);
  assert.equal(decision.talk, true);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /^\[turn\] TALK via rule: Discord reply to her message/);
});

test('fetchTurnSnapshot: DM skips the channel history fetch', async () => {
  const dmChannel = { isDMBased: () => true, messages: { fetch: () => { throw new Error('no history fetch in DMs'); } } };
  const incoming = fakeDiscordMessage({ id: '9', author: USERS.alice, content: 'hi', createdTimestamp: 1, channel: dmChannel });
  const snapshot = await fetchTurnSnapshot(incoming, BOT);
  assert.equal(snapshot.isDM, true);
  assert.deepEqual(snapshot.recent, []);
  assert.equal((await decideTurn(snapshot, failIfJudgeCalled)).talk, true);
});
