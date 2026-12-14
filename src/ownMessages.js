// Tools that let Sissy clean up after herself: list, edit and delete her OWN past messages.
//
// Hard rule, enforced in code and not left to the model: every edit and delete
// goes through assertOwnMessage(), which refuses any message whose author is not
// the bot itself. There is no code path here that touches another user's
// message and no moderation action of any kind. Every successful edit/delete is
// audited (verbose server log + OwnMessageAudit row).

import { EmbedBuilder, DiscordAPIError, RESTJSONErrorCodes as DiscordCode } from 'discord.js';
import { BaseError as SequelizeError } from 'sequelize';
import db from './database.js';

export const LIST_DEFAULT_LIMIT = 10;
export const LIST_MAX_LIMIT = 25;
export const DELETE_MAX_COUNT = 10;
export const SCAN_WINDOW = 100; // Discord's per-request maximum for channel.messages.fetch
export const PREVIEW_LENGTH = 80;
export const AUDIT_PREVIEW_LENGTH = 200;
export const MAX_CONTENT_LENGTH = 2000;
export const MAX_EMBED_TITLE_LENGTH = 256;
export const MAX_EMBED_DESCRIPTION_LENGTH = 4096;
const MS_PER_MINUTE = 60 * 1000;
const SNOWFLAKE_RE = /^\d+$/;
const ELLIPSIS = '…';
const EMBED_WITHOUT_TEXT = '[embed without text]';

export const AUDIT_ACTION = { EDIT: 'edit', DELETE: 'delete' };

export const OWN_MESSAGE_ERROR = {
  NOT_TEXT_CHANNEL: 'not_text_channel',
  NOT_OWN_MESSAGE: 'not_own_message',
  NOTHING_TO_EDIT: 'nothing_to_edit',
  NO_EMBED: 'no_embed',
  INVALID_CONTENT: 'invalid_content',
  INVALID_COUNT: 'invalid_count',
  INVALID_FILTER: 'invalid_filter',
  UNKNOWN_CHANNEL: 'unknown_channel',
  UNKNOWN_MESSAGE: 'unknown_message',
  MISSING_ACCESS: 'missing_access',
  EDIT_LIMIT_REACHED: 'edit_limit_reached',
  UNEDITABLE_MESSAGE: 'uneditable_message',
  DISCORD_API_ERROR: 'discord_api_error',
};

export class OwnMessageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OwnMessageError';
    this.code = code;
  }
}

// Discord API error code -> specific reason the model (and the log) can act on.
const DISCORD_ERROR_REASONS = new Map([
  [DiscordCode.UnknownChannel, [OWN_MESSAGE_ERROR.UNKNOWN_CHANNEL, 'Unknown channel: it does not exist or I cannot see it.']],
  [DiscordCode.UnknownMessage, [OWN_MESSAGE_ERROR.UNKNOWN_MESSAGE, 'Unknown message: it does not exist in that channel (maybe already deleted).']],
  [DiscordCode.MissingAccess, [OWN_MESSAGE_ERROR.MISSING_ACCESS, 'Missing access to that channel.']],
  [DiscordCode.MissingPermissions, [OWN_MESSAGE_ERROR.MISSING_ACCESS, 'Missing permissions in that channel.']],
  [DiscordCode.CannotExecuteActionOnDMChannel, [OWN_MESSAGE_ERROR.MISSING_ACCESS, 'Discord does not allow this action in that DM channel.']],
  [DiscordCode.MaximumNumberOfEditsToMessagesOlderThanOneHourReached, [OWN_MESSAGE_ERROR.EDIT_LIMIT_REACHED, 'Discord limits how many edits are allowed on messages older than an hour; try again later.']],
  [DiscordCode.CannotEditMessageAuthoredByAnotherUser, [OWN_MESSAGE_ERROR.NOT_OWN_MESSAGE, 'Discord says that message is authored by someone else.']],
  [DiscordCode.CannotExecuteActionOnSystemMessage, [OWN_MESSAGE_ERROR.UNEDITABLE_MESSAGE, 'System messages cannot be edited or deleted.']],
  [DiscordCode.VoiceMessagesCannotBeEdited, [OWN_MESSAGE_ERROR.UNEDITABLE_MESSAGE, 'Voice messages cannot be edited.']],
  [DiscordCode.InvalidActionOnArchivedThread, [OWN_MESSAGE_ERROR.UNEDITABLE_MESSAGE, 'That thread is archived, so its messages cannot be changed.']],
  [DiscordCode.CannotSendAnEmptyMessage, [OWN_MESSAGE_ERROR.INVALID_CONTENT, 'Discord rejects an empty message; delete it instead.']],
  [DiscordCode.InvalidFormBodyOrContentType, [OWN_MESSAGE_ERROR.INVALID_CONTENT, 'Discord rejected the request as malformed (check the ids and content).']],
]);

