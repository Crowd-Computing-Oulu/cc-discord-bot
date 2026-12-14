import { test, describe, beforeEach, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  fakeClient, fakeMessage, BOT_USER_ID, HUMAN_ALICE, HUMAN_BOB, SISSY, OTHER_BOT,
  NOON_HELSINKI, MINUTE_MS, HOUR_MS,
} from './autonomy-fakes.js';

process.env.DB_PATH = ':memory:';
const { default: db } = await import('../src/database.js');
const posting = await import('../src/autonomy-posting.js');
const config = await import('../src/autonomy-config.js');

const { DENIAL, normalizeUrl, extractUrls, topicSimilarity, guardedPost, evaluateChannelOpen } = posting;
const { CHANNEL_GENERAL, CHANNEL_INTERESTING_CONTENT, CHANNEL_CC_PRIVATE, AUTONOMY_CHANNELS } = config;
const { AutonomousPost } = db;

const PAPER_URL = 'https://arxiv.org/abs/2401.01234';
const PAPER_POST = `Read this on crowd label noise: ${PAPER_URL}. The ablation on annotator count is the only part that convinced me.`;
const PAPER_TOPIC = 'crowd label noise ablation';
const CASUAL_POST = 'The tram schedule in Oulu is a work of fiction again.';
const CASUAL_TOPIC = 'oulu trams';

const agoMs = (ms, from = NOON_HELSINKI) => new Date(from.getTime() - ms);
const quietChannel = (name, extra = []) => ({
  [name]: [fakeMessage({ author: HUMAN_ALICE, content: 'old chatter', at: agoMs(5 * HOUR_MS) }), ...extra],
});

async function seedPost({ channelName, ago, urls = [], topic = 'seeded topic' }) {
  await AutonomousPost.create({
    channelId: `c-${channelName}`, channelName, content: 'seeded', urls: JSON.stringify(urls),
    topic, createdAt: agoMs(ago),
  });
}

async function attempt({ channels, channelName, text, topic, seenUrls = [], now = NOON_HELSINKI, sessionPosts = 0, dryRun = false }) {
  const { client, sent } = fakeClient(channels);
  const outcome = await guardedPost({
    client, channelName, text, topic, seenUrls: new Set(seenUrls.map(normalizeUrl)), sessionPosts, now, dryRun,
  });
  console.log(`  -> ${channelName}: ${JSON.stringify(outcome)} sent=${sent.length}`);
  return { outcome, sent };
}

before(async () => { await db.initialize(); });
beforeEach(async () => { await AutonomousPost.destroy({ where: {} }); });

describe('normalizeUrl / extractUrls / topicSimilarity', () => {
  test('arXiv abs, pdf and versioned links normalise to the same key', () => {
    const forms = [
      'https://arxiv.org/abs/2401.01234', 'http://www.arxiv.org/pdf/2401.01234v2', 'https://arxiv.org/pdf/2401.01234v3.pdf',
      'https://arxiv.org/abs/2401.01234?utm_source=x#section',
    ];
    const keys = forms.map(normalizeUrl);
    console.log('  keys:', keys);
    assert.equal(new Set(keys).size, 1, `all forms should normalise identically, got ${JSON.stringify(keys)}`);
  });

  test('tracking params, www, trailing slash and fragments are dropped; real query params are kept and ordered', () => {
    assert.equal(normalizeUrl('https://www.Example.com/post/?utm_campaign=a&b=2&a=1#top'), 'example.com/post?a=1&b=2');
  });

  test('different articles on the same host stay different', () => {
    assert.notEqual(normalizeUrl('https://example.com/a'), normalizeUrl('https://example.com/b'));
  });

  test('unparseable input yields null instead of throwing', () => {
    assert.equal(normalizeUrl('http://'), null);
  });

  test('extractUrls strips trailing sentence punctuation and de-duplicates', () => {
    const urls = extractUrls('See https://example.com/x, and again (https://example.com/x). Also https://news.ycombinator.com/item?id=1!');
    console.log('  urls:', urls);
    assert.deepEqual(urls, ['example.com/x', 'news.ycombinator.com/item?id=1']);
  });

  test('topicSimilarity: reordered words match, unrelated topics do not', () => {
    assert.equal(topicSimilarity('LLM annotation bias', 'bias in LLM annotation'), 1);
    assert.ok(topicSimilarity('crowd label noise', 'sauna etiquette') < 0.1);
  });
});

