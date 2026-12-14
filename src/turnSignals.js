// Pure, deterministic signal extraction for Sissy's turn-taking decision.
// No I/O: everything works on a plain "turn snapshot" so it is unit-testable
// (see test/turnSignals.test.js). The Discord -> snapshot adapter lives in turnTaking.js.
//
// Snapshot shape:
//   {
//     isDM: boolean,
//     bot: { id, name },
//     message: { id, authorId, authorName, content, createdAt, mentionedUserIds[],
//                hasAttachments, reference: { authorId, authorName, content } | null },
//     recent: [ { id, authorId, authorName, content, createdAt, replyToAuthorId|null,
//                 mentionedUserIds[] } ]   // oldest first, excludes `message`, includes Sissy's own
//   }

export const BOT_NAME = 'Sissy';

const MS_PER_MINUTE = 60 * 1000;

// Follow-up windows: how long after Sissy spoke the person she talked to is still "in conversation" with her.
export const STRONG_FOLLOWUP_WINDOW_MS = 2 * MS_PER_MINUTE; // short-circuits to talk
export const WEAK_FOLLOWUP_WINDOW_MS = 10 * MS_PER_MINUTE;  // goes to the judge with this signal

// Two or more humans talking among themselves in the last few messages.
export const HUMAN_EXCHANGE_MESSAGES = 3;
export const HUMAN_EXCHANGE_WINDOW_MS = 3 * MS_PER_MINUTE;

// Anti-spam: don't dominate a channel with unsolicited replies.
export const RATE_WINDOW_MESSAGES = 10;
export const RATE_LIMIT_BOT_MESSAGES = 4;
export const UNSOLICITED_COOLDOWN_MS = 3 * MS_PER_MINUTE;

const MAX_CLOSING_TOKENS = 6;

