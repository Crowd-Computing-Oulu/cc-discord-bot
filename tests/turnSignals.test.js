import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSignals,
  isClosing,
  isTagged,
  RATE_LIMIT_BOT_MESSAGES,
  STRONG_FOLLOWUP_WINDOW_MS,
  WEAK_FOLLOWUP_WINDOW_MS,
} from '../src/turnSignals.js';
import { BOT, buildSnapshot, SCENARIOS } from './turnFixtures.js';

function signalsFor(spec) {
  const snapshot = buildSnapshot(spec);
  const signals = extractSignals(snapshot);
  console.log(`  "${snapshot.message.content}" ->`, JSON.stringify(signals));
  return signals;
}

function closingFor(text, extra = {}) {
  return isClosing({ content: text, hasAttachments: false, ...extra }, BOT);
}

test('isClosing: acknowledgements and emoji-only messages close a thread', () => {
  const closings = ['thanks!', 'Thanks a lot', 'thank you so much', 'ok', 'okay cool', 'lol', 'haha nice', 'got it', 'sounds good', 'np', '👍', '🙏🙏', ':thumbsup:', 'thanks sissy!', '@Sissy thanks', 'perfect, thanks'];
  for (const text of closings) assert.equal(closingFor(text), true, `"${text}" should be closing`);
});

test('isClosing: real content, questions and answers to her are not closings', () => {
  const open = ['thanks, but what about ordinal data?', 'yes', 'no', 'sure go ahead', 'thanks for the paper, I will read the methods section tonight', 'ok?', '@Sissy', ''];
  for (const text of open) assert.equal(closingFor(text), false, `"${text}" should not be closing`);
});

test('isClosing: attachment-only message is not a closing', () => {
  assert.equal(closingFor('', { hasAttachments: true }), false);
});

test('isTagged: real mention or literal @sissy, but not the plain name', () => {
  const base = { content: '', mentionedUserIds: [] };
  assert.equal(isTagged({ ...base, mentionedUserIds: [BOT.id] }, BOT), true);
  assert.equal(isTagged({ ...base, content: 'hey @Sissy look' }, BOT), true);
  assert.equal(isTagged({ ...base, content: 'sissy would love this' }, BOT), false);
});

test('reply to Sissy is detected even when the reply has no tag or name', () => {
  const s = signalsFor({
    chat: [{ from: 'sissy', text: 'Try Krippendorff alpha.', ago: 200 }],
    latest: { from: 'alice', text: 'what about kappa?', replyTo: 'sissy' },
  });
  assert.equal(s.replyToBot, true);
  assert.equal(s.tagged, false);
  assert.equal(s.nameMentioned, false);
  assert.equal(s.replyToOther, false);
});

test('reply to someone else is addressed-to-other; reply to oneself is not', () => {
  const toOther = signalsFor({
    chat: [{ from: 'bob', text: 'free at 3', ago: 30 }],
    latest: { from: 'alice', text: 'perfect', replyTo: 'bob' },
  });
  assert.equal(toOther.replyToOther, true);
  assert.equal(toOther.addressedToOther, true);

  const toSelf = signalsFor({
    chat: [{ from: 'alice', text: 'one more thing', ago: 30 }],
    latest: { from: 'alice', text: 'forgot to say the deadline is Friday', replyTo: 'alice' },
  });
  assert.equal(toSelf.replyToOther, false);
  assert.equal(toSelf.addressedToOther, false);
});

test('tagging another user without tagging Sissy is addressed-to-other; tagging both is not', () => {
  const onlyBob = signalsFor({ latest: { from: 'alice', text: '@bob thoughts?', tags: ['bob'] } });
  assert.equal(onlyBob.addressedToOther, true);

  const both = signalsFor({ latest: { from: 'alice', text: '@bob @Sissy thoughts?', tags: ['bob', 'sissy'] } });
  assert.equal(both.tagged, true);
  assert.equal(both.addressedToOther, false);
});

test('message opening with another participant name is addressed-to-other', () => {
  const chat = [{ from: 'bob', text: 'hello', ago: 100 }];
  assert.equal(signalsFor({ chat, latest: { from: 'alice', text: 'bob, what do you think?' } }).addressedToOther, true);
  assert.equal(signalsFor({ chat, latest: { from: 'alice', text: 'hey bob did it work' } }).addressedToOther, true);
  assert.equal(signalsFor({ chat, latest: { from: 'alice', text: 'does bob know?' } }).addressedToOther, false);
});

test('name as address vs third-person name', () => {
  const addressed = ['sissy, what do you think?', 'hey sissy can you check', 'thoughts sissy?', 'Sissy: summarise this'];
  const aboutHer = ['sissy would hate this weather', 'lol sissy moment', 'anyone know if sissy can send emails?', 'did sissy see this'];
  for (const text of addressed) {
    const s = signalsFor({ latest: { from: 'alice', text } });
    assert.equal(s.nameAsAddress, true, `"${text}" should use the name as address`);
  }
  for (const text of aboutHer) {
    const s = signalsFor({ latest: { from: 'alice', text } });
    assert.equal(s.nameMentioned, true);
    assert.equal(s.nameAsAddress, false, `"${text}" is third person`);
  }
});