describe('guardedPost: the happy path', () => {
  test('a clean post in #general is sent once, with mentions disabled, and recorded', async () => {
    const { outcome, sent } = await attempt({ channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.posted, true, JSON.stringify(outcome));
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].allowedMentions, { parse: [] }, 'must never be able to ping');
    assert.equal(sent[0].content, CASUAL_POST);
    const rows = await AutonomousPost.findAll();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].channelName, CHANNEL_GENERAL);
    assert.equal(rows[0].topic, CASUAL_TOPIC);
  });

  test('a link post in #interesting-content records the normalised URL', async () => {
    const { outcome } = await attempt({
      channels: quietChannel(CHANNEL_INTERESTING_CONTENT), channelName: CHANNEL_INTERESTING_CONTENT,
      text: PAPER_POST, topic: PAPER_TOPIC, seenUrls: [PAPER_URL],
    });
    assert.equal(outcome.posted, true, JSON.stringify(outcome));
    const [row] = await AutonomousPost.findAll();
    assert.deepEqual(JSON.parse(row.urls), ['arxiv.org/abs/2401.01234']);
  });

  test('dry run runs every check but sends and stores nothing, returning the captured message', async () => {
    const { outcome, sent } = await attempt({ channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC, dryRun: true });
    assert.equal(outcome.posted, false);
    assert.equal(outcome.dryRun, true);
    assert.equal(outcome.message, CASUAL_POST);
    assert.equal(sent.length, 0, 'dry run must not send');
    assert.equal(await AutonomousPost.count(), 0, 'dry run must not count toward caps');
  });

  test('dry run is still refused by the guardrails (it tests the real verdict)', async () => {
    const { outcome } = await attempt({
      channels: quietChannel(CHANNEL_GENERAL, [fakeMessage({ author: HUMAN_BOB, content: 'live!', at: agoMs(MINUTE_MS) })]),
      channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC, dryRun: true,
    });
    assert.equal(outcome.reason, DENIAL.ACTIVE_CONVERSATION);
  });
});

