// LLM judge for Sissy's turn-taking: given the deterministic signals plus recent
// context, returns a structured judgement { decision, addressee, confidence, reason }.
// The judgement is only a proposal: turnTaking.js verifies it against hard rules.

import axios from 'axios';
import { MODEL_FAST } from './fast-model.js';

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const JUDGE_TIMEOUT_MS = 15000;
const JUDGE_MAX_TOKENS = 200;
const JUDGE_TEMPERATURE = 0;
const MAX_CONTEXT_MESSAGE_CHARS = 300;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;

export const DECISION_TALK = 'talk';
export const DECISION_SKIP = 'skip';
export const ADDRESSEE_SISSY = 'sissy';
export const ADDRESSEE_GROUP = 'group';
export const ADDRESSEE_OTHER = 'other';
export const ADDRESSEE_UNCLEAR = 'unclear';

const DECISIONS = [DECISION_TALK, DECISION_SKIP];
const ADDRESSEES = [ADDRESSEE_SISSY, ADDRESSEE_GROUP, ADDRESSEE_OTHER, ADDRESSEE_UNCLEAR];

export class JudgeResponseError extends Error {
  constructor(message, rawContent) {
    super(message);
    this.name = 'JudgeResponseError';
    this.rawContent = rawContent;
  }
}

const JUDGE_SYSTEM_PROMPT = `You are the turn-taking judge for a Discord bot named Sissy, a reserved peer in a research group chat (not an eager assistant). Decide whether Sissy should speak next, in three steps.

STEP 1 - JUDGE: who is the latest message really for? Read the conversation and the "Signals" (facts computed by code, they are reliable). Pick the addressee: "sissy" (talking to her), "group" (an open question or remark to everyone), "other" (aimed at a specific other person), or "unclear".
STEP 2 - EVALUATE: would a thoughtful group member, in Sissy's place, naturally answer now? Consider: was she just talking with this person (a short follow-up continues THEIR conversation with her even without her name); are other humans mid-conversation with each other; is it a question she is uniquely able to answer; has nobody else answered an open question; would she be interrupting or dominating.
STEP 3 - VERIFY: re-check the signals against your choice. Replying to or following up on Sissy means she is addressed. A message aimed at someone else, or a plain thanks/acknowledgement, means skip. Her name used in the third person ("sissy would hate this") is not addressing her.

Rules of thumb:
- Chiming in unprompted is the exception: only for an open question she clearly can answer that nobody else is handling.
- Her name is often used about her, not to her. Without a tag, a reply to her, a follow-up or her name as a form of address, a message that merely mentions Sissy is addressed to other people.
- When truly uncertain, skip with low confidence.

Examples (message -> addressee, decision):
"sissy what do you think of this" -> sissy, talk
"which one is better sissy?" -> sissy, talk
"sissy would hate this weather" -> other, skip
"lol sissy moment" -> other, skip
"did sissy see this one?" -> other, skip (asked to the room about her)
"anyone know if sissy can send emails?" -> other, skip (asked to the room about her)
"has anyone tried LLMs for annotation?" (nobody answered) -> group, talk

Respond with ONLY a JSON object, keys in this order:
{"addressee": "sissy|group|other|unclear", "reason": "<one short sentence>", "decision": "talk|skip", "confidence": <0.0-1.0>}`;

function truncate(text) {
  return text.length > MAX_CONTEXT_MESSAGE_CHARS ? `${text.slice(0, MAX_CONTEXT_MESSAGE_CHARS)}...` : text;
}

function formatAge(ms) {
  const seconds = Math.round(ms / MS_PER_SECOND);
  if (seconds < SECONDS_PER_MINUTE) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  return `${minutes}m${seconds % SECONDS_PER_MINUTE}s ago`;
}