test('follow-up window: strong within 2 min, weak within 10 min, none beyond or for other people', () => {
  const sissySaid = { from: 'sissy', text: 'Answer.', ago: 0 };
  const followUpAfter = (agoSeconds, from = 'alice', chatBefore = []) => signalsFor({
    chat: [{ from: 'alice', text: 'question', ago: agoSeconds + 5 }, { ...sissySaid, ago: agoSeconds }, ...chatBefore],
    latest: { from, text: 'and then?' },
  });

  assert.equal(followUpAfter(30).followUp, 'strong');
  assert.equal(followUpAfter(STRONG_FOLLOWUP_WINDOW_MS / 1000 + 10).followUp, 'weak');
  assert.equal(followUpAfter(WEAK_FOLLOWUP_WINDOW_MS / 1000 + 10).followUp, null);
  assert.equal(followUpAfter(30, 'bob').followUp, null, 'a bystander is not in conversation with her');
  assert.equal(followUpAfter(30, 'alice', [{ from: 'bob', text: 'interjection', ago: 10 }]).followUp, 'weak',
    'another human spoke in between: downgrade to weak');
});

test('human exchange: two humans talking, not when Sissy is in the tail or a single speaker', () => {
  const exchange = signalsFor({
    chat: [{ from: 'alice', text: 'did you submit?', ago: 60 }, { from: 'bob', text: 'yes', ago: 30 }],
    latest: { from: 'alice', text: 'nice' },
  });
  assert.equal(exchange.humanExchange, true);

  const monologue = signalsFor({
    chat: [{ from: 'alice', text: 'one', ago: 60 }, { from: 'alice', text: 'two', ago: 30 }],
    latest: { from: 'alice', text: 'three' },
  });
  assert.equal(monologue.humanExchange, false);

  const withSissy = signalsFor({
    chat: [{ from: 'alice', text: 'q', ago: 60 }, { from: 'sissy', text: 'a', ago: 30 }],
    latest: { from: 'bob', text: 'cool' },
  });
  assert.equal(withSissy.humanExchange, false);

  const stale = signalsFor({
    chat: [{ from: 'alice', text: 'did you submit?', ago: 3600 }, { from: 'bob', text: 'yes', ago: 3500 }],
    latest: { from: 'alice', text: 'nice' },
  });
  assert.equal(stale.humanExchange, false, 'an hour-old exchange is not "mid-conversation"');
});

test('rate limit: recent cooldown and too many bot messages in the window', () => {
  const cooling = signalsFor({
    chat: [{ from: 'alice', text: 'q', ago: 100 }, { from: 'sissy', text: 'a', ago: 60 }],
    latest: { from: 'carol', text: 'what about me?' },
  });
  assert.equal(cooling.rateLimited, true);

  const rested = signalsFor({
    chat: [{ from: 'alice', text: 'q', ago: 3600 }, { from: 'sissy', text: 'a', ago: 3500 }],
    latest: { from: 'carol', text: 'what about me?' },
  });
  assert.equal(rested.rateLimited, false);

  const chatty = [];
  for (let i = 0; i < RATE_LIMIT_BOT_MESSAGES; i++) chatty.push({ from: 'sissy', text: `a${i}`, ago: 3600 - i * 10 });
  assert.equal(signalsFor({ chat: chatty, latest: { from: 'carol', text: 'hm?' } }).rateLimited, true);
});

test('question and topic signals', () => {
  assert.equal(signalsFor({ latest: { from: 'alice', text: 'how do I compute alpha' } }).isQuestion, true);
  assert.equal(signalsFor({ latest: { from: 'alice', text: 'the room is cold' } }).isQuestion, false);
  const group = signalsFor({ latest: { from: 'alice', text: 'does anyone know the room?' } });
  assert.equal(group.groupQuestion, true);
  assert.equal(signalsFor({ latest: { from: 'alice', text: 'inter-annotator agreement on mturk is low' } }).topicRelevant, true);
  assert.equal(signalsFor({ latest: { from: 'alice', text: 'lunch at noon' } }).topicRelevant, false);
});

test('DM snapshot: isDM set, no human exchange possible', () => {
  const s = signalsFor({ dm: true, latest: { from: 'alice', text: 'hi' } });
  assert.equal(s.isDM, true);
  assert.equal(s.humanExchange, false);
});

test('every shared scenario produces a complete signal object', () => {
  for (const scenario of SCENARIOS) {
    const s = extractSignals(buildSnapshot(scenario));
    for (const key of ['tagged', 'replyToBot', 'addressedToOther', 'closing', 'isQuestion', 'humanExchange', 'rateLimited', 'followUp']) {
      assert.ok(key in s, `scenario "${scenario.name}" missing signal ${key}`);
    }
  }
});