// ─── Pure helpers ─────────────────────────────────────────────────────────────

function truncate(text, length) {
  return text.length > length ? `${text.slice(0, length - 1)}${ELLIPSIS}` : text;
}

// Short single-line preview of what a message says: its text, else its embed, else its attachments.
export function previewMessage(message, length = PREVIEW_LENGTH) {
  const embedText = message.embeds.map(e => [e.title, e.description, e.footer?.text].filter(Boolean).join(' - ')).filter(Boolean).join(' | ');
  const attachmentText = [...message.attachments.values()].map(a => a.name).join(', ');
  const text = message.content || embedText || attachmentText || (message.embeds.length > 0 ? EMBED_WITHOUT_TEXT : '');
  return truncate(text.replace(/\s+/g, ' ').trim(), length);
}

export function summariseMessage(message) {
  return {
    id: message.id,
    timestamp: new Date(message.createdTimestamp).toISOString(),
    preview: previewMessage(message),
    has_embeds: message.embeds.length > 0,
    has_attachments: message.attachments.size > 0,
    reply_to_message_id: message.reference?.messageId ?? null,
  };
}

export function clampListLimit(limit) {
  return Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), LIST_MAX_LIMIT) : LIST_DEFAULT_LIMIT;
}

// The one place that decides whether a message may be touched.
export function assertOwnMessage(message, botUserId) {
  if (message.author.id !== botUserId) {
    throw new OwnMessageError(
      OWN_MESSAGE_ERROR.NOT_OWN_MESSAGE,
      `Message ${message.id} was written by ${message.author.username ?? message.author.id}, not by me. I only edit or delete my own messages.`,
    );
  }
}

// Snowflakes are time-ordered, so a numeric compare says which message is newer.
export function isAfterMessage(messageId, afterMessageId) {
  return BigInt(messageId) > BigInt(afterMessageId);
}

export function validateCount(count) {
  if (!Number.isInteger(count) || count < 1 || count > DELETE_MAX_COUNT) {
    throw new OwnMessageError(OWN_MESSAGE_ERROR.INVALID_COUNT, `count must be a whole number from 1 to ${DELETE_MAX_COUNT}, got ${JSON.stringify(count)}.`);
  }
}

export function validateRecentFilters({ afterMessageId, withinMinutes }) {
  if (afterMessageId !== undefined && !SNOWFLAKE_RE.test(String(afterMessageId))) {
    throw new OwnMessageError(OWN_MESSAGE_ERROR.INVALID_FILTER, `after_message_id must be a Discord message id (digits only), got ${JSON.stringify(afterMessageId)}.`);
  }
  if (withinMinutes !== undefined && !(Number.isFinite(withinMinutes) && withinMinutes > 0)) {
    throw new OwnMessageError(OWN_MESSAGE_ERROR.INVALID_FILTER, `within_minutes must be a positive number, got ${JSON.stringify(withinMinutes)}.`);
  }
}

// ownMessages must be newest-first (as Discord returns them).
export function selectRecentToDelete(ownMessages, { count, afterMessageId, withinMinutes, now = Date.now() }) {
  const cutoff = withinMinutes === undefined ? null : now - withinMinutes * MS_PER_MINUTE;
  return ownMessages
    .filter(m => afterMessageId === undefined || isAfterMessage(m.id, afterMessageId))
    .filter(m => cutoff === null || m.createdTimestamp >= cutoff)
    .slice(0, count);
}