const GREETING_PREFIX = '(?:(?:hey|hi|hello|yo|ok|okay|so)[,\\s]+)?';
const SENTENCE_PUNCTUATION_RE = /[.,!?;:"'`()\-~*_]/g;
const ZERO_WIDTH_JOINER = '\\u200d';
const VARIATION_SELECTOR_16 = '\\ufe0f';
const EMOJI_ONLY_RE = new RegExp(
  `^(?:[\\p{Extended_Pictographic}${ZERO_WIDTH_JOINER}${VARIATION_SELECTOR_16}\\s]|:\\w+:)+$`, 'u');
const QUESTION_START_RE = /^(who|what|when|where|why|how|which|is|are|can|could|does|do|did|should|would|will)\b/i;
const GROUP_QUESTION_RE = /\b(anyone|anybody|someone|somebody|any ideas|any suggestions|who knows|who here|does any|do any)\b/i;

// Pure acknowledgements. Deliberately excludes yes/no/sure: those answer a
// question Sissy may have asked and deserve a reply.
const CLOSING_WORDS = new Set([
  'thanks', 'thank', 'you', 'so', 'much', 'a', 'lot', 'thx', 'ty', 'cheers', 'appreciate', 'it', 'that',
  'ok', 'okay', 'k', 'kk', 'cool', 'nice', 'great', 'perfect', 'awesome', 'got', 'gotcha', 'works', 'helps',
  'makes', 'sense', 'will', 'do', 'sounds', 'good', 'np', 'lol', 'lmao', 'haha', 'hehe', 'hah',
]);

// Topics Sissy has genuine expertise in (the CC research group's areas).
const TOPIC_KEYWORDS_RE = /\b(crowd\s?sourc\w*|crowd\s?work\w*|mturk|prolific|annotat\w*|inter-?annotator|human computation|collective intelligence|hci|user study|llm\w*|gpt|prompt\w*|paper|arxiv|doi|citation|reviewer|deadline|thesis|dataset|survey|methodology|bias)\b/i;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalise(text) {
  return text.trim().toLowerCase();
}

// Explicit tag: a real Discord mention of the bot, or a literal "@sissy" in the text.
export function isTagged(message, bot) {
  return message.mentionedUserIds.includes(bot.id) ||
    new RegExp(`@${escapeRegExp(bot.name)}\\b`, 'i').test(message.content);
}

function mentionsName(content, botName) {
  return new RegExp(`\\b${escapeRegExp(botName)}\\b`, 'i').test(content);
}

// Her name used as a form of address ("sissy, ...", "hey sissy ...", "... thoughts sissy?")
// rather than talked about in the third person ("sissy would hate this").
function usesNameAsAddress(content, botName) {
  const name = escapeRegExp(botName);
  const text = content.trim();
  const vocativeLeading = new RegExp(`^${GREETING_PREFIX}${name}[,:!?]`, 'i');
  const greetingLeading = new RegExp(`^(?:hey|hi|hello|yo)[,\\s]+${name}\\b`, 'i');
  const trailing = new RegExp(`[,\\s]${name}[?!.\\s]*$`, 'i');
  return vocativeLeading.test(text) || greetingLeading.test(text) || trailing.test(text);
}

// "thanks!", "ok", "lol", emoji-only ... messages that close a thread and need no reply.
export function isClosing(message, bot) {
  const stripped = message.content
    .replace(new RegExp(`@?${escapeRegExp(bot.name)}\\b`, 'ig'), '')
    .trim();
  if (stripped === '') return false; // a bare ping or an attachment-only message is a summons, not a goodbye
  if (stripped.includes('?')) return false;
  if (EMOJI_ONLY_RE.test(stripped)) return true;
  const tokens = normalise(stripped.replace(SENTENCE_PUNCTUATION_RE, ' ')).split(/\s+/).filter(Boolean);
  return tokens.length > 0 &&
    tokens.length <= MAX_CLOSING_TOKENS &&
    tokens.every(token => CLOSING_WORDS.has(token));
}

// People Sissy was talking with at her last message: who she replied to / mentioned,
// plus whoever spoke right before her.
function conversationPartners(recent, botLastIndex, bot) {
  const botLast = recent[botLastIndex];
  const partners = new Set(botLast.mentionedUserIds.filter(id => id !== bot.id));
  if (botLast.replyToAuthorId && botLast.replyToAuthorId !== bot.id) partners.add(botLast.replyToAuthorId);
  const triggering = recent[botLastIndex - 1];
  if (triggering && triggering.authorId !== bot.id) partners.add(triggering.authorId);
  return partners;
}

function lastIndexOfAuthor(recent, authorId) {
  for (let i = recent.length - 1; i >= 0; i--) if (recent[i].authorId === authorId) return i;
  return -1;
}

function extractBotHistorySignals(snapshot) {
  const { bot, message, recent } = snapshot;
  const botLastIndex = lastIndexOfAuthor(recent, bot.id);
  const botMessagesInWindow = recent.slice(-RATE_WINDOW_MESSAGES).filter(m => m.authorId === bot.id).length;
  if (botLastIndex === -1) {
    return { msSinceBotLast: null, botSpokeLast: false, partnerOfBot: false, othersSinceBotLast: 0, followUp: null, botMessagesInWindow };
  }

  const msSinceBotLast = message.createdAt - recent[botLastIndex].createdAt;
  const sinceBot = recent.slice(botLastIndex + 1);
  const othersSinceBotLast = sinceBot.filter(m => m.authorId !== message.authorId).length;
  const partnerOfBot = conversationPartners(recent, botLastIndex, bot).has(message.authorId);

  let followUp = null;
  if (partnerOfBot && msSinceBotLast <= WEAK_FOLLOWUP_WINDOW_MS) {
    followUp = othersSinceBotLast === 0 && msSinceBotLast <= STRONG_FOLLOWUP_WINDOW_MS ? 'strong' : 'weak';
  }
  return {
    msSinceBotLast,
    botSpokeLast: botLastIndex === recent.length - 1,
    partnerOfBot,
    othersSinceBotLast,
    followUp,
    botMessagesInWindow,
  };
}

// Is the message aimed at another person: a reply to someone else, a tag of
// someone else (without tagging Sissy), or it opens with another participant's name.
function extractAddresseeSignals(snapshot) {
  const { bot, message, recent } = snapshot;
  const tagged = isTagged(message, bot);
  const mentionsOthers = message.mentionedUserIds.some(id => id !== bot.id && id !== message.authorId);
  const replyAuthorId = message.reference?.authorId ?? null;
  const replyToBot = replyAuthorId === bot.id;
  const replyToOther = replyAuthorId !== null && replyAuthorId !== bot.id && replyAuthorId !== message.authorId;

  const participantNames = new Set(recent
    .filter(m => m.authorId !== bot.id && m.authorId !== message.authorId)
    .map(m => m.authorName));
  if (message.reference && replyToOther) participantNames.add(message.reference.authorName);
  const opensWithOtherName = [...participantNames].some(name =>
    new RegExp(`^${GREETING_PREFIX}@?${escapeRegExp(name)}\\b`, 'i').test(message.content.trim()));

  return {
    tagged,
    replyToBot,
    replyToOther,
    addressedToOther: replyToOther || (mentionsOthers && !tagged) || opensWithOtherName,
    nameMentioned: mentionsName(message.content, bot.name),
    nameAsAddress: usesNameAsAddress(message.content, bot.name),
  };
}

// Several humans talking to each other with no bot message in between.
function isHumanExchange(snapshot) {
  const { bot, message, recent } = snapshot;
  const tail = recent.slice(-HUMAN_EXCHANGE_MESSAGES);
  if (tail.length === 0 || tail.some(m => m.authorId === bot.id)) return false;
  if (message.createdAt - tail[0].createdAt > HUMAN_EXCHANGE_WINDOW_MS) return false;
  const authors = new Set([...tail.map(m => m.authorId), message.authorId]);
  return authors.size >= 2;
}

export function extractSignals(snapshot) {
  const { bot, message, isDM } = snapshot;
  const text = message.content;
  const isQuestion = text.includes('?') || QUESTION_START_RE.test(text.trim());
  const history = extractBotHistorySignals(snapshot);

  return {
    isDM,
    ...extractAddresseeSignals(snapshot),
    ...history,
    closing: isClosing(message, bot),
    isQuestion,
    groupQuestion: isQuestion && GROUP_QUESTION_RE.test(text),
    topicRelevant: TOPIC_KEYWORDS_RE.test(text),
    humanExchange: !isDM && isHumanExchange(snapshot),
    rateLimited: history.botMessagesInWindow >= RATE_LIMIT_BOT_MESSAGES ||
      (history.msSinceBotLast !== null && history.msSinceBotLast < UNSOLICITED_COOLDOWN_MS),
  };
}
