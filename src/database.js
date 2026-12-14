import { Sequelize, DataTypes, Op } from 'sequelize';

const sequelize = new Sequelize({
  dialect: 'sqlite',
  storage: process.env.DB_PATH || '/app/data/database.sqlite',
  logging: false
});

const User = sequelize.define('User', {
  userId: {
    type: DataTypes.STRING,
    primaryKey: true,
    allowNull: false,
  }
});

const Reminder = sequelize.define('Reminder', {
  userId: { type: DataTypes.STRING, allowNull: false },
  title: { type: DataTypes.STRING, allowNull: false },
  remindAt: { type: DataTypes.DATE, allowNull: false },
  channelId: { type: DataTypes.STRING, allowNull: true },
  pingUserId: { type: DataTypes.STRING, allowNull: true },
});

const RepeatReminder = sequelize.define('RepeatReminder', {
  userId: { type: DataTypes.STRING, allowNull: false },
  title: { type: DataTypes.STRING, allowNull: false },
  cronExpr: { type: DataTypes.STRING, allowNull: false },
  channelId: { type: DataTypes.STRING, allowNull: true },
  pingUserId: { type: DataTypes.STRING, allowNull: true },
  lastSentAt: { type: DataTypes.DATE, allowNull: true },
  nextRunAt: { type: DataTypes.DATE, allowNull: false },
});

const ScheduledTask = sequelize.define('ScheduledTask', {
  prompt: { type: DataTypes.TEXT, allowNull: false },
  channelId: { type: DataTypes.STRING, allowNull: false },
  userId: { type: DataTypes.STRING, allowNull: false },
  runAt: { type: DataTypes.DATE, allowNull: false },
});

const ChannelSummary = sequelize.define('ChannelSummary', {
  channelId: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
  summary: { type: DataTypes.TEXT, allowNull: false },
  messageCount: { type: DataTypes.INTEGER, defaultValue: 0 },
  updatedAt: { type: DataTypes.DATE, allowNull: false },
});

// Append-only archive of per-period channel summaries — never overwritten or
// truncated, so history from any point in the past stays queryable even after
// ChannelSummary's rolling "latest snapshot" blob has moved on.
const ChannelSummaryPeriod = sequelize.define('ChannelSummaryPeriod', {
  channelId: { type: DataTypes.STRING, allowNull: false },
  periodStart: { type: DataTypes.DATE, allowNull: false },
  periodEnd: { type: DataTypes.DATE, allowNull: false },
  summary: { type: DataTypes.TEXT, allowNull: false },
  messageCount: { type: DataTypes.INTEGER, defaultValue: 0 },
  createdAt: { type: DataTypes.DATE, allowNull: false },
}, {
  indexes: [{ fields: ['channelId', 'periodStart'] }],
});

// Persistent key-value memory the bot can read and write autonomously (global)
const BotMemory = sequelize.define('BotMemory', {
  key: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
  value: { type: DataTypes.TEXT, allowNull: false },
  category: { type: DataTypes.STRING, allowNull: true },  // e.g. "people", "projects", "facts", "preferences"
  updatedAt: { type: DataTypes.DATE, allowNull: false },
});

// Per-user memory facts extracted during daily compaction from that user's conversations
// Injected into any conversation involving that user (DMs or channels)
const UserMemory = sequelize.define('UserMemory', {
  userId: { type: DataTypes.STRING, allowNull: false },
  key: { type: DataTypes.STRING, allowNull: false },  // hierarchical: "projects/X", "preferences/coffee", etc.
  value: { type: DataTypes.TEXT, allowNull: false },
  category: { type: DataTypes.STRING, allowNull: true },
  updatedAt: { type: DataTypes.DATE, allowNull: false },
}, {
  indexes: [{ fields: ['userId'], unique: false }, { fields: ['userId', 'category'] }],
  primaryKey: false,
  uniqueKeys: { composite_key: { fields: ['userId', 'key'] } },
});