// Builds the Discord edit payload, validating lengths and what the message can take.
export function buildEditPayload(message, { content, embedTitle, embedDescription }) {
  const payload = {};
  if (content !== undefined) {
    if (content.length > MAX_CONTENT_LENGTH) {
      throw new OwnMessageError(OWN_MESSAGE_ERROR.INVALID_CONTENT, `content is ${content.length} characters, Discord allows ${MAX_CONTENT_LENGTH}.`);
    }
    payload.content = content;
  }
  if (embedTitle !== undefined || embedDescription !== undefined) {
    if (message.embeds.length === 0) {
      throw new OwnMessageError(OWN_MESSAGE_ERROR.NO_EMBED, `Message ${message.id} has no embed, so there is no embed title/description to edit. Use content instead.`);
    }
    if (embedTitle !== undefined && embedTitle.length > MAX_EMBED_TITLE_LENGTH) {
      throw new OwnMessageError(OWN_MESSAGE_ERROR.INVALID_CONTENT, `embed_title is ${embedTitle.length} characters, Discord allows ${MAX_EMBED_TITLE_LENGTH}.`);
    }
    if (embedDescription !== undefined && embedDescription.length > MAX_EMBED_DESCRIPTION_LENGTH) {
      throw new OwnMessageError(OWN_MESSAGE_ERROR.INVALID_CONTENT, `embed_description is ${embedDescription.length} characters, Discord allows ${MAX_EMBED_DESCRIPTION_LENGTH}.`);
    }
    const [first, ...rest] = message.embeds;
    const edited = EmbedBuilder.from(first);
    if (embedTitle !== undefined) edited.setTitle(embedTitle);
    if (embedDescription !== undefined) edited.setDescription(embedDescription);
    payload.embeds = [edited, ...rest];
  }
  if (Object.keys(payload).length === 0) {
    throw new OwnMessageError(OWN_MESSAGE_ERROR.NOTHING_TO_EDIT, 'Provide content, embed_title or embed_description to change.');
  }
  const remainingContent = payload.content ?? message.content;
  const remainingEmbeds = payload.embeds ?? message.embeds;
  if (!remainingContent && remainingEmbeds.length === 0 && message.attachments.size === 0) {
    throw new OwnMessageError(OWN_MESSAGE_ERROR.INVALID_CONTENT, 'That edit would leave an empty message. Use delete_my_message to remove it instead.');
  }
  return payload;
}

// ─── Discord access ───────────────────────────────────────────────────────────

async function fetchTextChannel(client, channelId) {
  const channel = await client.channels.fetch(channelId); // also resolves DM channels
  if (!channel?.isTextBased()) {
    throw new OwnMessageError(OWN_MESSAGE_ERROR.NOT_TEXT_CHANNEL, `Channel ${channelId} is not a text channel.`);
  }
  return channel;
}

// Fetches any message; authorship is checked by editOwnMessage / deleteOwnMessage right before they mutate it.
async function fetchMessage(client, channelId, messageId) {
  const channel = await fetchTextChannel(client, channelId);
  return channel.messages.fetch(messageId);
}

// The bot's own messages among the latest SCAN_WINDOW in the channel, newest first.
async function fetchRecentOwnMessages(client, channelId) {
  const channel = await fetchTextChannel(client, channelId);
  const recent = await channel.messages.fetch({ limit: SCAN_WINDOW });
  return {
    scanned: recent.size,
    own: [...recent.values()]
      .filter(m => m.author.id === client.user.id)
      .sort((a, b) => b.createdTimestamp - a.createdTimestamp),
  };
}

// ─── Audit ────────────────────────────────────────────────────────────────────

// Logs verbosely, then persists. A failed audit write is reported but never
// undoes (or hides) the edit/delete that already happened.
async function recordAudit({ action, channelId, messageId, requestedBy, oldPreview, newPreview = null }) {
  const entry = { action, channelId, messageId, requestedBy: requestedBy ?? null, oldPreview, newPreview };
  console.log(`[own-messages] ${action} channel=${channelId} message=${messageId} requestedBy=${entry.requestedBy ?? 'unknown'} old="${oldPreview}"${newPreview === null ? '' : ` new="${newPreview}"`}`);
  try {
    await db.OwnMessageAudit.create({ ...entry, createdAt: new Date() });
  } catch (err) {
    if (!(err instanceof SequelizeError)) throw err;
    console.error(`[own-messages] audit row not saved for ${action} ${messageId}: ${err.message}`);
  }
}