describe('guardedPost: frequency caps', () => {
  test('daily cap: after MAX_POSTS_PER_DAY posts today anywhere, a further post is refused', async () => {
    await seedPost({ channelName: CHANNEL_GENERAL, ago: 3 * HOUR_MS, topic: 'one' });
    await seedPost({ channelName: CHANNEL_CC_PRIVATE, ago: 2 * HOUR_MS, topic: 'two' });
    assert.equal(config.MAX_POSTS_PER_DAY, 2, 'test assumes a cap of 2');
    const { outcome, sent } = await attempt({
      channels: quietChannel(CHANNEL_INTERESTING_CONTENT), channelName: CHANNEL_INTERESTING_CONTENT,
      text: PAPER_POST, topic: PAPER_TOPIC, seenUrls: [PAPER_URL],
    });
    assert.equal(outcome.reason, DENIAL.DAILY_CAP, JSON.stringify(outcome));
    assert.equal(sent.length, 0);
  });

  test('yesterday\'s posts do not count toward today\'s cap', async () => {
    await seedPost({ channelName: CHANNEL_GENERAL, ago: 26 * HOUR_MS, topic: 'one' });
    await seedPost({ channelName: CHANNEL_CC_PRIVATE, ago: 25 * HOUR_MS, topic: 'two' });
    const { outcome } = await attempt({ channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.posted, true, JSON.stringify(outcome));
  });

  test('per-channel daily limit: a second post in the same channel today is refused', async () => {
    await seedPost({ channelName: CHANNEL_GENERAL, ago: 4 * HOUR_MS, topic: 'earlier' });
    const { outcome } = await attempt({ channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.reason, DENIAL.CHANNEL_DAILY_CAP, JSON.stringify(outcome));
  });

  test('per-channel minimum gap: a post inside the gap is refused even on a new calendar day', async () => {
    // 09:00 Helsinki; the last #interesting-content post was at 22:00 the evening before (11h < 12h gap)
    const morning = new Date('2026-12-14T07:00:00Z');
    await AutonomousPost.create({
      channelId: 'c-x', channelName: CHANNEL_INTERESTING_CONTENT, content: 'seeded', urls: '[]', topic: 'prev',
      createdAt: new Date('2026-12-13T20:00:00Z'),
    });
    assert.ok(AUTONOMY_CHANNELS[CHANNEL_INTERESTING_CONTENT].minGapMs > 11 * HOUR_MS, 'test assumes gap > 11h');
    const messages = [fakeMessage({ author: HUMAN_ALICE, content: 'morning', at: agoMs(5 * HOUR_MS, morning) })];
    const { outcome } = await attempt({
      channels: { [CHANNEL_INTERESTING_CONTENT]: messages }, channelName: CHANNEL_INTERESTING_CONTENT,
      text: PAPER_POST, topic: PAPER_TOPIC, seenUrls: [PAPER_URL], now: morning,
    });
    assert.equal(outcome.reason, DENIAL.CHANNEL_GAP, JSON.stringify(outcome));
  });

  test('session limit: a second post in the same session is refused', async () => {
    const { outcome } = await attempt({ channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC, sessionPosts: 1 });
    assert.equal(outcome.reason, DENIAL.SESSION_LIMIT);
  });
});

describe('guardedPost: social norms', () => {
  test('refuses when the last message in the channel is already hers', async () => {
    const channels = quietChannel(CHANNEL_GENERAL, [fakeMessage({ author: SISSY, content: 'my last words', at: agoMs(3 * HOUR_MS) })]);
    const { outcome, sent } = await attempt({ channels, channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.reason, DENIAL.LAST_MESSAGE_IS_OWN, JSON.stringify(outcome));
    assert.equal(sent.length, 0);
  });

  test('refuses while humans are mid-conversation (message 5 min ago)', async () => {
    const channels = quietChannel(CHANNEL_GENERAL, [
      fakeMessage({ author: HUMAN_ALICE, content: 'did the reviews come back?', at: agoMs(6 * MINUTE_MS) }),
      fakeMessage({ author: HUMAN_BOB, content: 'not yet', at: agoMs(5 * MINUTE_MS) }),
    ]);
    const { outcome } = await attempt({ channels, channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.reason, DENIAL.ACTIVE_CONVERSATION, JSON.stringify(outcome));
  });

  test('allows once the humans have been quiet longer than the active-conversation window', async () => {
    const quietFor = config.ACTIVE_CONVERSATION_WINDOW_MS + MINUTE_MS;
    const channels = { [CHANNEL_GENERAL]: [fakeMessage({ author: HUMAN_BOB, content: 'bye', at: agoMs(quietFor) })] };
    const { outcome } = await attempt({ channels, channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.posted, true, JSON.stringify(outcome));
  });

  test('another bot\'s recent message is not a human conversation', async () => {
    const channels = quietChannel(CHANNEL_GENERAL, [fakeMessage({ author: OTHER_BOT, content: 'new email arrived', at: agoMs(MINUTE_MS) })]);
    const { outcome } = await attempt({ channels, channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.posted, true, JSON.stringify(outcome));
  });

  test('an empty channel is fine to post in', async () => {
    const { outcome } = await attempt({ channels: { [CHANNEL_GENERAL]: [] }, channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.posted, true, JSON.stringify(outcome));
  });

  const quietCases = [
    ['03:00 (deep night)', '2026-12-14T01:00:00Z', false],
    ['22:59 (just before quiet hours)', '2026-12-14T20:59:00Z', true],
    ['23:00 (quiet hours start)', '2026-12-14T21:00:00Z', false],
    ['07:59 (just before quiet hours end)', '2026-12-14T05:59:00Z', false],
    ['08:00 (quiet hours end)', '2026-12-14T06:00:00Z', true],
  ];
  for (const [label, iso, allowed] of quietCases) {
    test(`quiet hours: ${label} Helsinki -> ${allowed ? 'allowed' : 'refused'}`, async () => {
      const now = new Date(iso);
      const channels = { [CHANNEL_GENERAL]: [fakeMessage({ author: HUMAN_ALICE, content: 'old', at: agoMs(6 * HOUR_MS, now) })] };
      const { outcome } = await attempt({ channels, channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC, now });
      if (allowed) assert.equal(outcome.posted, true, JSON.stringify(outcome));
      else assert.equal(outcome.reason, DENIAL.QUIET_HOURS, JSON.stringify(outcome));
    });
  }
});

describe('guardedPost: content rules', () => {
  const generalAttempt = (text, extra = {}) => attempt({ channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_GENERAL, text, topic: CASUAL_TOPIC, ...extra });

  for (const [label, text] of [
    ['@everyone', 'hey @everyone look at this'],
    ['@here', '@here lunch?'],
    ['a user mention', 'thoughts <@123456789>?'],
    ['a role mention', '<@&987654321> reminder'],
  ]) {
    test(`pings are refused: ${label}`, async () => {
      const { outcome, sent } = await generalAttempt(text);
      assert.equal(outcome.reason, DENIAL.PING, JSON.stringify(outcome));
      assert.equal(sent.length, 0);
    });
  }

  test('empty message is refused', async () => {
    assert.equal((await generalAttempt('   ')).outcome.reason, DENIAL.EMPTY_MESSAGE);
  });

  test('missing topic is refused (needed for repeat detection)', async () => {
    const { outcome } = await attempt({ channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: ' ' });
    assert.equal(outcome.reason, DENIAL.MISSING_TOPIC);
  });

  test('over-long message is refused', async () => {
    const { outcome } = await generalAttempt('x'.repeat(AUTONOMY_CHANNELS[CHANNEL_GENERAL].maxChars + 1));
    assert.equal(outcome.reason, DENIAL.TOO_LONG, JSON.stringify(outcome));
  });

  test('#interesting-content needs a link', async () => {
    const { outcome } = await attempt({ channels: quietChannel(CHANNEL_INTERESTING_CONTENT), channelName: CHANNEL_INTERESTING_CONTENT, text: 'Just a thought, no link.', topic: 'thought' });
    assert.equal(outcome.reason, DENIAL.LINK_REQUIRED);
  });

  test('a link she never encountered via tools this session is refused (no invented links)', async () => {
    const { outcome } = await attempt({
      channels: quietChannel(CHANNEL_INTERESTING_CONTENT), channelName: CHANNEL_INTERESTING_CONTENT,
      text: PAPER_POST, topic: PAPER_TOPIC, seenUrls: ['https://example.com/something-else'],
    });
    assert.equal(outcome.reason, DENIAL.UNREAD_LINK, JSON.stringify(outcome));
  });

  test('duplicate link: same paper already posted by her, even written as a pdf link with tracking params', async () => {
    await seedPost({ channelName: CHANNEL_INTERESTING_CONTENT, ago: 30 * 24 * HOUR_MS, urls: ['arxiv.org/abs/2401.01234'], topic: 'old paper post' });
    const text = 'Back to this one https://www.arxiv.org/pdf/2401.01234v2.pdf?utm_source=me and its noise model, still the best part of the paper.';
    const { outcome, sent } = await attempt({
      channels: quietChannel(CHANNEL_INTERESTING_CONTENT), channelName: CHANNEL_INTERESTING_CONTENT,
      text, topic: 'noise model revisited', seenUrls: [PAPER_URL],
    });
    assert.equal(outcome.reason, DENIAL.DUPLICATE_LINK, JSON.stringify(outcome));
    assert.equal(sent.length, 0);
  });

  test('duplicate link: a human already shared it in the channel', async () => {
    const channels = quietChannel(CHANNEL_INTERESTING_CONTENT, [
      fakeMessage({ author: HUMAN_BOB, content: `have you seen ${PAPER_URL}`, at: agoMs(2 * HOUR_MS) }),
    ]);
    const { outcome } = await attempt({ channels, channelName: CHANNEL_INTERESTING_CONTENT, text: PAPER_POST, topic: PAPER_TOPIC, seenUrls: [PAPER_URL] });
    assert.equal(outcome.reason, DENIAL.DUPLICATE_LINK, JSON.stringify(outcome));
  });

  test('duplicate topic: a near-identical topic phrase posted before is refused', async () => {
    await seedPost({ channelName: CHANNEL_CC_PRIVATE, ago: 40 * HOUR_MS, topic: 'noise in crowd labels' });
    const { outcome } = await attempt({
      channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_GENERAL,
      text: 'Label noise again.', topic: 'crowd labels noise',
    });
    assert.equal(outcome.reason, DENIAL.DUPLICATE_TOPIC, JSON.stringify(outcome));
  });

  test('a different topic after an old post is fine', async () => {
    await seedPost({ channelName: CHANNEL_CC_PRIVATE, ago: 40 * HOUR_MS, topic: 'noise in crowd labels' });
    const { outcome } = await attempt({ channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_GENERAL, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.posted, true, JSON.stringify(outcome));
  });

  test('unknown channel name is refused', async () => {
    const { outcome } = await attempt({ channels: quietChannel('random'), channelName: 'random', text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.reason, DENIAL.UNKNOWN_CHANNEL);
  });

  test('an allowed channel that does not exist on this server is reported, not crashed on', async () => {
    const { outcome } = await attempt({ channels: quietChannel(CHANNEL_GENERAL), channelName: CHANNEL_CC_PRIVATE, text: CASUAL_POST, topic: CASUAL_TOPIC });
    assert.equal(outcome.reason, DENIAL.CHANNEL_NOT_FOUND);
  });
});

describe('evaluateChannelOpen', () => {
  test('refuses a channel config that is not allowed', () => {
    const verdict = evaluateChannelOpen({ channelConfig: undefined, now: NOON_HELSINKI, botUserId: BOT_USER_ID, recentMessages: [], recentPosts: [] });
    assert.equal(verdict.reason, DENIAL.UNKNOWN_CHANNEL);
  });

  test('does not depend on the order messages arrive in', () => {
    const messages = [
      fakeMessage({ author: SISSY, content: 'newest is hers', at: agoMs(HOUR_MS) }),
      fakeMessage({ author: HUMAN_ALICE, content: 'older', at: agoMs(3 * HOUR_MS) }),
    ];
    for (const ordering of [messages, [...messages].reverse()]) {
      const verdict = evaluateChannelOpen({ channelConfig: AUTONOMY_CHANNELS[CHANNEL_GENERAL], now: NOON_HELSINKI, botUserId: BOT_USER_ID, recentMessages: ordering, recentPosts: [] });
      assert.equal(verdict.reason, DENIAL.LAST_MESSAGE_IS_OWN);
    }
  });
});
