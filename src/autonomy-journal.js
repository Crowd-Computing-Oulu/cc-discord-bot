import db from './database.js';
import {
  DECISIONS, DECISION_NOTHING, JOURNAL_CONTEXT_ENTRIES, JOURNAL_ENTRY_PREVIEW_CHARS, JOURNAL_MAX_CHARS,
  INTEREST_KEY_PREFIX, INTEREST_CATEGORY, MAX_INTEREST_ENTRIES, MAX_INTEREST_UPDATES_PER_SESSION,
  INTEREST_MAX_CHARS, INTEREST_KEY_MAX_CHARS, AUTONOMY_TIMEZONE,
} from './autonomy-config.js';

const { JournalEntry, BotMemory } = db;

// Sissy's private journal and her evolving "interests & opinions", stored as
// BotMemory entries under INTEREST_KEY_PREFIX so they are also visible to her
// in ordinary conversations (they are part of her persistent memory block).

export function interestKey(topic) {
  const slug = topic.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, INTEREST_KEY_MAX_CHARS);
  return `${INTEREST_KEY_PREFIX}${slug}`;
}

export async function loadInterests() {
  const rows = await BotMemory.findAll({ order: [['key', 'ASC']] });
  return rows.filter(r => r.key.startsWith(INTEREST_KEY_PREFIX));
}

export async function loadRecentJournal() {
  return JournalEntry.findAll({ order: [['createdAt', 'DESC']], limit: JOURNAL_CONTEXT_ENTRIES });
}

function formatJournalDate(date) {
  return new Date(date).toLocaleString('en-FI', {
    timeZone: AUTONOMY_TIMEZONE, weekday: 'short', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function formatInterestsBlock(interests) {
  if (interests.length === 0) return '(none yet: your tastes are still forming, so notice what actually pulls at you)';
  return interests
    .map(i => `- ${i.key.slice(INTEREST_KEY_PREFIX.length)}: ${i.value}`)
    .join('\n');
}

export function formatJournalBlock(entries) {
  if (entries.length === 0) return '(empty: this is one of your first quiet moments)';
  return [...entries].reverse()
    .map(e => `[${formatJournalDate(e.createdAt)}, ${e.kind}] ${e.content.slice(0, JOURNAL_ENTRY_PREVIEW_CHARS)}`)
    .join('\n');
}

// Validates a finish_session call. Returns an error string for the model, or
// null when it is fine. Nothing is written here.
export async function validateFinish({ decision, journal, interests = [] }) {
  if (!DECISIONS.includes(decision)) return `decision must be one of: ${DECISIONS.join(', ')}`;
  if (decision !== DECISION_NOTHING && !(journal || '').trim()) return 'write a journal entry for this session (a few honest sentences)';
  if ((journal || '').length > JOURNAL_MAX_CHARS) return `journal entry too long (${journal.length} chars, max ${JOURNAL_MAX_CHARS})`;
  if (!Array.isArray(interests)) return 'interests must be an array of { topic, opinion }';
  if (interests.length > MAX_INTEREST_UPDATES_PER_SESSION) return `at most ${MAX_INTEREST_UPDATES_PER_SESSION} interest updates per session`;
  for (const { topic, opinion = '' } of interests) {
    if (!topic || !topic.trim() || !interestKey(topic).slice(INTEREST_KEY_PREFIX.length)) return 'each interest needs a topic';
    if (opinion.length > INTEREST_MAX_CHARS) return `opinion on "${topic}" too long (max ${INTEREST_MAX_CHARS} chars)`;
  }
  const resultingKeys = new Set((await loadInterests()).map(i => i.key));
  const heldBefore = resultingKeys.size;
  for (const { topic, opinion = '' } of interests) {
    if (opinion.trim()) resultingKeys.add(interestKey(topic));
    else resultingKeys.delete(interestKey(topic));
  }
  if (resultingKeys.size > MAX_INTEREST_ENTRIES) {
    return `you already hold ${heldBefore} interests (max ${MAX_INTEREST_ENTRIES}); drop one by sending its topic with an empty opinion`;
  }
  return null;
}

// Persists a validated finish_session: the journal entry (unless she chose to
// do nothing) and interest updates (empty opinion drops the interest).
export async function saveFinish({ decision, journal, interests = [] }, now) {
  if (decision !== DECISION_NOTHING) {
    await JournalEntry.create({ kind: decision, content: journal.trim(), createdAt: now });
  }
  for (const { topic, opinion = '' } of interests) {
    const key = interestKey(topic);
    if (opinion.trim()) {
      await BotMemory.upsert({ key, value: opinion.trim(), category: INTEREST_CATEGORY, updatedAt: now });
    } else {
      await BotMemory.destroy({ where: { key } });
    }
  }
}
