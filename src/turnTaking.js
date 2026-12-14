// Turn-taking: should Sissy speak after this message?
//
// Pipeline (Judge -> Evaluate -> Verify):
//   1. extractSignals()   cheap deterministic facts (turnSignals.js)
//   2. hardRuleDecision() unambiguous cases are decided by rules alone, no LLM call
//   3. callJudge()        otherwise the LLM proposes { decision, addressee, confidence, reason } (turnJudge.js)
//   4. verifyJudgement()  the proposal is checked against the signals and confidence thresholds
// Every decision carries its reason + signals so it can be logged and debugged.

import axios from 'axios';
import { DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';
import { extractSignals, isTagged, BOT_NAME } from './turnSignals.js';
import {
  callJudge,
  JudgeResponseError,
  DECISION_TALK,
  ADDRESSEE_SISSY,
  ADDRESSEE_GROUP,
} from './turnJudge.js';

export const RECENT_MESSAGES_FETCHED = 15;

export const MIN_TALK_CONFIDENCE = 0.6;
export const MIN_UNSOLICITED_CONFIDENCE = 0.8;

export const SOURCE_RULE = 'rule';
export const SOURCE_JUDGE = 'judge';
export const SOURCE_JUDGE_FAILURE = 'judge-failure';

export const REASONS = {
  CLOSING: 'closing/acknowledgement, nothing to answer',
  DM: 'direct message',
  TAGGED: 'explicitly tagged',
  REPLY_TO_BOT: 'Discord reply to her message',
  ADDRESSED_TO_OTHER: 'message is aimed at someone else',
  STRONG_FOLLOW_UP: 'person she was just talking with continues the conversation',
  HUMAN_EXCHANGE: 'humans are talking among themselves',
  NOTHING_TO_ANSWER: 'not a question, not about her, no ongoing conversation with her',
  RATE_LIMITED: 'she spoke recently, unsolicited reply would dominate the channel',
  JUDGE_ADDRESSED_OTHER: 'judge says the message is for someone else',
  JUDGE_LOW_CONFIDENCE: 'judge confidence below threshold',
  JUDGE_UNSOLICITED_NOT_QUESTION: 'unsolicited chime-in only allowed for questions',
  JUDGE_SKIP: 'judge says skip',
  JUDGE_TALK: 'judge says talk',
  JUDGE_UNAVAILABLE: 'judge unavailable, staying quiet',
};

function ruleDecision(talk, reason) {
  return { talk, source: SOURCE_RULE, reason };
}

// Returns a final decision when the signals are unambiguous, otherwise null (ask the judge).
export function hardRuleDecision(signals) {
  if (signals.closing) return ruleDecision(false, REASONS.CLOSING);
  if (signals.isDM) return ruleDecision(true, REASONS.DM);
  if (signals.tagged) return ruleDecision(true, REASONS.TAGGED);
  if (signals.replyToBot && !signals.addressedToOther) return ruleDecision(true, REASONS.REPLY_TO_BOT);
  if (signals.addressedToOther && !signals.replyToBot) return ruleDecision(false, REASONS.ADDRESSED_TO_OTHER);
  if (signals.followUp === 'strong' && !signals.addressedToOther) return ruleDecision(true, REASONS.STRONG_FOLLOW_UP);
  if (signals.humanExchange && !signals.followUp && !signals.nameMentioned) return ruleDecision(false, REASONS.HUMAN_EXCHANGE);

  const involvesHer = signals.nameMentioned || signals.followUp !== null || signals.replyToBot;
  if (!involvesHer && !signals.isQuestion) return ruleDecision(false, REASONS.NOTHING_TO_ANSWER);
  if (!involvesHer && signals.rateLimited) return ruleDecision(false, REASONS.RATE_LIMITED);
  return null;
}

// Checks the judge's proposal against the signals; the signals always win.
export function verifyJudgement(signals, judgement) {
  const base = {
    source: SOURCE_JUDGE,
    addressee: judgement.addressee,
    confidence: judgement.confidence,
    judgeReason: judgement.reason,
  };
  const skip = reason => ({ ...base, talk: false, reason });

  if (judgement.decision !== DECISION_TALK) return skip(REASONS.JUDGE_SKIP);
  if (judgement.addressee !== ADDRESSEE_SISSY && judgement.addressee !== ADDRESSEE_GROUP) {
    return skip(REASONS.JUDGE_ADDRESSED_OTHER);
  }
  const involvesHer = signals.nameAsAddress || signals.followUp !== null || signals.replyToBot;
  const requiredConfidence = involvesHer ? MIN_TALK_CONFIDENCE : MIN_UNSOLICITED_CONFIDENCE;
  if (judgement.confidence < requiredConfidence) return skip(REASONS.JUDGE_LOW_CONFIDENCE);
  if (!involvesHer && !signals.isQuestion) return skip(REASONS.JUDGE_UNSOLICITED_NOT_QUESTION);
  return { ...base, talk: true, reason: REASONS.JUDGE_TALK };
}

// Never throws on a judge failure: she stays quiet rather than guess.
export async function decideTurn(snapshot, judge = callJudge) {
  const signals = extractSignals(snapshot);
  const forced = hardRuleDecision(signals);
  if (forced) return { ...forced, signals };

  try {
    const judgement = await judge(snapshot, signals);
    return { ...verifyJudgement(signals, judgement), signals };
  } catch (err) {
    if (!(err instanceof JudgeResponseError) && !axios.isAxiosError(err)) throw err;
    return {
      talk: false,
      source: SOURCE_JUDGE_FAILURE,
      reason: REASONS.JUDGE_UNAVAILABLE,
      judgeReason: err.message,
      signals,
    };
  }
}

export function formatTurnLog(snapshot, decision) {
  const { message } = snapshot;
  const verdict = decision.talk ? 'TALK' : 'SKIP';
  const judged = decision.source === SOURCE_RULE
    ? ''
    : ` addressee=${decision.addressee ?? '-'} confidence=${decision.confidence ?? '-'} judge="${decision.judgeReason ?? ''}"`;
  const activeSignals = Object.entries(decision.signals)
    .filter(([, value]) => value !== false && value !== null && value !== 0)
    .map(([key, value]) => (value === true ? key : `${key}=${value}`))
    .join(' ');
  return `[turn] ${verdict} via ${decision.source}: ${decision.reason}${judged} | ${message.authorName}: "${message.content.slice(0, 80)}" | signals: ${activeSignals || 'none'}`;
}

// ─── Discord.js adapter ──────────────────────────────────────────────────────

function toTurnMessage(discordMessage) {
  return {
    id: discordMessage.id,
    authorId: discordMessage.author.id,
    authorName: discordMessage.author.username,
    content: discordMessage.cleanContent,
    createdAt: discordMessage.createdTimestamp,
    mentionedUserIds: [...discordMessage.mentions.users.keys()],
    hasAttachments: discordMessage.attachments.size > 0,
  };
}

// The message a Discord reply points at, or null when it was deleted.
async function fetchReference(discordMessage) {
  if (!discordMessage.reference?.messageId) return null;
  try {
    const referenced = await discordMessage.fetchReference();
    return { authorId: referenced.author.id, authorName: referenced.author.username, content: referenced.cleanContent };
  } catch (err) {
    if (err instanceof DiscordAPIError && err.code === RESTJSONErrorCodes.UnknownMessage) return null;
    throw err;
  }
}

export async function fetchTurnSnapshot(discordMessage, botUser) {
  const bot = { id: botUser.id, name: BOT_NAME };
  const message = { ...toTurnMessage(discordMessage), reference: await fetchReference(discordMessage) };
  if (discordMessage.channel.isDMBased()) return { isDM: true, bot, message, recent: [] };

  const fetched = await discordMessage.channel.messages.fetch({ limit: RECENT_MESSAGES_FETCHED, before: discordMessage.id });
  const recent = [...fetched.values()].reverse().map(m => ({
    ...toTurnMessage(m),
    replyToAuthorId: m.mentions.repliedUser?.id ?? null,
  }));
  return { isDM: false, bot, message, recent };
}

export function isTaggedDiscordMessage(discordMessage, botUser) {
  return isTagged(toTurnMessage(discordMessage), { id: botUser.id, name: BOT_NAME });
}

// Entry point for bot.js: snapshot -> decide -> log the full reasoning.
export async function decideTurnForMessage(discordMessage, botUser, judge = callJudge) {
  const snapshot = await fetchTurnSnapshot(discordMessage, botUser);
  const decision = await decideTurn(snapshot, judge);
  console.log(formatTurnLog(snapshot, decision));
  return decision;
}