// ─── Tools ────────────────────────────────────────────────────────────────────

// Turns the specific failures into { error, reason } results; anything unexpected still throws.
export async function runOwnMessageTool(toolName, operation) {
  try {
    return await operation();
  } catch (err) {
    if (err instanceof OwnMessageError) {
      console.error(`[${toolName}] ${err.code}: ${err.message}`);
      return { error: err.message, reason: err.code };
    }
    if (err instanceof DiscordAPIError) {
      const [reason, message] = DISCORD_ERROR_REASONS.get(err.code) ?? [OWN_MESSAGE_ERROR.DISCORD_API_ERROR, `Discord API error: ${err.message}`];
      console.error(`[${toolName}] discord ${err.code} (${reason}): ${err.message}`);
      return { error: message, reason, discord_code: err.code };
    }
    throw err;
  }
}

export function toolListMyRecentMessages({ channel_id, limit = LIST_DEFAULT_LIMIT }, client) {
  return runOwnMessageTool('list_my_recent_messages', async () => {
    const { scanned, own } = await fetchRecentOwnMessages(client, channel_id);
    return { channel_id, scanned_messages: scanned, messages: own.slice(0, clampListLimit(limit)).map(summariseMessage) };
  });
}

// The only code that edits a message. Refuses anything the bot did not write.
// Returns the previews from before and after: discord.js updates the cached
// message object in place on edit, so the old text must be captured first.
export async function editOwnMessage(message, edits, { botUserId, channelId, requestedBy }) {
  assertOwnMessage(message, botUserId);
  const payload = buildEditPayload(message, edits);
  const oldPreview = previewMessage(message, AUDIT_PREVIEW_LENGTH);
  const edited = await message.edit(payload);
  const newPreview = previewMessage(edited, AUDIT_PREVIEW_LENGTH);
  await recordAudit({ action: AUDIT_ACTION.EDIT, channelId, messageId: message.id, requestedBy, oldPreview, newPreview });
  return { oldPreview, newPreview };
}

// The only code that deletes a message. Refuses anything the bot did not write.
export async function deleteOwnMessage(message, { botUserId, channelId, requestedBy }) {
  assertOwnMessage(message, botUserId);
  const oldPreview = previewMessage(message, AUDIT_PREVIEW_LENGTH);
  await message.delete();
  await recordAudit({ action: AUDIT_ACTION.DELETE, channelId, messageId: message.id, requestedBy, oldPreview });
}

export function toolEditMyMessage({ channel_id, message_id, content, embed_title, embed_description }, client, requestedBy) {
  return runOwnMessageTool('edit_my_message', async () => {
    const message = await fetchMessage(client, channel_id, message_id);
    const { oldPreview, newPreview } = await editOwnMessage(
      message,
      { content, embedTitle: embed_title, embedDescription: embed_description },
      { botUserId: client.user.id, channelId: channel_id, requestedBy },
    );
    return { success: true, message_id, previous_preview: oldPreview, new_preview: newPreview };
  });
}

export function toolDeleteMyMessage({ channel_id, message_id }, client, requestedBy) {
  return runOwnMessageTool('delete_my_message', async () => {
    const message = await fetchMessage(client, channel_id, message_id);
    await deleteOwnMessage(message, { botUserId: client.user.id, channelId: channel_id, requestedBy });
    return { success: true, deleted_message_id: message_id, preview: previewMessage(message) };
  });
}