const GeneratedImage = sequelize.define('GeneratedImage', {
  filePath: { type: DataTypes.STRING, allowNull: false },
  prompt: { type: DataTypes.TEXT, allowNull: false },
  mimeType: { type: DataTypes.STRING, allowNull: false, defaultValue: 'image/png' },
  createdAt: { type: DataTypes.DATE, allowNull: false },
});

const InboundEmail = sequelize.define('InboundEmail', {
  fromAddress: { type: DataTypes.STRING, allowNull: false },
  fromName: { type: DataTypes.STRING, allowNull: true },
  subject: { type: DataTypes.STRING, allowNull: false },
  body: { type: DataTypes.TEXT, allowNull: false },
  receivedAt: { type: DataTypes.DATE, allowNull: false },
  read: { type: DataTypes.BOOLEAN, defaultValue: false },
  processed: { type: DataTypes.BOOLEAN, defaultValue: false },  // whether this email's facts were extracted to BotMemory
  messageId: { type: DataTypes.STRING, allowNull: true },  // RFC 5322 Message-ID, the dedupe key (null for webhook mail that has none); unique via index below since SQLite cannot ADD a UNIQUE column
  inReplyTo: { type: DataTypes.STRING, allowNull: true },
  outboundEmailId: { type: DataTypes.INTEGER, allowNull: true },  // OutboundEmail this is a reply to, when threading matched
  deliveredAt: { type: DataTypes.DATE, allowNull: true },  // when it was relayed to Discord (null = not yet / nobody to deliver to)
}, {
  indexes: [{ fields: ['receivedAt', 'processed'] }, { fields: ['messageId'], unique: true }],
});

// Every email Sissy sends, with the Discord user/channel that asked for it, so
// replies threaded via In-Reply-To/References can be routed back to them.
const OutboundEmail = sequelize.define('OutboundEmail', {
  messageId: { type: DataTypes.STRING, allowNull: false, unique: true },
  toAddress: { type: DataTypes.STRING, allowNull: false },
  subject: { type: DataTypes.STRING, allowNull: false },
  userId: { type: DataTypes.STRING, allowNull: true },
  channelId: { type: DataTypes.STRING, allowNull: true },
  sentAt: { type: DataTypes.DATE, allowNull: false },
}, {
  indexes: [{ fields: ['toAddress', 'sentAt'] }],
});

// IMAP poll cursor per mailbox so restarts resume instead of re-reading the inbox.
const EmailPollState = sequelize.define('EmailPollState', {
  mailbox: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
  uidValidity: { type: DataTypes.BIGINT, allowNull: false },
  lastUid: { type: DataTypes.BIGINT, allowNull: false },
});

// Persisted conversation turns — used to survive restarts and feed daily compaction
const ConversationLog = sequelize.define('ConversationLog', {
  channelId: { type: DataTypes.STRING, allowNull: false },
  userId: { type: DataTypes.STRING, allowNull: true },  // who said this (null for Sissy's responses)
  role: { type: DataTypes.STRING, allowNull: false },       // 'user' | 'assistant'
  content: { type: DataTypes.TEXT, allowNull: false },
  createdAt: { type: DataTypes.DATE, allowNull: false },
}, {
  indexes: [{ fields: ['channelId', 'createdAt'] }, { fields: ['userId', 'createdAt'] }],
});

// ── Autonomy (see autonomy.js) ──

// Sissy's private journal: one entry per autonomous session that produced a thought.
const JournalEntry = sequelize.define('JournalEntry', {
  kind: { type: DataTypes.STRING, allowNull: false },  // think | dream | browse | make | chat
  content: { type: DataTypes.TEXT, allowNull: false },
  createdAt: { type: DataTypes.DATE, allowNull: false },
}, {
  indexes: [{ fields: ['createdAt'] }],
});

// Every message Sissy posted on her own initiative. Drives the daily/per-channel
// caps and the "don't repeat a link or topic" check.
const AutonomousPost = sequelize.define('AutonomousPost', {
  channelId: { type: DataTypes.STRING, allowNull: false },
  channelName: { type: DataTypes.STRING, allowNull: false },
  content: { type: DataTypes.TEXT, allowNull: false },
  urls: { type: DataTypes.TEXT, allowNull: false },  // JSON array of normalised URLs in the post
  topic: { type: DataTypes.STRING, allowNull: false },
  createdAt: { type: DataTypes.DATE, allowNull: false },
}, {
  indexes: [{ fields: ['channelId', 'createdAt'] }, { fields: ['createdAt'] }],
});

