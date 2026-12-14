import { test, describe, beforeEach, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_PATH = ':memory:';
const { default: db } = await import('../src/database.js');
const journal = await import('../src/autonomy-journal.js');
const config = await import('../src/autonomy-config.js');

const { JournalEntry, BotMemory } = db;
const { interestKey, loadInterests, loadRecentJournal, formatInterestsBlock, formatJournalBlock, validateFinish, saveFinish } = journal;
const { INTEREST_KEY_PREFIX, MAX_INTEREST_ENTRIES, MAX_INTEREST_UPDATES_PER_SESSION, JOURNAL_MAX_CHARS, INTEREST_MAX_CHARS, JOURNAL_CONTEXT_ENTRIES } = config;

const NOW = new Date('2026-12-14T10:00:00Z');
const NOTE_KEY = 'notes/person/szabodanika';

before(async () => { await db.initialize(); });
beforeEach(async () => {
  await JournalEntry.destroy({ where: {} });
  await BotMemory.destroy({ where: {} });
});

describe('interestKey', () => {
  test('slugifies a topic under the interests/ prefix', () => {
    assert.equal(interestKey('Crowd Work & Pay: fair?'), 'interests/crowd_work_pay_fair');
  });

  test('is stable for case and punctuation variants so a revised opinion overwrites rather than duplicates', () => {
    assert.equal(interestKey('LLM annotators'), interestKey('  llm   Annotators! '));
  });
});

describe('validateFinish', () => {
  test('accepts "nothing" without a journal entry', async () => {
    assert.equal(await validateFinish({ decision: 'nothing' }), null);
  });

  const rejections = [
    ['an unknown decision', { decision: 'sing', journal: 'la' }, /decision must be one of/],
    ['a think session without a journal', { decision: 'think', journal: '  ' }, /journal entry/],
    ['a journal over the length limit', { decision: 'think', journal: 'x'.repeat(JOURNAL_MAX_CHARS + 1) }, /too long/],
    ['interests that are not an array', { decision: 'think', journal: 'ok', interests: 'tea' }, /array/],
    ['too many interest updates', { decision: 'think', journal: 'ok', interests: Array.from({ length: MAX_INTEREST_UPDATES_PER_SESSION + 1 }, (_, i) => ({ topic: `t${i}`, opinion: 'o' })) }, /at most/],
    ['an interest without a topic', { decision: 'think', journal: 'ok', interests: [{ topic: '!!!', opinion: 'o' }] }, /needs a topic/],
    ['an over-long opinion', { decision: 'think', journal: 'ok', interests: [{ topic: 'tea', opinion: 'x'.repeat(INTEREST_MAX_CHARS + 1) }] }, /too long/],
  ];
  for (const [label, args, pattern] of rejections) {
    test(`rejects ${label}`, async () => {
      const problem = await validateFinish(args);
      console.log(`  problem: ${problem}`);
      assert.match(problem ?? '', pattern);
    });
  }

  test('rejects a new interest once the interest list is full, but allows revising or dropping existing ones', async () => {
    for (let i = 0; i < MAX_INTEREST_ENTRIES; i++) {
      await BotMemory.create({ key: `${INTEREST_KEY_PREFIX}topic_${i}`, value: 'x', category: 'preferences', updatedAt: NOW });
    }
    const full = await validateFinish({ decision: 'think', journal: 'ok', interests: [{ topic: 'brand new', opinion: 'hm' }] });
    assert.match(full ?? '', /already hold/, 'a new interest must be refused when full');
    assert.equal(await validateFinish({ decision: 'think', journal: 'ok', interests: [{ topic: 'topic 3', opinion: 'revised' }] }), null);
    assert.equal(await validateFinish({ decision: 'think', journal: 'ok', interests: [{ topic: 'topic 3', opinion: '' }, { topic: 'brand new', opinion: 'hm' }] }), null,
      'dropping one while adding one stays within the cap');
  });
});

describe('saveFinish', () => {
  test('writes a journal entry of the chosen kind and stores opinions as interests/ BotMemory entries', async () => {
    await saveFinish({
      decision: 'browse', journal: 'Read about label noise. Not convinced.',
      interests: [{ topic: 'label noise', opinion: 'Overrated as an excuse for bad task design.' }],
    }, NOW);
    const entries = await JournalEntry.findAll();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'browse');
    assert.equal(entries[0].content, 'Read about label noise. Not convinced.');
    const interests = await loadInterests();
    console.log('  interests:', interests.map(i => `${i.key}=${i.value}`));
    assert.deepEqual(interests.map(i => i.key), ['interests/label_noise']);
    assert.equal(interests[0].category, 'preferences');
  });

  test('"nothing" writes no journal entry', async () => {
    await saveFinish({ decision: 'nothing' }, NOW);
    assert.equal(await JournalEntry.count(), 0);
  });

  test('updating a topic overwrites its opinion; an empty opinion drops it', async () => {
    await saveFinish({ decision: 'think', journal: 'a', interests: [{ topic: 'sauna', opinion: 'overhyped' }] }, NOW);
    await saveFinish({ decision: 'think', journal: 'b', interests: [{ topic: 'Sauna', opinion: 'actually fine' }] }, NOW);
    let interests = await loadInterests();
    assert.deepEqual(interests.map(i => i.value), ['actually fine']);
    await saveFinish({ decision: 'think', journal: 'c', interests: [{ topic: 'sauna', opinion: '' }] }, NOW);
    interests = await loadInterests();
    assert.equal(interests.length, 0);
  });

  test('never touches non-interest memory such as notes', async () => {
    await BotMemory.create({ key: NOTE_KEY, value: 'Last updated: today', category: 'people', updatedAt: NOW });
    await saveFinish({ decision: 'think', journal: 'a', interests: [{ topic: 'sauna', opinion: 'x' }] }, NOW);
    assert.equal((await loadInterests()).length, 1);
    assert.ok(await BotMemory.findByPk(NOTE_KEY), 'notes must survive');
  });
});

describe('loading and formatting for the wake prompt', () => {
  test('loadRecentJournal returns the newest entries, capped, and formatJournalBlock lists them oldest first', async () => {
    for (let i = 0; i < JOURNAL_CONTEXT_ENTRIES + 3; i++) {
      await JournalEntry.create({ kind: 'think', content: `entry ${i}`, createdAt: new Date(NOW.getTime() + i * 60000) });
    }
    const recent = await loadRecentJournal();
    assert.equal(recent.length, JOURNAL_CONTEXT_ENTRIES);
    const block = formatJournalBlock(recent);
    console.log(block);
    assert.ok(block.indexOf(`entry ${JOURNAL_CONTEXT_ENTRIES + 2}`) > block.indexOf(`entry 3`), 'oldest first');
    assert.ok(!block.includes('entry 0'), 'entries beyond the cap are left out');
  });

  test('empty journal and empty interests give an explicit placeholder rather than a blank section', () => {
    assert.match(formatJournalBlock([]), /empty/);
    assert.match(formatInterestsBlock([]), /none yet/);
  });

  test('formatInterestsBlock shows the human-readable topic, not the storage key', async () => {
    await saveFinish({ decision: 'think', journal: 'a', interests: [{ topic: 'finnish weather', opinion: 'a personal affront' }] }, NOW);
    assert.equal(formatInterestsBlock(await loadInterests()), '- finnish_weather: a personal affront');
  });
});