export function toolDeleteMyRecentMessages({ channel_id, count, after_message_id, within_minutes }, client, requestedBy) {
  return runOwnMessageTool('delete_my_recent_messages', async () => {
    validateCount(count);
    validateRecentFilters({ afterMessageId: after_message_id, withinMinutes: within_minutes });
    const { own } = await fetchRecentOwnMessages(client, channel_id);
    const targets = selectRecentToDelete(own, { count, afterMessageId: after_message_id, withinMinutes: within_minutes });

    const deleted = [];
    const failed = [];
    for (const message of targets) {
      try {
        await deleteOwnMessage(message, { botUserId: client.user.id, channelId: channel_id, requestedBy });
        deleted.push({ id: message.id, preview: previewMessage(message) });
      } catch (err) {
        if (!(err instanceof DiscordAPIError)) throw err;
        const [reason] = DISCORD_ERROR_REASONS.get(err.code) ?? [OWN_MESSAGE_ERROR.DISCORD_API_ERROR];
        console.error(`[delete_my_recent_messages] could not delete ${message.id}: discord ${err.code} (${reason}): ${err.message}`);
        failed.push({ id: message.id, reason, discord_code: err.code, error: err.message });
      }
    }
    return { success: failed.length === 0, matched: targets.length, deleted, failed };
  });
}

// ─── Context for the model ────────────────────────────────────────────────────

// When a user's message is a Discord reply to one of her own messages, the model
// is told that message's id so "delete that" / "too long" resolves to the right
// one. Returns '' for anything else. A deleted referenced message is not an error.
export async function describeReplyToOwnMessage(discordMessage, botUserId) {
  if (!discordMessage.reference?.messageId) return '';
  let referenced;
  try {
    referenced = await discordMessage.fetchReference();
  } catch (err) {
    if (err instanceof DiscordAPIError && err.code === DiscordCode.UnknownMessage) return '';
    throw err;
  }
  if (referenced.author.id !== botUserId) return '';
  return `\n\n[This message is a Discord reply to YOUR message msg:${referenced.id} in channel ${referenced.channelId}: "${previewMessage(referenced)}". If they want it gone or changed, use delete_my_message / edit_my_message with that message_id.]`;
}

// ─── Tool definitions (spread into tools.js toolDefinitions) ─────────────────

export const ownMessageToolDefinitions = [
  {
    type: 'function',
    function: {
      name: 'list_my_recent_messages',
      description: 'List YOUR OWN most recent messages in a channel or DM (newest first) with their ids, so you can edit or delete one. Only your own messages are returned.',
      parameters: {
        type: 'object',
        properties: {
          channel_id: { type: 'string', description: 'Channel or DM channel id' },
          limit: { type: 'integer', description: `How many of your messages to return (default ${LIST_DEFAULT_LIMIT}, max ${LIST_MAX_LIMIT})` },
        },
        required: ['channel_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_my_message',
      description: 'Edit one of YOUR OWN messages (e.g. shorten it, fix a mistake). Works in channels and DMs. For embed messages you can change the embed title/description. Refuses messages written by anyone else.',
      parameters: {
        type: 'object',
        properties: {
          channel_id: { type: 'string' },
          message_id: { type: 'string', description: 'Id of your message (from a [msg:...] note, a reply reference or list_my_recent_messages)' },
          content: { type: 'string', description: 'New message text (replaces the old text)' },
          embed_title: { type: 'string', description: 'New title of the first embed (embed messages only)' },
          embed_description: { type: 'string', description: 'New description of the first embed (embed messages only)' },
        },
        required: ['channel_id', 'message_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_my_message',
      description: 'Delete one of YOUR OWN messages. Works in channels and DMs. Refuses messages written by anyone else. Deletions are logged.',
      parameters: {
        type: 'object',
        properties: {
          channel_id: { type: 'string' },
          message_id: { type: 'string', description: 'Id of your message' },
        },
        required: ['channel_id', 'message_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_my_recent_messages',
      description: `Delete several of YOUR OWN latest messages in a channel or DM at once, for when you sent too much. Optionally only those newer than a message id or sent within the last N minutes. Max ${DELETE_MAX_COUNT} per call. Never touches other people's messages. Deletions are logged.`,
      parameters: {
        type: 'object',
        properties: {
          channel_id: { type: 'string' },
          count: { type: 'integer', description: `How many of your latest messages to delete (1-${DELETE_MAX_COUNT})` },
          after_message_id: { type: 'string', description: 'Only delete your messages sent after this message id (optional)' },
          within_minutes: { type: 'number', description: 'Only delete your messages sent in the last N minutes (optional)' },
        },
        required: ['channel_id', 'count'],
      },
    },
  },
];
