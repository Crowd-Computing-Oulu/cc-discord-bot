import { test, describe, before, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { fakeClient, HOUR_MS, MINUTE_MS } from './autonomy-fakes.js';

process.env.DB_PATH = ':memory:';
const { default: db } = await import('../src/database.js');
const { tickAutonomy } = await import('../src/autonomy.js');
const { WAKE_INTERVAL_MS, WAKE_JITTER_MS, ENV_AUTONOMY_ENABLED, SESSION_TRIGGER_SCHEDULED, CHANNEL_GENERAL } = await import('../src/autonomy-config.js');

const { AutonomySession } = db;

// tickAutonomy keeps its schedule in module state, so these tests are one
// ordered story: startup -> not due -> due -> next one not due -> night -> morning.
const FINISH_NOTHING = {
  data: {
    choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'finish_session', arguments: JSON.stringify({ decision: 'nothing' }) } }] } }],
    usage: { total_tokens: 50 },
  },
};

const hoursAfter = (base, hours) => new Date(base.getTime() + hours * HOUR_MS);
const T0 = new Date('2026-12-14T08:00:00Z'); // 10:00 Helsinki
const sessionCount = () => AutonomySession.count();

before(async () => { await db.initialize(); });
afterEach(() => { mock.restoreAll(); delete process.env[ENV_AUTONOMY_ENABLED]; });

describe('tickAutonomy', () => {
  const { client } = fakeClient({ [CHANNEL_GENERAL]: [] });
  const modelCalls = () => axios.post.mock.callCount();
  const stubModel = () => mock.method(axios, 'post', async () => FINISH_NOTHING);

  test('does nothing when the Discord client is not ready', async () => {
    stubModel();
    await tickAutonomy({ ...client, isReady: () => false }, T0);
    assert.equal(await sessionCount(), 0);
    assert.equal(modelCalls(), 0);
  });

  test('does nothing when autonomy is disabled by environment', async () => {
    stubModel();
    process.env[ENV_AUTONOMY_ENABLED] = 'false';
    await tickAutonomy(client, hoursAfter(T0, 10));
    assert.equal(await sessionCount(), 0);
  });

  test('first tick only schedules the first wake (interval +/- jitter ahead), it does not wake immediately', async () => {
    stubModel();
    await tickAutonomy(client, T0);
    assert.equal(await sessionCount(), 0, 'no session at startup');
    await tickAutonomy(client, new Date(T0.getTime() + WAKE_INTERVAL_MS - WAKE_JITTER_MS - MINUTE_MS));
    assert.equal(await sessionCount(), 0, 'still before the earliest possible wake');
  });

  test('after the latest possible wake time has passed, exactly one scheduled session runs', async () => {
    stubModel();
    const due = new Date(T0.getTime() + WAKE_INTERVAL_MS + WAKE_JITTER_MS + MINUTE_MS); // 12:41 + ... still daytime
    await tickAutonomy(client, due);
    const sessions = await AutonomySession.findAll();
    console.log('  sessions:', sessions.map(s => `${s.trigger} ${s.decision} dryRun=${s.dryRun}`));
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].trigger, SESSION_TRIGGER_SCHEDULED);
    assert.equal(sessions[0].decision, 'nothing');
    assert.equal(modelCalls(), 1);

    await tickAutonomy(client, new Date(due.getTime() + 5000));
    await tickAutonomy(client, new Date(due.getTime() + 10000));
    assert.equal(await sessionCount(), 1, 'the 5-second loop must not retrigger a session');
  });

  test('a wake that comes due at night is deferred to the morning instead of running', async () => {
    stubModel();
    const night = new Date('2026-12-15T01:00:00Z'); // 03:00 Helsinki, well past any scheduled wake
    await tickAutonomy(client, night);
    assert.equal(await sessionCount(), 1, 'no session during quiet hours');
    const morningBeforeJitter = new Date('2026-12-15T05:59:00Z'); // 07:59
    await tickAutonomy(client, morningBeforeJitter);
    assert.equal(await sessionCount(), 1, 'still quiet at 07:59');
  });

  test('once the deferred time arrives in the morning, the next session runs', async () => {
    stubModel();
    const lateMorning = new Date('2026-12-15T09:30:00Z'); // 11:30 Helsinki, after 08:00 + max jitter
    await tickAutonomy(client, lateMorning);
    assert.equal(await sessionCount(), 2);
    assert.equal(modelCalls(), 1);
  });
});