// Audit log of every autonomous session (wake): what she decided, which tools
// she used, whether she posted, what it cost. Dry runs are logged too but
// flagged, so they never count toward the wake schedule.
const AutonomySession = sequelize.define('AutonomySession', {
  startedAt: { type: DataTypes.DATE, allowNull: false },
  finishedAt: { type: DataTypes.DATE, allowNull: true },
  trigger: { type: DataTypes.STRING, allowNull: false },  // scheduled | manual
  dryRun: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  decision: { type: DataTypes.STRING, allowNull: true },  // nothing | think | dream | browse | make | chat | incomplete | error
  toolsUsed: { type: DataTypes.TEXT, allowNull: false, defaultValue: '[]' },  // JSON array of tool names in call order
  posts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  loops: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  tokensUsed: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  note: { type: DataTypes.TEXT, allowNull: true },  // error message or stop reason
}, {
  indexes: [{ fields: ['dryRun', 'startedAt'] }],
});

// A Discord user's consent grant from TeXposit (see app/integrations/ there).
// One row per Discord user; the token is the bearer credential TeXposit
// issued at consent time and can be revoked from TeXposit's Connected Apps
// page at any time, so every call to texposit.js re-checks it live rather
// than trusting this row to still be valid.
const TexpositLink = sequelize.define('TexpositLink', {
  userId: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
  token: { type: DataTypes.STRING, allowNull: false },
  scope: { type: DataTypes.STRING, allowNull: false }, // 'read' | 'read_write'
  connectedAt: { type: DataTypes.DATE, allowNull: false },
});

// A published web app (files live on disk under artefacts/apps/<slug>/, see
// artefacts.js). Soft-deleted rows keep their slug (deletedAt set, files moved
// to artefacts/trash/) so a slug is never reused.
const Artefact = sequelize.define('Artefact', {
  slug: { type: DataTypes.STRING, primaryKey: true, allowNull: false },
  title: { type: DataTypes.STRING, allowNull: false },
  description: { type: DataTypes.TEXT, allowNull: true },
  creatorId: { type: DataTypes.STRING, allowNull: false },
  channelId: { type: DataTypes.STRING, allowNull: true },
  deletedAt: { type: DataTypes.DATE, allowNull: true },
}, {
  indexes: [{ fields: ['creatorId', 'deletedAt'] }],
});

// Audit trail of every time Sissy edited or deleted one of her own Discord
// messages (see ownMessages.js). Previews are truncated copies of the old/new text.
const OwnMessageAudit = sequelize.define('OwnMessageAudit', {
  action: { type: DataTypes.STRING, allowNull: false },  // edit | delete
  channelId: { type: DataTypes.STRING, allowNull: false },
  messageId: { type: DataTypes.STRING, allowNull: false },
  requestedBy: { type: DataTypes.STRING, allowNull: true },  // Discord user id that triggered the turn, if known
  oldPreview: { type: DataTypes.TEXT, allowNull: false },
  newPreview: { type: DataTypes.TEXT, allowNull: true },  // edits only
  createdAt: { type: DataTypes.DATE, allowNull: false },
}, {
  indexes: [{ fields: ['channelId', 'createdAt'] }],
});

const initialize = async () => {
  await sequelize.sync({ alter: true });
};

export default {
  User,
  Reminder,
  RepeatReminder,
  ScheduledTask,
  ChannelSummary,
  ChannelSummaryPeriod,
  BotMemory,
  UserMemory,
  ConversationLog,
  JournalEntry,
  AutonomousPost,
  AutonomySession,
  GeneratedImage,
  InboundEmail,
  OutboundEmail,
  EmailPollState,
  TexpositLink,
  Artefact,
  OwnMessageAudit,
  initialize,
  Op,
};
