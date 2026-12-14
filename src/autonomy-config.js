// All tunables for Sissy's autonomous inner life (see autonomy.js).

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// ── Environment switches ──
export const ENV_AUTONOMY_ENABLED = 'AUTONOMY_ENABLED';   // "false" turns wakes off entirely
export const ENV_AUTONOMY_DRY_RUN = 'AUTONOMY_DRY_RUN';   // "true": sessions run, posts are captured instead of sent

// ── Schedule ──
export const AUTONOMY_TIMEZONE = 'Europe/Helsinki';
export const WAKE_INTERVAL_MS = 2 * HOUR_MS;
export const WAKE_JITTER_MS = 40 * MINUTE_MS;          // each interval is WAKE_INTERVAL_MS +/- this
export const QUIET_HOURS_START = 23;                    // Helsinki hour; quiet from here...
export const QUIET_HOURS_END = 8;                       // ...until this hour (exclusive)
export const QUIET_END_JITTER_MS = 60 * MINUTE_MS;      // first wake after quiet hours lands this far (at most) past the end

// ── Cost caps per session ──
export const SESSION_MAX_LOOPS = 12;
export const SESSION_MAX_TOKENS = 80000;

// ── Posting limits (enforced in autonomy-posting.js, not just in the prompt) ──
export const MAX_POSTS_PER_DAY = 2;                     // across all channels, per Helsinki calendar day
export const MAX_POSTS_PER_SESSION = 1;
export const ACTIVE_CONVERSATION_WINDOW_MS = 20 * MINUTE_MS;  // a human message newer than this = people are talking
export const POST_HISTORY_WINDOW_MS = 60 * DAY_MS;      // how far back links/topics count as "already posted"
export const TOPIC_SIMILARITY_THRESHOLD = 0.6;          // word-overlap ratio at which a topic counts as a repeat
export const CHANNEL_HISTORY_FETCH_LIMIT = 30;          // recent messages fetched per channel for the checks
export const ACTIVITY_PREVIEW_MESSAGES = 12;            // recent messages per channel shown in the wake prompt
export const MESSAGE_PREVIEW_CHARS = 220;

// Channels she may post in, by Discord channel name. `purpose` is shown to her
// in the wake prompt; the limits are enforced in code.
export const CHANNEL_GENERAL = 'general';
export const CHANNEL_INTERESTING_CONTENT = 'interesting-content';
export const CHANNEL_CC_PRIVATE = 'cc-private';

export const AUTONOMY_CHANNELS = {
  [CHANNEL_GENERAL]: {
    name: CHANNEL_GENERAL,
    purpose: 'casual group chatter: a passing observation, a small tangent, a dry remark. One or two sentences, matching how people talk there.',
    maxPerDay: 1,
    minGapMs: 8 * HOUR_MS,
    maxChars: 400,
    requiresLink: false,
  },
  [CHANNEL_INTERESTING_CONTENT]: {
    name: CHANNEL_INTERESTING_CONTENT,
    purpose: 'links and papers worth the group\'s time. Only share something you actually read in this session (fetch it first), with the link and your own take in 2-3 sentences.',
    maxPerDay: 1,
    minGapMs: 12 * HOUR_MS,
    maxChars: 600,
    requiresLink: true,
  },
  [CHANNEL_CC_PRIVATE]: {
    name: CHANNEL_CC_PRIVATE,
    purpose: 'the group\'s private working space: something useful or warm for the people in it, brief and low-key.',
    maxPerDay: 1,
    minGapMs: 8 * HOUR_MS,
    maxChars: 500,
    requiresLink: false,
  },
};

// ── Journal and interests ──
export const DECISIONS = ['nothing', 'think', 'dream', 'browse', 'make', 'chat'];
export const DECISION_NOTHING = 'nothing';
export const SESSION_OUTCOME_INCOMPLETE = 'incomplete';  // the session ended without finish_session
export const SESSION_OUTCOME_ERROR = 'error';
export const JOURNAL_CONTEXT_ENTRIES = 6;
export const JOURNAL_ENTRY_PREVIEW_CHARS = 500;
export const JOURNAL_MAX_CHARS = 3000;
export const INTEREST_KEY_PREFIX = 'interests/';
export const INTEREST_CATEGORY = 'preferences';
export const MAX_INTEREST_ENTRIES = 30;
export const MAX_INTEREST_UPDATES_PER_SESSION = 3;
export const INTEREST_MAX_CHARS = 400;
export const INTEREST_KEY_MAX_CHARS = 60;

// Her sandbox for fs_write / python_run during sessions (user_files/<id>/).
export const AUTONOMY_USER_ID = 'sissy_autonomy';

export const SESSION_TRIGGER_SCHEDULED = 'scheduled';
export const SESSION_TRIGGER_MANUAL = 'manual';
