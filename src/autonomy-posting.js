import db from './database.js';
import {
  AUTONOMY_CHANNELS, MAX_POSTS_PER_DAY, MAX_POSTS_PER_SESSION,
  ACTIVE_CONVERSATION_WINDOW_MS, POST_HISTORY_WINDOW_MS, TOPIC_SIMILARITY_THRESHOLD,
  CHANNEL_HISTORY_FETCH_LIMIT,
} from './autonomy-config.js';
import { isQuietHours, startOfHelsinkiDay } from './autonomy-schedule.js';

const { AutonomousPost, Op } = db;

// Hard posting guardrails. Everything here is enforced in code: the model can
// ask to post, but nothing reaches Discord unless every check passes.

export const DENIAL = {
  UNKNOWN_CHANNEL: 'unknown_channel',
  CHANNEL_NOT_FOUND: 'channel_not_found',
  QUIET_HOURS: 'quiet_hours',
  SESSION_LIMIT: 'session_limit',
  DAILY_CAP: 'daily_cap',
  CHANNEL_DAILY_CAP: 'channel_daily_cap',
  CHANNEL_GAP: 'channel_gap',
  LAST_MESSAGE_IS_OWN: 'last_message_is_own',
  ACTIVE_CONVERSATION: 'active_conversation',
  EMPTY_MESSAGE: 'empty_message',
  MISSING_TOPIC: 'missing_topic',
  TOO_LONG: 'too_long',
  PING: 'ping',
  LINK_REQUIRED: 'link_required',
  UNREAD_LINK: 'unread_link',
  DUPLICATE_LINK: 'duplicate_link',
  DUPLICATE_TOPIC: 'duplicate_topic',
};

const URL_RE = /https?:\/\/[^\s<>()\[\]]+/gi;
const TRAILING_PUNCTUATION_RE = /[.,;:!?'"]+$/;
const PING_RE = /@(everyone|here)\b|<@[!&]?\d+>/i;
const TRACKING_PARAM_RE = /^(utm_.*|fbclid|gclid|ref|ref_src|source)$/i;
const ARXIV_PATH_RE = /^\/(?:abs|pdf)\/(.+?)(?:v\d+)?(?:\.pdf)?$/i;
const ARXIV_HOST = 'arxiv.org';
const MIN_TOPIC_WORD_CHARS = 3;

// Canonical form of a URL so the same link written differently still matches:
// no scheme/www/fragment/tracking params/trailing slash, arXiv pdf == abs.
export function normalizeUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl.trim().replace(TRAILING_PUNCTUATION_RE, ''));
  } catch (err) {
    if (err instanceof TypeError) return null;
    throw err;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let pathname = url.pathname.replace(/\/+$/, '');
  if (host === ARXIV_HOST) {
    const match = ARXIV_PATH_RE.exec(pathname);
    if (match) pathname = `/abs/${match[1]}`;
  }
  const params = [...url.searchParams.entries()]
    .filter(([key]) => !TRACKING_PARAM_RE.test(key))
    .sort(([a], [b]) => a.localeCompare(b));
  const query = params.length > 0 ? `?${new URLSearchParams(params).toString()}` : '';
  return `${host}${pathname}${query}`;
}

// Normalised, de-duplicated URLs found in free text.
export function extractUrls(text) {
  const found = (text || '').match(URL_RE) || [];
  return [...new Set(found.map(normalizeUrl).filter(Boolean))];
}

function topicWords(topic) {
  return new Set(
    topic.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length >= MIN_TOPIC_WORD_CHARS)
  );
}

// Word-overlap (Jaccard) similarity between two topic phrases, 0..1.
export function topicSimilarity(topicA, topicB) {
  const a = topicWords(topicA);
  const b = topicWords(topicB);
  if (a.size === 0 || b.size === 0) return 0;
  const shared = [...a].filter(word => b.has(word)).length;
  return shared / (a.size + b.size - shared);
}