function formatSignals(signals) {
  const lines = [];
  lines.push(`- message tags Sissy: ${signals.tagged}`);
  lines.push(`- Sissy's name appears in text: ${signals.nameMentioned}${signals.nameAsAddress ? ' (used as a form of address)' : ''}`);
  lines.push(`- is a Discord reply to one of Sissy's messages: ${signals.replyToBot}`);
  lines.push(`- is a Discord reply to someone else: ${signals.replyToOther}`);
  lines.push(`- aimed at another person (reply/tag/opens with their name): ${signals.addressedToOther}`);
  lines.push(signals.msSinceBotLast === null
    ? '- Sissy has not spoken in the recent messages'
    : `- Sissy last spoke ${formatAge(signals.msSinceBotLast)}; sender is someone she was talking with: ${signals.partnerOfBot}; messages by other people since: ${signals.othersSinceBotLast}`);
  lines.push(`- follow-up window (sender continuing a conversation with Sissy): ${signals.followUp ?? 'none'}`);
  lines.push(`- other humans mid-conversation with each other: ${signals.humanExchange}`);
  lines.push(`- is a question: ${signals.isQuestion}${signals.groupQuestion ? ' (to the group: "anyone/someone")' : ''}`);
  lines.push(`- touches Sissy's expertise (crowdsourcing, HCI, annotation, LLMs, papers): ${signals.topicRelevant}`);
  lines.push(`- Sissy was recently chatty (rate limit reached): ${signals.rateLimited}`);
  return lines.join('\n');
}

function formatContext(snapshot) {
  const { bot, message, recent } = snapshot;
  const lines = recent.map(m => {
    const who = m.authorId === bot.id ? `${bot.name} (you)` : m.authorName;
    return `[${formatAge(message.createdAt - m.createdAt)}] ${who}: ${truncate(m.content)}`;
  });
  return lines.length > 0 ? lines.join('\n') : '(no earlier messages)';
}

export function buildJudgeMessages(snapshot, signals) {
  const { message } = snapshot;
  const replyLine = message.reference
    ? `\n(This message is a Discord reply to ${message.reference.authorName}: "${truncate(message.reference.content)}")`
    : '';
  const userContent = `Recent conversation (oldest first):\n${formatContext(snapshot)}\n\nSignals:\n${formatSignals(signals)}\n\nLatest message to judge, from ${message.authorName}:\n"${truncate(message.content)}"${replyLine}\n\nShould Sissy speak? JSON only.`;
  return [
    { role: 'system', content: JUDGE_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ];
}

// Models sometimes wrap JSON in prose or code fences: take the outermost {...}.
export function parseJudgement(rawContent) {
  const start = rawContent.indexOf('{');
  const end = rawContent.lastIndexOf('}');
  if (start === -1 || end <= start) throw new JudgeResponseError('no JSON object in judge reply', rawContent);

  let parsed;
  try {
    parsed = JSON.parse(rawContent.slice(start, end + 1));
  } catch (err) {
    throw new JudgeResponseError(`judge reply is not valid JSON: ${err.message}`, rawContent);
  }

  const decision = String(parsed.decision ?? '').toLowerCase();
  const addressee = String(parsed.addressee ?? '').toLowerCase();
  const confidence = Number(parsed.confidence);
  if (!DECISIONS.includes(decision)) throw new JudgeResponseError(`invalid decision "${parsed.decision}"`, rawContent);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new JudgeResponseError(`invalid confidence "${parsed.confidence}"`, rawContent);
  }
  return {
    decision,
    addressee: ADDRESSEES.includes(addressee) ? addressee : ADDRESSEE_UNCLEAR,
    confidence,
    reason: String(parsed.reason ?? '').trim(),
  };
}

export async function callJudge(snapshot, signals) {
  const res = await axios.post(
    OPENROUTER_CHAT_URL,
    {
      model: MODEL_FAST,
      messages: buildJudgeMessages(snapshot, signals),
      max_tokens: JUDGE_MAX_TOKENS,
      temperature: JUDGE_TEMPERATURE,
      response_format: { type: 'json_object' },
    },
    {
      headers: { Authorization: `Bearer ${process.env.OPENROUTER_APIKEY}`, 'Content-Type': 'application/json' },
      timeout: JUDGE_TIMEOUT_MS,
    }
  );
  const rawContent = res.data?.choices?.[0]?.message?.content;
  if (typeof rawContent !== 'string') throw new JudgeResponseError('judge reply has no content', JSON.stringify(res.data));
  return parseJudgement(rawContent);
}
