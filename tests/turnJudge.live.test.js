// Real OpenRouter calls: runs every scenario through decideTurn with the production judge.
// Opt-in (costs a few cents of tokens):  RUN_LIVE_JUDGE=1 node --env-file=.env --test test/turnJudge.live.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideTurn, formatTurnLog, SOURCE_JUDGE, SOURCE_RULE } from '../src/turnTaking.js';
import { MODEL_FAST } from '../src/fast-model.js';
import { SCENARIOS, buildSnapshot } from './turnFixtures.js';

const LIVE_ENABLED = process.env.RUN_LIVE_JUDGE === '1' && Boolean(process.env.OPENROUTER_APIKEY);
const MIN_JUDGE_ACCURACY = 0.9;

test('live judge: every scenario gets the expected talk/skip decision', { skip: !LIVE_ENABLED && 'set RUN_LIVE_JUDGE=1 and OPENROUTER_APIKEY' }, async () => {
  console.log(`judge model: ${MODEL_FAST}`);
  const rows = [];
  for (const scenario of SCENARIOS) {
    const snapshot = buildSnapshot(scenario);
    const started = Date.now();
    const decision = await decideTurn(snapshot);
    const ms = Date.now() - started;
    rows.push({ scenario, decision, ms });
    console.log(`${decision.talk === scenario.expectTalk ? 'OK ' : 'BAD'} ${String(ms).padStart(5)}ms ${scenario.name}\n      ${formatTurnLog(snapshot, decision)}`);
  }

  const judged = rows.filter(r => r.scenario.decidedBy === 'judge');
  const ruled = rows.filter(r => r.scenario.decidedBy === 'rule');
  const judgeCorrect = judged.filter(r => r.decision.talk === r.scenario.expectTalk).length;
  console.log(`rule-decided: ${ruled.length}, judge-decided: ${judged.length}, judge correct: ${judgeCorrect}/${judged.length}`);

  for (const r of ruled) {
    assert.equal(r.decision.source, SOURCE_RULE, `"${r.scenario.name}" should be decided by rules without an LLM call`);
    assert.equal(r.decision.talk, r.scenario.expectTalk, `rule decision wrong for "${r.scenario.name}"`);
  }
  for (const r of judged) {
    assert.equal(r.decision.source, SOURCE_JUDGE, `"${r.scenario.name}" judge call must succeed, got ${r.decision.source}: ${r.decision.judgeReason}`);
  }
  assert.ok(judgeCorrect / judged.length >= MIN_JUDGE_ACCURACY, `judge accuracy ${judgeCorrect}/${judged.length} below ${MIN_JUDGE_ACCURACY}`);
});
