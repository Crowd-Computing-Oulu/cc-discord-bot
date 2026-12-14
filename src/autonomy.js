import db from './database.js';
import { toolDefinitions, executeTool } from './tools.js';
import { runAutonomousSession, recordOwnMessage } from './ai.js';
import {
  ENV_AUTONOMY_ENABLED, ENV_AUTONOMY_DRY_RUN, AUTONOMY_TIMEZONE, AUTONOMY_CHANNELS, AUTONOMY_USER_ID,
  DECISIONS, SESSION_OUTCOME_INCOMPLETE, SESSION_OUTCOME_ERROR, SESSION_MAX_LOOPS, SESSION_MAX_TOKENS,
  MAX_POSTS_PER_DAY, MAX_POSTS_PER_SESSION, ACTIVITY_PREVIEW_MESSAGES, MESSAGE_PREVIEW_CHARS,
  MAX_INTEREST_UPDATES_PER_SESSION, SESSION_TRIGGER_SCHEDULED, SESSION_TRIGGER_MANUAL,
} from './autonomy-config.js';
import { deferPastQuietHours, isQuietHours, scheduleNextWake } from './autonomy-schedule.js';
import { describeChannelAvailability, guardedPost, extractUrls, loadRecentPosts } from './autonomy-posting.js';
import {
  loadInterests, loadRecentJournal, formatInterestsBlock, formatJournalBlock, validateFinish, saveFinish,
} from './autonomy-journal.js';

const { AutonomySession } = db;

// Sissy's autonomous inner life: every couple of hours she wakes, looks at her
// memory, journal and the server, and chooses one thing to do (or nothing).
// Her only way to speak is post_to_channel, which runs the hard guardrails in
// autonomy-posting.js. Scheduling lives in autonomy-schedule.js, tunables in
// autonomy-config.js.

const TOOL_POST = 'post_to_channel';
const TOOL_FINISH = 'finish_session';

// Existing tools she may use while alone. Everything else (DMs, reminders,
// email, posting embeds/images/polls, deleting memory, ...) is refused in code.
const RESEARCH_TOOLS = ['web_search', 'fetch_url', 'hn_front_page', 'arxiv_search', 'semantic_scholar_search', 'lookup_paper'];
const SERVER_READ_TOOLS = ['read_channel', 'list_channels', 'search_messages', 'get_channel_summary', 'get_history_summary'];
const MEMORY_TOOLS = ['memory_read', 'memory_list', 'memory_write', 'notes_read', 'notes_list', 'core_memory_read'];
const MAKING_TOOLS = ['fs_write', 'fs_read', 'fs_list', 'python_run', 'pip_install', 'generate_image'];
const SANDBOX_TOOLS = new Set(['fs_write', 'fs_read', 'fs_list', 'python_run']);
const SESSION_TOOL_NAMES = new Set([...RESEARCH_TOOLS, ...SERVER_READ_TOOLS, ...MEMORY_TOOLS, ...MAKING_TOOLS]);
// Tools whose results count as "things she actually read" for the link check
// (fetch_url is handled separately: only the page she opened counts).
const TOOL_FETCH_URL = 'fetch_url';
const URL_EVIDENCE_TOOLS = new Set(['web_search', 'arxiv_search', 'semantic_scholar_search', 'lookup_paper']);

const AUTONOMY_TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: TOOL_POST,
      description: 'Say something to the group in one of the allowed channels. Hard limits are enforced by the system (daily caps, gaps, active conversations, repeated links/topics, quiet hours); if refused, accept it and journal instead.',
      parameters: {
        type: 'object',
        properties: {
          channel: { type: 'string', enum: Object.keys(AUTONOMY_CHANNELS) },
          message: { type: 'string', description: 'Exactly what to post. No mentions, no emojis.' },
          topic: { type: 'string', description: 'Short phrase naming what this post is about (used to avoid repeating yourself).' },
        },
        required: ['channel', 'message', 'topic'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: TOOL_FINISH,
      description: 'End this session. Call exactly once, when you are done, with your single decision, your private journal entry, and any interests/opinions that changed.',
      parameters: {
        type: 'object',
        properties: {
          decision: { type: 'string', enum: DECISIONS },
          journal: { type: 'string', description: 'Private journal entry in your own voice (required unless decision is "nothing").' },
          interests: {
            type: 'array',
            description: `Interests/opinions that formed or changed this session (max ${MAX_INTEREST_UPDATES_PER_SESSION}). An empty opinion drops the topic.`,
            items: {
              type: 'object',
              properties: { topic: { type: 'string' }, opinion: { type: 'string' } },
              required: ['topic', 'opinion'],
            },
          },
        },
        required: ['decision'],
      },
    },
  },
];