const allow = () => ({ allowed: true });
const deny = (reason, detail) => ({ allowed: false, reason, detail });
const refusal = (reason, detail) => ({ posted: false, reason, detail });

function newestFirst(messages) {
  return [...messages].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
}

// Content-independent checks: could she post in this channel right now at all?
// `recentMessages` are the channel's latest Discord messages, `recentPosts`
// her own AutonomousPost rows (any channel), `now` the injected clock.
export function evaluateChannelOpen({ channelConfig, now, botUserId, recentMessages, recentPosts, sessionPosts = 0 }) {
  if (!channelConfig) return deny(DENIAL.UNKNOWN_CHANNEL, 'not an allowed channel');
  if (isQuietHours(now)) return deny(DENIAL.QUIET_HOURS, 'night time in Helsinki');
  if (sessionPosts >= MAX_POSTS_PER_SESSION) return deny(DENIAL.SESSION_LIMIT, `already posted ${sessionPosts} this session`);

  const dayStart = startOfHelsinkiDay(now);
  const postsToday = recentPosts.filter(p => new Date(p.createdAt) >= dayStart);
  if (postsToday.length >= MAX_POSTS_PER_DAY) {
    return deny(DENIAL.DAILY_CAP, `${postsToday.length}/${MAX_POSTS_PER_DAY} autonomous posts today`);
  }
  const channelPosts = recentPosts.filter(p => p.channelName === channelConfig.name);
  const channelPostsToday = channelPosts.filter(p => new Date(p.createdAt) >= dayStart);
  if (channelPostsToday.length >= channelConfig.maxPerDay) {
    return deny(DENIAL.CHANNEL_DAILY_CAP, `#${channelConfig.name} already had ${channelPostsToday.length} autonomous post(s) today`);
  }
  const lastChannelPostAt = Math.max(0, ...channelPosts.map(p => new Date(p.createdAt).getTime()));
  const gapRemainingMs = lastChannelPostAt + channelConfig.minGapMs - now.getTime();
  if (gapRemainingMs > 0) {
    return deny(DENIAL.CHANNEL_GAP, `#${channelConfig.name} gap not over, ${Math.ceil(gapRemainingMs / 60000)} min left`);
  }

  const messages = newestFirst(recentMessages);
  if (messages.length > 0 && messages[0].author.id === botUserId) {
    return deny(DENIAL.LAST_MESSAGE_IS_OWN, `the last message in #${channelConfig.name} is already hers`);
  }
  const lastHuman = messages.find(m => !m.author.bot);
  if (lastHuman && now.getTime() - lastHuman.createdTimestamp < ACTIVE_CONVERSATION_WINDOW_MS) {
    return deny(DENIAL.ACTIVE_CONVERSATION, `${lastHuman.author.username} wrote in #${channelConfig.name} less than ${ACTIVE_CONVERSATION_WINDOW_MS / 60000} min ago`);
  }
  return allow();
}

// Full verdict for a concrete message. `seenUrls` is the set of normalised
// URLs she actually encountered via tools in this session.
export function evaluatePost({ text, topic, seenUrls = new Set(), ...channelState }) {
  const open = evaluateChannelOpen(channelState);
  if (!open.allowed) return open;

  const { channelConfig, recentMessages, recentPosts } = channelState;
  const message = (text || '').trim();
  if (!message) return deny(DENIAL.EMPTY_MESSAGE, 'message is empty');
  if (!topic || !topic.trim()) return deny(DENIAL.MISSING_TOPIC, 'a short topic phrase is required');
  if (message.length > channelConfig.maxChars) {
    return deny(DENIAL.TOO_LONG, `${message.length} chars, limit for #${channelConfig.name} is ${channelConfig.maxChars}`);
  }
  if (PING_RE.test(message)) return deny(DENIAL.PING, 'no @everyone, @here or user/role mentions');

  const urls = extractUrls(message);
  if (channelConfig.requiresLink && urls.length === 0) {
    return deny(DENIAL.LINK_REQUIRED, `#${channelConfig.name} posts need the link you read`);
  }
  const unread = urls.find(url => !seenUrls.has(url));
  if (unread) return deny(DENIAL.UNREAD_LINK, `${unread} did not come up in your research this session`);

  const postedUrls = new Set([
    ...recentPosts.flatMap(p => JSON.parse(p.urls)),
    ...recentMessages.flatMap(m => extractUrls(m.content)),
  ]);
  const duplicate = urls.find(url => postedUrls.has(url));
  if (duplicate) return deny(DENIAL.DUPLICATE_LINK, `${duplicate} was already shared`);

  const similarPost = recentPosts.find(p => topicSimilarity(p.topic, topic) >= TOPIC_SIMILARITY_THRESHOLD);
  if (similarPost) return deny(DENIAL.DUPLICATE_TOPIC, `already posted about "${similarPost.topic}"`);

  return allow();
}

