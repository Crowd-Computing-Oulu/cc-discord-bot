import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADDRESSEE_SISSY,
  ADDRESSEE_UNCLEAR,
  DECISION_SKIP,
  DECISION_TALK,
  JudgeResponseError,
  buildJudgeMessages,
  parseJudgement,
} from '../src/turnJudge.js';
import { extractSignals } from '../src/turnSignals.js';
import { buildSnapshot } from './turnFixtures.js';

test('parseJudgement: plain JSON', () => {
  const j = parseJudgement('{"addressee":"sissy","reason":"direct question","decision":"talk","confidence":0.9}');
  assert.deepEqual(j, { decision: DECISION_TALK, addressee: ADDRESSEE_SISSY, confidence: 0.9, reason: 'direct question' });
});

test('parseJudgement: tolerates code fences, prose around JSON and upper-case values', () => {
  const j = parseJudgement('Here you go:\n```json\n{"addressee":"Sissy","reason":"r","decision":"SKIP","confidence":"0.4"}\n```');
  assert.equal(j.decision, DECISION_SKIP);
  assert.equal(j.addressee, ADDRESSEE_SISSY);
  assert.equal(j.confidence, 0.4);
});

test('parseJudgement: unknown addressee degrades to unclear instead of failing', () => {
  assert.equal(parseJudgement('{"addressee":"bob","decision":"skip","confidence":0.5}').addressee, ADDRESSEE_UNCLEAR);
});

test('parseJudgement: malformed replies raise JudgeResponseError with the raw content', () => {
  const bad = [
    ['', /no JSON object/],
    ['YES', /no JSON object/],
    ['{"decision": "talk", "confidence": }', /not valid JSON/],
    ['{"decision":"maybe","addressee":"sissy","confidence":0.5}', /invalid decision/],
    ['{"decision":"talk","addressee":"sissy","confidence":1.5}', /invalid confidence/],
    ['{"decision":"talk","addressee":"sissy"}', /invalid confidence/],
  ];
  for (const [raw, pattern] of bad) {
    assert.throws(() => parseJudgement(raw), err => {
      console.log(`  "${raw}" -> ${err.name}: ${err.message}`);
      return err instanceof JudgeResponseError && pattern.test(err.message) && err.rawContent === raw;
    });
  }
});

test('buildJudgeMessages: prompt carries context, signals, reply reference and the latest message', () => {
  const snapshot = buildSnapshot({
    chat: [
      { from: 'alice', text: 'sissy which paper introduced Dawid-Skene?', ago: 95 },
      { from: 'sissy', text: 'Dawid and Skene, 1979.', ago: 60 },
    ],
    latest: { from: 'alice', text: 'which journal?', replyTo: 'sissy', replyToText: 'Dawid and Skene, 1979.' },
  });
  const [system, user] = buildJudgeMessages(snapshot, extractSignals(snapshot));
  console.log(user.content);

  assert.equal(system.role, 'system');
  assert.match(system.content, /JSON/);
  assert.match(user.content, /\[1m35s ago\] alice: sissy which paper/);
  assert.match(user.content, /\[1m0s ago\] Sissy \(you\): Dawid and Skene, 1979\./);
  assert.match(user.content, /is a Discord reply to one of Sissy's messages: true/);
  assert.match(user.content, /Sissy last spoke 1m0s ago; sender is someone she was talking with: true/);
  assert.match(user.content, /follow-up window .*: strong/);
  assert.match(user.content, /Latest message to judge, from alice:\n"which journal\?"/);
  assert.match(user.content, /Discord reply to Sissy: "Dawid and Skene, 1979\."/);
});

test('buildJudgeMessages: long messages are truncated and an empty channel is stated', () => {
  const snapshot = buildSnapshot({ latest: { from: 'alice', text: 'x'.repeat(1000) } });
  const [, user] = buildJudgeMessages(snapshot, extractSignals(snapshot));
  assert.match(user.content, /\(no earlier messages\)/);
  assert.ok(user.content.length < 2500, `prompt unexpectedly long: ${user.content.length}`);
  assert.match(user.content, /x\.\.\."/);
});