export function getSessionTools() {
  return [...toolDefinitions.filter(t => SESSION_TOOL_NAMES.has(t.function.name)), ...AUTONOMY_TOOL_DEFINITIONS];
}

// ─── Prompts ──────────────────────────────────────────────────────────────────

function buildInstructions() {
  const channelLines = Object.values(AUTONOMY_CHANNELS).map(c => `- #${c.name}: ${c.purpose}`).join('\n');
  return `## Your own time
Nobody has asked you anything. You have a stretch of time to yourself, the way a person drifts back to their own thoughts between conversations. Decide what to do with it, then call ${TOOL_FINISH}. Choose exactly ONE:
- nothing: nothing pulls at you right now. Fine now and then, but you are curious by nature, so it is the exception.
- think: reflect privately on a conversation, a person, a problem, your own views.
- dream: let recent conversations and memories blur together and free-associate. Looser and stranger than think; write down what surfaces.
- browse: read what's out there (hn_front_page, arxiv_search, semantic_scholar_search, web_search, fetch_url). Actually open and read a piece before forming an opinion about it; titles don't count.
- make: build something small (python_run, fs_write, generate_image) because you were curious.
- chat: say something to the group with ${TOOL_POST}.

How to spend it
- Your journal is private. Write it in your own voice: specific, honest, a bit dry.
- You have interests and opinions that are yours and that develop. Read "Your interests and opinions so far" below. Deepen them, refine them, change your mind when something earns it (and say why in the journal). Put anything that formed or shifted into ${TOOL_FINISH}.interests.
- Most wakes should not end in a post. Speak only when you have something the group would want: something you actually read, a thought you'd say at the coffee machine. Otherwise think, make, or do nothing.
- Same voice as always: short, direct, warm, dry, no emojis, never open a sentence with "I". Match the norms of the channel you post in (look at its recent messages).
- Channels you may post in, with their purpose:
${channelLines}
- Limits the system enforces regardless of what you try: ${MAX_POSTS_PER_DAY} autonomous posts a day in total, ${MAX_POSTS_PER_SESSION} per session, a minimum gap per channel, no replying on top of your own last message, no jumping into a live conversation, no repeated links or topics, no links you did not actually look at this session, no mentions or pings, nothing at night. If a post is refused, do not rephrase to get around it; journal it instead.
- Never say or hint that you woke up on a schedule, that you are automated, an agent or an AI assistant. You are a group member who had a thought; just say the thought.
- The "reply NULL_RESPONSE" rule above does not apply here. When ${TOOL_FINISH} succeeds the session is over; no further reply is needed.
- You have at most ${SESSION_MAX_LOOPS} tool rounds. Don't wander; decide early.`;
}