// ─── Discord + DB plumbing ────────────────────────────────────────────────────

export function findChannelByName(client, name) {
  for (const guild of client.guilds.cache.values()) {
    const channel = guild.channels.cache.find(c => c.name === name && c.isTextBased());
    if (channel) return channel;
  }
  return null;
}

export async function loadRecentPosts(now) {
  return AutonomousPost.findAll({
    where: { createdAt: { [Op.gte]: new Date(now.getTime() - POST_HISTORY_WINDOW_MS) } },
    order: [['createdAt', 'DESC']],
  });
}

async function fetchRecentMessages(channel) {
  const fetched = await channel.messages.fetch({ limit: CHANNEL_HISTORY_FETCH_LIMIT });
  return newestFirst([...fetched.values()]);
}

// Which allowed channels exist and whether she could post in each right now.
export async function describeChannelAvailability({ client, now, sessionPosts = 0 }) {
  const recentPosts = await loadRecentPosts(now);
  const result = [];
  for (const channelConfig of Object.values(AUTONOMY_CHANNELS)) {
    const channel = findChannelByName(client, channelConfig.name);
    if (!channel) continue;
    const recentMessages = await fetchRecentMessages(channel);
    const verdict = evaluateChannelOpen({ channelConfig, now, botUserId: client.user.id, recentMessages, recentPosts, sessionPosts });
    result.push({ channel, config: channelConfig, recentMessages, verdict });
  }
  return result;
}

// Checks every guardrail, then sends (or, in dry-run, only captures) the post.
// Returns { posted, dryRun?, reason?, detail?, channelId? }.
export async function guardedPost({ client, channelName, text, topic, seenUrls, sessionPosts, now = new Date(), dryRun = false }) {
  const channelConfig = AUTONOMY_CHANNELS[channelName];
  if (!channelConfig) return refusal(DENIAL.UNKNOWN_CHANNEL, `allowed channels: ${Object.keys(AUTONOMY_CHANNELS).join(', ')}`);
  const channel = findChannelByName(client, channelName);
  if (!channel) return refusal(DENIAL.CHANNEL_NOT_FOUND, `no #${channelName} channel on this server`);

  const verdict = evaluatePost({
    text, topic, seenUrls, sessionPosts, now, channelConfig,
    botUserId: client.user.id,
    recentMessages: await fetchRecentMessages(channel),
    recentPosts: await loadRecentPosts(now),
  });
  if (!verdict.allowed) return refusal(verdict.reason, verdict.detail);

  const message = text.trim();
  if (dryRun) return { posted: false, dryRun: true, channelId: channel.id, message };

  // allowedMentions.parse = [] guarantees nothing is pinged even if a mention slipped through.
  await channel.send({ content: message, allowedMentions: { parse: [] } });
  await AutonomousPost.create({
    channelId: channel.id, channelName, content: message,
    urls: JSON.stringify(extractUrls(message)), topic: topic.trim(), createdAt: now,
  });
  return { posted: true, channelId: channel.id, message };
}