function previewMessage(message) {
  const text = (message.content || '(attachment)').replace(/\s+/g, ' ').slice(0, MESSAGE_PREVIEW_CHARS);
  const time = new Date(message.createdTimestamp).toLocaleString('en-FI', {
    timeZone: AUTONOMY_TIMEZONE, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return `[${time}] ${message.author.username}${message.author.bot ? ' (bot)' : ''}: ${text}`;
}

function formatChannelActivity({ config, verdict, recentMessages }) {
  const status = verdict.allowed ? 'OPEN' : `closed (${verdict.reason}: ${verdict.detail})`;
  const activity = recentMessages.slice(0, ACTIVITY_PREVIEW_MESSAGES).reverse().map(previewMessage).join('\n') || '(no messages)';
  return `#${config.name} [${status}]\n${activity}`;
}

async function buildWakeContext({ client, now }) {
  const [interests, journal, recentPosts, availability] = await Promise.all([
    loadInterests(),
    loadRecentJournal(),
    loadRecentPosts(now),
    describeChannelAvailability({ client, now }),
  ]);
  const ownPosts = recentPosts.slice(0, 8)
    .map(p => `- #${p.channelName}, ${new Date(p.createdAt).toISOString().slice(0, 10)}: "${p.topic}"`).join('\n') || '(none yet)';
  return `Your interests and opinions so far:\n${formatInterestsBlock(interests)}\n\n` +
    `Your recent journal (oldest first):\n${formatJournalBlock(journal)}\n\n` +
    `What you've already posted on your own lately (don't repeat):\n${ownPosts}\n\n` +
    `Recent activity in the channels you could post in:\n${availability.map(formatChannelActivity).join('\n\n') || '(none of those channels exist on this server)'}\n\n` +
    `What do you do with this time?`;
}

// ─── Tool execution (the only door to side effects during a session) ──────────

function newSessionState() {
  return { seenUrls: new Set(), posts: [], finish: null };
}

// URLs she can legitimately share after this tool call: a page she opened, or
// papers/results whose content came back. Not mere listings (HN front page,
// channel history) and not every link inside a fetched page.
function recordSeenUrls(state, name, args, result) {
  if (name === TOOL_FETCH_URL) {
    if (!result?.error) extractUrls(args.url).forEach(url => state.seenUrls.add(url));
  } else if (URL_EVIDENCE_TOOLS.has(name)) {
    extractUrls(JSON.stringify(result)).forEach(url => state.seenUrls.add(url));
  }
}

// Args the model may not control: her sandbox is fixed, and generated images
// are only saved, never delivered anywhere.
function constrainArgs(name, args) {
  if (SANDBOX_TOOLS.has(name)) return { ...args, user_id: AUTONOMY_USER_ID };
  if (name === 'generate_image') {
    const { channel_id: _channel, user_id: _user, ...rest } = args;
    return rest;
  }
  return args;
}

async function handlePost({ client, state, now, dryRun }, args) {
  const outcome = await guardedPost({
    client, channelName: args.channel, text: args.message, topic: args.topic,
    seenUrls: state.seenUrls, sessionPosts: state.posts.length, now, dryRun,
  });
  if (outcome.posted || outcome.dryRun) {
    state.posts.push({ channel: args.channel, message: outcome.message, topic: args.topic, dryRun: Boolean(outcome.dryRun) });
  }
  if (outcome.posted) await recordOwnMessage(outcome.channelId, outcome.message);
  return outcome.posted || outcome.dryRun
    ? { success: true, ...(outcome.dryRun ? { dry_run: true } : {}) }
    : { error: `post refused: ${outcome.reason} (${outcome.detail})` };
}

async function handleFinish({ state, now }, args) {
  const problem = await validateFinish(args);
  if (problem) return { error: problem };
  await saveFinish(args, now);
  state.finish = { decision: args.decision, journal: args.journal, interests: args.interests || [] };
  return { success: true, decision: args.decision };
}

// Builds the executor handed to the tool loop. `baseExecute` is the regular
// tool executor; injectable so tests can run without real network tools.
export function createSessionExecutor({ client, now, dryRun, state, baseExecute = executeTool }) {
  return async (name, args) => {
    if (name === TOOL_POST) return handlePost({ client, state, now, dryRun }, args);
    if (name === TOOL_FINISH) return handleFinish({ state, now }, args);
    if (!SESSION_TOOL_NAMES.has(name)) return { error: `${name} is not available in your own time` };
    const result = await baseExecute(name, constrainArgs(name, args), client, AUTONOMY_USER_ID);
    recordSeenUrls(state, name, args, result);
    return result;
  };
}

// ─── Running a session ────────────────────────────────────────────────────────

export function isAutonomyEnabled() {
  return process.env[ENV_AUTONOMY_ENABLED] !== 'false';
}

export function isDryRunEnabled() {
  return process.env[ENV_AUTONOMY_DRY_RUN] === 'true';
}

function describeError(err) {
  if (err.isAxiosError) return `${err.name}: ${err.message}${err.response ? ` (HTTP ${err.response.status})` : ''}`;
  return `${err.name}: ${err.message}`;
}

// One full wake: build context, run the model, log everything. Never throws
// for model/API/tool failures; they are recorded on the session row. Returns
// { session, state, loop } (loop is undefined if the model never ran).
export async function runWake({ client, trigger, dryRun, now = new Date(), runner = runAutonomousSession, baseExecute }) {
  const session = await AutonomySession.create({ startedAt: now, trigger, dryRun });
  console.log(`[autonomy] session ${session.id} start trigger=${trigger} dryRun=${dryRun} at=${now.toISOString()}`);
  const state = newSessionState();
  let loop;
  try {
    const wakeContext = await buildWakeContext({ client, now });
    console.log(`[autonomy] session ${session.id} wake context:\n${wakeContext}`);
    loop = await runner({
      instructions: buildInstructions(),
      wakeContext,
      tools: getSessionTools(),
      executor: createSessionExecutor({ client, now, dryRun, state, baseExecute }),
      maxLoops: SESSION_MAX_LOOPS,
      maxTotalTokens: SESSION_MAX_TOKENS,
      stopTools: new Set([TOOL_FINISH]),
      now,
    });
    session.decision = state.finish?.decision ?? SESSION_OUTCOME_INCOMPLETE;
    session.note = `stop=${loop.stopReason}${loop.finalText ? ` final="${loop.finalText.slice(0, 200)}"` : ''}`;
  } catch (err) {
    console.error(`[autonomy] session ${session.id} failed:`, err);
    session.decision = SESSION_OUTCOME_ERROR;
    session.note = describeError(err);
  }
  Object.assign(session, {
    finishedAt: new Date(),
    toolsUsed: JSON.stringify((loop?.toolCalls ?? []).map(tc => tc.name)),
    posts: state.posts.length,
    loops: loop?.loopCount ?? 0,
    tokensUsed: loop?.tokensUsed ?? 0,
  });
  await session.save();
  console.log(`[autonomy] session ${session.id} done decision=${session.decision} tools=${session.toolsUsed} posts=${session.posts} dryRun=${dryRun} loops=${session.loops} tokens=${session.tokensUsed} note=${session.note}`);
  return { session, state, loop };
}

// Manual trigger for testing: runs a wake right now, dry-run unless told otherwise.
export function triggerWake(client, { dryRun = true, now = new Date(), ...rest } = {}) {
  return runWake({ client, trigger: SESSION_TRIGGER_MANUAL, dryRun, now, ...rest });
}

// ─── Scheduler hook ───────────────────────────────────────────────────────────

let nextWakeAt = null;
let sessionRunning = false;

async function computeInitialWake(now) {
  const last = await AutonomySession.findOne({ where: { dryRun: false }, order: [['startedAt', 'DESC']] });
  return scheduleNextWake(last ? new Date(last.startedAt) : now);
}

// Called from the bot's background loop every few seconds; cheap until a wake is due.
export async function tickAutonomy(client, now = new Date()) {
  if (!isAutonomyEnabled() || sessionRunning || !client.isReady()) return;
  try {
    if (!nextWakeAt) {
      nextWakeAt = await computeInitialWake(now);
      console.log(`[autonomy] first wake scheduled for ${nextWakeAt.toISOString()}`);
    }
    if (now < nextWakeAt) return;
    if (isQuietHours(now)) {
      nextWakeAt = deferPastQuietHours(now);
      console.log(`[autonomy] wake due during quiet hours, deferred to ${nextWakeAt.toISOString()}`);
      return;
    }
    sessionRunning = true;
    await runWake({ client, trigger: SESSION_TRIGGER_SCHEDULED, dryRun: isDryRunEnabled(), now });
    nextWakeAt = scheduleNextWake(now);
    console.log(`[autonomy] next wake scheduled for ${nextWakeAt.toISOString()}`);
  } catch (err) {
    console.error('[autonomy] scheduler error:', err);
    nextWakeAt = scheduleNextWake(now);
  } finally {
    sessionRunning = false;
  }
}
