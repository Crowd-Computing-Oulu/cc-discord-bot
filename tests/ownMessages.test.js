import { test, describe, beforeEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, DiscordAPIError, EmbedBuilder, RESTJSONErrorCodes as DiscordCode } from 'discord.js';
import { BaseError as SequelizeError } from 'sequelize';

process.env.DB_PATH = ':memory:';
const { default: db } = await import('../src/database.js');
const own = await import('../src/ownMessages.js');
const { toolDefinitions, executeTool } = await import('../src/tools.js');
const { extractSignals } = await import('../src/turnSignals.js');
const { hardRuleDecision } = await import('../src/turnTaking.js');
const { buildSnapshot } = await import('./turnFixtures.js');

const {
  OWN_MESSAGE_ERROR: ERR, AUDIT_ACTION, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT, DELETE_MAX_COUNT, SCAN_WINDOW, PREVIEW_LENGTH,
  MAX_CONTENT_LENGTH, MAX_EMBED_TITLE_LENGTH, MAX_EMBED_DESCRIPTION_LENGTH, OwnMessageError,
} = own;

const BOT = { id: '900000000000000001', username: 'Sissy' };
const ALICE = { id: '900000000000000002', username: 'alice' };
const DM_CHANNEL_ID = '800000000000000001';
const SERVER_CHANNEL_ID = '800000000000000002';
const MINUTE_MS = 60 * 1000;
const NOW = Date.now(); // the tools compare against the real clock, so message ages are relative to it

const discordError = (code, status = 400) => new DiscordAPIError({ code, message: `discord ${code}` }, code, status, 'PATCH', '/x', {});

let nextId = 700000000000000000n;
// A fake Discord message that records edit()/delete() calls. `ageMinutes` = how old it is.
function fakeMessage({ author = BOT, content = '', embeds = [], attachments = [], ageMinutes = 0, replyTo = null, id, editError, deleteError } = {}) {
  nextId += 1n;
  const message = {
    id: id ?? String(nextId),
    author,
    content,
    embeds,
    attachments: new Collection(attachments.map(a => [a.name, a])),
    createdTimestamp: NOW - ageMinutes * MINUTE_MS,
    reference: replyTo ? { messageId: replyTo } : null,
    channelId: SERVER_CHANNEL_ID,
    edits: [],
    deleted: false,
  };
  // Like discord.js: edit() updates this very object in place and returns it (a live run caught the old text being lost).
  message.edit = async (payload) => {
    if (editError) throw editError;
    message.edits.push(payload);
    message.content = payload.content ?? message.content;
    message.embeds = payload.embeds?.map(e => e.toJSON()) ?? message.embeds;
    return message;
  };
  message.delete = async () => {
    if (deleteError) throw deleteError;
    message.deleted = true;
  };
  return message;
}

const embedOf = (title, description) => new EmbedBuilder().setTitle(title).setDescription(description).setColor(0x5865F2).addFields({ name: 'f', value: 'v' }).toJSON();

// channels: id -> messages. A channel id in `missing` throws UnknownChannel; in `voice` is not text-based.
function fakeClient(channels, { missing = [], voice = [], fetchError } = {}) {
  const fetched = [];
  const client = {
    user: BOT,
    channels: {
      fetch: async (id) => {
        if (missing.includes(id)) throw discordError(DiscordCode.UnknownChannel, 404);
        const messages = channels[id] ?? [];
        return {
          id,
          isTextBased: () => !voice.includes(id),
          messages: {
            fetch: async (arg) => {
              fetched.push(arg);
              if (fetchError) throw fetchError;
              if (typeof arg === 'string') {
                const found = messages.find(m => m.id === arg);
                if (!found) throw discordError(DiscordCode.UnknownMessage, 404);
                return found;
              }
              return new Collection([...messages].reverse().slice(0, arg.limit).map(m => [m.id, m]));
            },
          },
        };
      },
    },
  };
  return { client, fetched };
}

const auditRows = () => db.OwnMessageAudit.findAll({ order: [['id', 'ASC']], raw: true });

before(async () => { await db.initialize(); });
beforeEach(async () => { await db.OwnMessageAudit.destroy({ where: {} }); });

describe('previewMessage / summariseMessage', () => {
  test('prefers text, collapses whitespace, truncates with an ellipsis at the limit', () => {
    const long = fakeMessage({ content: `line one\n\n  line two ${'x'.repeat(200)}` });
    const preview = own.previewMessage(long);
    assert.equal(preview.length, PREVIEW_LENGTH, `preview must be exactly ${PREVIEW_LENGTH} chars, got ${preview.length}`);
    assert.ok(preview.startsWith('line one line two x'), `whitespace must collapse, got: ${preview}`);
    assert.ok(preview.endsWith('…'), 'truncated preview ends with an ellipsis');
  });

  test('falls back to embed title/description/footer, then attachment names, then a marker for text-less embeds', () => {
    assert.equal(own.previewMessage(fakeMessage({ embeds: [embedOf('Weather', 'Rain again')] })), 'Weather - Rain again');
    assert.equal(own.previewMessage(fakeMessage({ embeds: [{ footer: { text: 'a robot in a sauna' }, image: { url: 'x' } }] })), 'a robot in a sauna', 'image embeds (images.js) carry the prompt in the footer');
    assert.equal(own.previewMessage(fakeMessage({ embeds: [{ image: { url: 'x' } }] })), '[embed without text]');
    assert.equal(own.previewMessage(fakeMessage({ attachments: [{ name: 'cat.png' }, { name: 'dog.png' }] })), 'cat.png, dog.png');
    assert.equal(own.previewMessage(fakeMessage({})), '', 'a truly empty message previews as empty');
  });

  test('summary reports id, ISO timestamp, embeds, attachments and the reply reference', () => {
    const m = fakeMessage({ content: 'hi', embeds: [embedOf('t', 'd')], attachments: [{ name: 'a.png' }], replyTo: '123', id: '555' });
    assert.deepEqual(own.summariseMessage(m), {
      id: '555', timestamp: new Date(NOW).toISOString(), preview: 'hi', has_embeds: true, has_attachments: true, reply_to_message_id: '123',
    });
    const plain = own.summariseMessage(fakeMessage({ content: 'x' }));
    assert.equal(plain.has_embeds, false);
    assert.equal(plain.has_attachments, false);
    assert.equal(plain.reply_to_message_id, null, 'no reference means null, not undefined');
  });
});

describe('clampListLimit', () => {
  test('defaults on junk, floors, and clamps to [1, max]', () => {
    assert.equal(own.clampListLimit(undefined), LIST_DEFAULT_LIMIT);
    assert.equal(own.clampListLimit('5'), LIST_DEFAULT_LIMIT, 'strings are not trusted');
    assert.equal(own.clampListLimit(0), 1);
    assert.equal(own.clampListLimit(3.9), 3);
    assert.equal(own.clampListLimit(10_000), LIST_MAX_LIMIT);
  });
});

describe('assertOwnMessage (the authorship rule)', () => {
  test('passes for the bot own message', () => {
    assert.doesNotThrow(() => own.assertOwnMessage(fakeMessage({ author: BOT }), BOT.id));
  });

  test('throws NOT_OWN_MESSAGE naming the real author for anyone else', () => {
    assert.throws(() => own.assertOwnMessage(fakeMessage({ author: ALICE }), BOT.id), (e) => {
      assert.ok(e instanceof OwnMessageError);
      assert.equal(e.code, ERR.NOT_OWN_MESSAGE);
      assert.match(e.message, /alice/, `error must say whose message it was, got: ${e.message}`);
      return true;
    });
  });
});

describe('isAfterMessage', () => {
  test('compares snowflakes numerically, not as strings', () => {
    assert.equal(own.isAfterMessage('100', '99'), true, '"100" is newer than "99" even though it sorts lower as text');
    assert.equal(own.isAfterMessage('99', '100'), false);
    assert.equal(own.isAfterMessage('100', '100'), false, 'the boundary message itself is not "after"');
  });
});

describe('validateCount / validateRecentFilters', () => {
  test('count must be a whole number between 1 and the named max', () => {
    for (const bad of [undefined, 0, -1, 1.5, '3', DELETE_MAX_COUNT + 1]) {
      assert.throws(() => own.validateCount(bad), (e) => e.code === ERR.INVALID_COUNT && e.message.includes(String(DELETE_MAX_COUNT)), `count ${JSON.stringify(bad)} must be rejected`);
    }
    assert.doesNotThrow(() => own.validateCount(1));
    assert.doesNotThrow(() => own.validateCount(DELETE_MAX_COUNT));
  });

  test('filters: after_message_id must be digits, within_minutes a positive number', () => {
    assert.throws(() => own.validateRecentFilters({ afterMessageId: 'abc' }), (e) => e.code === ERR.INVALID_FILTER);
    assert.throws(() => own.validateRecentFilters({ withinMinutes: 0 }), (e) => e.code === ERR.INVALID_FILTER);
    assert.throws(() => own.validateRecentFilters({ withinMinutes: -5 }), (e) => e.code === ERR.INVALID_FILTER);
    assert.throws(() => own.validateRecentFilters({ withinMinutes: NaN }), (e) => e.code === ERR.INVALID_FILTER);
    assert.doesNotThrow(() => own.validateRecentFilters({}));
    assert.doesNotThrow(() => own.validateRecentFilters({ afterMessageId: '123', withinMinutes: 5 }));
  });
});

describe('selectRecentToDelete', () => {
  const m = (id, ageMinutes) => fakeMessage({ id, ageMinutes });
  const newestFirst = [m('50', 1), m('40', 5), m('30', 20), m('20', 60)];

  test('takes the first `count` newest', () => {
    assert.deepEqual(own.selectRecentToDelete(newestFirst, { count: 2, now: NOW }).map(x => x.id), ['50', '40']);
  });

  test('after_message_id keeps only strictly newer messages', () => {
    assert.deepEqual(own.selectRecentToDelete(newestFirst, { count: 10, afterMessageId: '30', now: NOW }).map(x => x.id), ['50', '40']);
  });

  test('within_minutes keeps only recent ones; filters combine with count', () => {
    assert.deepEqual(own.selectRecentToDelete(newestFirst, { count: 10, withinMinutes: 10, now: NOW }).map(x => x.id), ['50', '40']);
    assert.deepEqual(own.selectRecentToDelete(newestFirst, { count: 1, withinMinutes: 30, now: NOW }).map(x => x.id), ['50']);
    assert.deepEqual(own.selectRecentToDelete(newestFirst, { count: 10, withinMinutes: 0.5, now: NOW }), [], 'nothing within 30 seconds');
  });
});

describe('buildEditPayload', () => {
  test('content edit', () => {
    assert.deepEqual(own.buildEditPayload(fakeMessage({ content: 'long text' }), { content: 'short' }), { content: 'short' });
  });

  test('rejects content over the Discord limit with INVALID_CONTENT', () => {
    assert.throws(() => own.buildEditPayload(fakeMessage({ content: 'x' }), { content: 'y'.repeat(MAX_CONTENT_LENGTH + 1) }), (e) => e.code === ERR.INVALID_CONTENT && e.message.includes(String(MAX_CONTENT_LENGTH)));
  });

  test('embed edit changes title/description but keeps color and fields, and keeps later embeds untouched', () => {
    const second = embedOf('second', 'untouched');
    const message = fakeMessage({ embeds: [embedOf('Old title', 'Old description'), second] });
    const payload = own.buildEditPayload(message, { embedDescription: 'Short.' });
    const [first, rest] = payload.embeds.map(e => (e.toJSON ? e.toJSON() : e));
    assert.equal(first.description, 'Short.');
    assert.equal(first.title, 'Old title', 'title stays when only the description is edited');
    assert.equal(first.color, 0x5865F2, 'color survives');
    assert.deepEqual(first.fields, [{ name: 'f', value: 'v' }], 'fields survive');
    assert.equal(rest.description, 'untouched', 'second embed is passed through');
    assert.equal(payload.content, undefined, 'content not touched when not provided');
  });

  test('embed edit on a message without embeds -> NO_EMBED', () => {
    assert.throws(() => own.buildEditPayload(fakeMessage({ content: 'plain' }), { embedTitle: 'x' }), (e) => e.code === ERR.NO_EMBED);
  });

  test('embed title / description length limits', () => {
    const message = fakeMessage({ embeds: [embedOf('t', 'd')] });
    assert.throws(() => own.buildEditPayload(message, { embedTitle: 'x'.repeat(MAX_EMBED_TITLE_LENGTH + 1) }), (e) => e.code === ERR.INVALID_CONTENT);
    assert.throws(() => own.buildEditPayload(message, { embedDescription: 'x'.repeat(MAX_EMBED_DESCRIPTION_LENGTH + 1) }), (e) => e.code === ERR.INVALID_CONTENT);
  });

  test('nothing to change -> NOTHING_TO_EDIT', () => {
    assert.throws(() => own.buildEditPayload(fakeMessage({ content: 'x' }), {}), (e) => e.code === ERR.NOTHING_TO_EDIT);
  });

  test('blanking the only content of a plain message is refused (would be empty); allowed when an embed remains', () => {
    assert.throws(() => own.buildEditPayload(fakeMessage({ content: 'x' }), { content: '' }), (e) => e.code === ERR.INVALID_CONTENT && /delete_my_message/.test(e.message));
    assert.deepEqual(own.buildEditPayload(fakeMessage({ content: 'x', embeds: [embedOf('t', 'd')] }), { content: '' }), { content: '' });
  });
});

describe('runOwnMessageTool error mapping', () => {
  test('OwnMessageError -> { error, reason }', async () => {
    const result = await own.runOwnMessageTool('t', async () => { throw new OwnMessageError(ERR.NO_EMBED, 'nope'); });
    assert.deepEqual(result, { error: 'nope', reason: ERR.NO_EMBED });
  });

  const DISCORD_CASES = [
    [DiscordCode.UnknownMessage, ERR.UNKNOWN_MESSAGE],
    [DiscordCode.UnknownChannel, ERR.UNKNOWN_CHANNEL],
    [DiscordCode.MissingAccess, ERR.MISSING_ACCESS],
    [DiscordCode.MissingPermissions, ERR.MISSING_ACCESS],
    [DiscordCode.MaximumNumberOfEditsToMessagesOlderThanOneHourReached, ERR.EDIT_LIMIT_REACHED],
    [DiscordCode.CannotExecuteActionOnSystemMessage, ERR.UNEDITABLE_MESSAGE],
    [DiscordCode.CannotEditMessageAuthoredByAnotherUser, ERR.NOT_OWN_MESSAGE],
    [DiscordCode.CannotSendAnEmptyMessage, ERR.INVALID_CONTENT],
  ];
  for (const [code, reason] of DISCORD_CASES) {
    test(`Discord ${code} -> ${reason}, with the raw code attached`, async () => {
      const result = await own.runOwnMessageTool('t', async () => { throw discordError(code); });
      assert.equal(result.reason, reason);
      assert.equal(result.discord_code, code);
      assert.ok(result.error.length > 10, `error text must be human readable, got: ${result.error}`);
    });
  }

  test('unmapped Discord code -> DISCORD_API_ERROR carrying the Discord message', async () => {
    const result = await own.runOwnMessageTool('t', async () => { throw discordError(99999); });
    assert.equal(result.reason, ERR.DISCORD_API_ERROR);
    assert.match(result.error, /discord 99999/);
  });

  test('unexpected errors are not swallowed', async () => {
    await assert.rejects(own.runOwnMessageTool('t', async () => { throw new TypeError('bug'); }), TypeError);
  });
});

describe('toolListMyRecentMessages', () => {
  test('returns only the bot own messages, newest first, with the summary fields, in a server channel', async () => {
    const mine1 = fakeMessage({ content: 'first', ageMinutes: 30 });
    const theirs = fakeMessage({ author: ALICE, content: 'alice talking', ageMinutes: 20 });
    const mine2 = fakeMessage({ content: 'second', ageMinutes: 10, replyTo: theirs.id });
    const { client, fetched } = fakeClient({ [SERVER_CHANNEL_ID]: [mine1, theirs, mine2] });
    const result = await own.toolListMyRecentMessages({ channel_id: SERVER_CHANNEL_ID }, client);
    assert.deepEqual(result.messages.map(m => m.preview), ['second', 'first'], JSON.stringify(result));
    assert.equal(result.messages[0].reply_to_message_id, theirs.id);
    assert.equal(result.scanned_messages, 3);
    assert.deepEqual(fetched, [{ limit: SCAN_WINDOW }], 'one page of the Discord maximum is scanned');
  });

  test('works for a DM channel id and honours limit', async () => {
    const msgs = [1, 2, 3, 4].map(i => fakeMessage({ content: `dm ${i}`, ageMinutes: 10 - i }));
    const { client } = fakeClient({ [DM_CHANNEL_ID]: msgs });
    const result = await own.toolListMyRecentMessages({ channel_id: DM_CHANNEL_ID, limit: 2 }, client);
    assert.deepEqual(result.messages.map(m => m.preview), ['dm 4', 'dm 3']);
  });

  test('specific errors: unknown channel, non-text channel, no access', async () => {
    const { client } = fakeClient({}, { missing: ['404'], voice: ['voice'] });
    assert.equal((await own.toolListMyRecentMessages({ channel_id: '404' }, client)).reason, ERR.UNKNOWN_CHANNEL);
    assert.equal((await own.toolListMyRecentMessages({ channel_id: 'voice' }, client)).reason, ERR.NOT_TEXT_CHANNEL);
    const { client: denied } = fakeClient({ [SERVER_CHANNEL_ID]: [] }, { fetchError: discordError(DiscordCode.MissingAccess, 403) });
    assert.equal((await own.toolListMyRecentMessages({ channel_id: SERVER_CHANNEL_ID }, denied)).reason, ERR.MISSING_ACCESS);
  });
});

describe('toolEditMyMessage', () => {
  test('edits her own message, returns old/new previews and writes an audit row with the requester', async () => {
    const mine = fakeMessage({ content: 'a very long rambling answer' });
    const { client } = fakeClient({ [SERVER_CHANNEL_ID]: [mine] });
    const result = await own.toolEditMyMessage({ channel_id: SERVER_CHANNEL_ID, message_id: mine.id, content: 'short' }, client, ALICE.id);
    assert.deepEqual(result, { success: true, message_id: mine.id, previous_preview: 'a very long rambling answer', new_preview: 'short' });
    assert.deepEqual(mine.edits, [{ content: 'short' }]);
    const rows = await auditRows();
    assert.equal(rows.length, 1, `exactly one audit row, got ${JSON.stringify(rows)}`);
    assert.equal(rows[0].action, AUDIT_ACTION.EDIT);
    assert.equal(rows[0].requestedBy, ALICE.id);
    assert.equal(rows[0].channelId, SERVER_CHANNEL_ID);
    assert.equal(rows[0].messageId, mine.id);
    assert.equal(rows[0].oldPreview, 'a very long rambling answer');
    assert.equal(rows[0].newPreview, 'short');
  });

  test('edits the embed description of an embed message (DM channel)', async () => {
    const mine = fakeMessage({ embeds: [embedOf('Paper', 'Very long summary')] });
    const { client } = fakeClient({ [DM_CHANNEL_ID]: [mine] });
    const result = await own.toolEditMyMessage({ channel_id: DM_CHANNEL_ID, message_id: mine.id, embed_description: 'Short summary' }, client);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(mine.edits[0].embeds[0].toJSON().description, 'Short summary');
    assert.equal(mine.edits[0].embeds[0].toJSON().title, 'Paper');
  });

  test('REFUSES someone else message: no edit call, no audit row, NOT_OWN_MESSAGE', async () => {
    const theirs = fakeMessage({ author: ALICE, content: 'alice wrote this' });
    const { client } = fakeClient({ [SERVER_CHANNEL_ID]: [theirs] });
    const result = await own.toolEditMyMessage({ channel_id: SERVER_CHANNEL_ID, message_id: theirs.id, content: 'hijacked' }, client, ALICE.id);
    assert.equal(result.reason, ERR.NOT_OWN_MESSAGE, JSON.stringify(result));
    assert.deepEqual(theirs.edits, [], 'edit() must never be called on a foreign message');
    assert.equal((await auditRows()).length, 0, 'a refused edit is not audited as an edit');
  });

  test('unknown message, Discord edit-limit error and nothing-to-edit are reported specifically', async () => {
    const limited = fakeMessage({ content: 'old', editError: discordError(DiscordCode.MaximumNumberOfEditsToMessagesOlderThanOneHourReached) });
    const { client } = fakeClient({ [SERVER_CHANNEL_ID]: [limited] });
    assert.equal((await own.toolEditMyMessage({ channel_id: SERVER_CHANNEL_ID, message_id: '1', content: 'x' }, client)).reason, ERR.UNKNOWN_MESSAGE);
    assert.equal((await own.toolEditMyMessage({ channel_id: SERVER_CHANNEL_ID, message_id: limited.id, content: 'x' }, client)).reason, ERR.EDIT_LIMIT_REACHED);
    assert.equal((await own.toolEditMyMessage({ channel_id: SERVER_CHANNEL_ID, message_id: limited.id }, client)).reason, ERR.NOTHING_TO_EDIT);
    assert.equal((await auditRows()).length, 0, 'failed edits leave no audit rows');
  });
});

describe('editOwnMessage / deleteOwnMessage choke points', () => {
  const ctx = { botUserId: BOT.id, channelId: SERVER_CHANNEL_ID, requestedBy: null };

  test('both refuse a foreign message before touching Discord, whatever the caller did before', async () => {
    const theirs = fakeMessage({ author: ALICE, content: 'not mine' });
    await assert.rejects(own.deleteOwnMessage(theirs, ctx), (e) => e.code === ERR.NOT_OWN_MESSAGE);
    await assert.rejects(own.editOwnMessage(theirs, { content: 'x' }, ctx), (e) => e.code === ERR.NOT_OWN_MESSAGE);
    assert.equal(theirs.deleted, false, 'delete() was never called');
    assert.deepEqual(theirs.edits, [], 'edit() was never called');
  });

  test('editOwnMessage captures the old text before discord.js mutates the message in place', async () => {
    const mine = fakeMessage({ content: 'original wording' });
    const { oldPreview, newPreview } = await own.editOwnMessage(mine, { content: 'new wording' }, ctx);
    assert.equal(oldPreview, 'original wording');
    assert.equal(newPreview, 'new wording');
    assert.equal(mine.content, 'new wording', 'the fake mutated the message like discord.js does');
    assert.equal((await auditRows())[0].oldPreview, 'original wording', 'audit keeps the pre-edit text');
  });

  test('audit rows tolerate an unknown requester (autonomous session) and a failing audit write does not undo the delete', async () => {
    const mine = fakeMessage({ content: 'bye' });
    await own.deleteOwnMessage(mine, ctx);
    assert.equal(mine.deleted, true);
    assert.equal((await auditRows())[0].requestedBy, null);

    const original = db.OwnMessageAudit.create;
    db.OwnMessageAudit.create = async () => { throw new SequelizeError('db down'); };
    try {
      const another = fakeMessage({ content: 'bye again' });
      await own.deleteOwnMessage(another, ctx);
      assert.equal(another.deleted, true, 'the delete stands even though the audit row could not be saved');
    } finally {
      db.OwnMessageAudit.create = original;
    }
  });
});

describe('toolDeleteMyMessage', () => {
  test('deletes her own message in a DM channel and audits it with the old content', async () => {
    const mine = fakeMessage({ content: 'oops wrong chat' });
    const { client } = fakeClient({ [DM_CHANNEL_ID]: [mine] });
    const result = await own.toolDeleteMyMessage({ channel_id: DM_CHANNEL_ID, message_id: mine.id }, client, ALICE.id);
    assert.deepEqual(result, { success: true, deleted_message_id: mine.id, preview: 'oops wrong chat' });
    assert.equal(mine.deleted, true);
    const [row] = await auditRows();
    assert.equal(row.action, AUDIT_ACTION.DELETE);
    assert.equal(row.oldPreview, 'oops wrong chat');
    assert.equal(row.requestedBy, ALICE.id);
    assert.equal(row.channelId, DM_CHANNEL_ID);
  });

  test('REFUSES someone else message (delete never called)', async () => {
    const theirs = fakeMessage({ author: ALICE, content: 'alice message' });
    const { client } = fakeClient({ [SERVER_CHANNEL_ID]: [theirs] });
    const result = await own.toolDeleteMyMessage({ channel_id: SERVER_CHANNEL_ID, message_id: theirs.id }, client, ALICE.id);
    assert.equal(result.reason, ERR.NOT_OWN_MESSAGE, JSON.stringify(result));
    assert.equal(theirs.deleted, false, 'foreign message must survive');
    assert.equal((await auditRows()).length, 0);
  });

  test('specific errors: unknown message, unknown channel, missing access', async () => {
    const forbidden = fakeMessage({ deleteError: discordError(DiscordCode.MissingAccess, 403) });
    const { client } = fakeClient({ [SERVER_CHANNEL_ID]: [forbidden] }, { missing: ['404'] });
    assert.equal((await own.toolDeleteMyMessage({ channel_id: SERVER_CHANNEL_ID, message_id: '1' }, client)).reason, ERR.UNKNOWN_MESSAGE);
    assert.equal((await own.toolDeleteMyMessage({ channel_id: '404', message_id: '1' }, client)).reason, ERR.UNKNOWN_CHANNEL);
    assert.equal((await own.toolDeleteMyMessage({ channel_id: SERVER_CHANNEL_ID, message_id: forbidden.id }, client)).reason, ERR.MISSING_ACCESS);
  });
});

describe('toolDeleteMyRecentMessages', () => {
  test('deletes only her own latest `count`, never other users messages interleaved in the channel', async () => {
    const mine = [1, 2, 3].map(i => fakeMessage({ content: `mine ${i}`, ageMinutes: 30 - i * 5 }));
    const theirs = [fakeMessage({ author: ALICE, content: 'a1', ageMinutes: 12 }), fakeMessage({ author: ALICE, content: 'a2', ageMinutes: 2 })];
    const { client } = fakeClient({ [SERVER_CHANNEL_ID]: [...mine, ...theirs] });
    const result = await own.toolDeleteMyRecentMessages({ channel_id: SERVER_CHANNEL_ID, count: 2 }, client, ALICE.id);
    assert.deepEqual(result.deleted.map(d => d.preview), ['mine 3', 'mine 2'], JSON.stringify(result));
    assert.deepEqual(mine.map(m => m.deleted), [false, true, true]);
    assert.deepEqual(theirs.map(m => m.deleted), [false, false], 'other users messages are untouched');
    assert.equal((await auditRows()).length, 2, 'every deletion is audited');
  });

  test('after_message_id and within_minutes narrow the selection', async () => {
    const old = fakeMessage({ content: 'old', ageMinutes: 90 });
    const mid = fakeMessage({ content: 'mid', ageMinutes: 20 });
    const fresh = fakeMessage({ content: 'fresh', ageMinutes: 1 });
    const { client } = fakeClient({ [DM_CHANNEL_ID]: [old, mid, fresh] });
    const byTime = await own.toolDeleteMyRecentMessages({ channel_id: DM_CHANNEL_ID, count: DELETE_MAX_COUNT, within_minutes: 30 }, client);
    assert.deepEqual(byTime.deleted.map(d => d.preview), ['fresh', 'mid']);
    assert.equal(old.deleted, false);
  });

  test('after_message_id keeps messages up to and including the boundary', async () => {
    const a = fakeMessage({ content: 'a', ageMinutes: 30 });
    const b = fakeMessage({ content: 'b', ageMinutes: 20 });
    const c = fakeMessage({ content: 'c', ageMinutes: 10 });
    const { client } = fakeClient({ [DM_CHANNEL_ID]: [a, b, c] });
    const result = await own.toolDeleteMyRecentMessages({ channel_id: DM_CHANNEL_ID, count: DELETE_MAX_COUNT, after_message_id: b.id }, client);
    assert.deepEqual(result.deleted.map(d => d.preview), ['c']);
    assert.deepEqual([a.deleted, b.deleted, c.deleted], [false, false, true]);
  });

  test('count above the named max or missing is rejected before anything is fetched or deleted', async () => {
    const mine = fakeMessage({ content: 'keep' });
    const { client, fetched } = fakeClient({ [SERVER_CHANNEL_ID]: [mine] });
    for (const count of [undefined, 0, DELETE_MAX_COUNT + 1]) {
      const result = await own.toolDeleteMyRecentMessages({ channel_id: SERVER_CHANNEL_ID, count }, client);
      assert.equal(result.reason, ERR.INVALID_COUNT, `count=${count}: ${JSON.stringify(result)}`);
    }
    assert.equal(mine.deleted, false);
    assert.deepEqual(fetched, [], 'validation happens before any Discord call');
  });

  test('a message that fails to delete is reported with its reason and the rest still go', async () => {
    const gone = fakeMessage({ content: 'already gone', ageMinutes: 1, deleteError: discordError(DiscordCode.UnknownMessage, 404) });
    const ok = fakeMessage({ content: 'fine', ageMinutes: 2 });
    const { client } = fakeClient({ [SERVER_CHANNEL_ID]: [ok, gone] });
    const result = await own.toolDeleteMyRecentMessages({ channel_id: SERVER_CHANNEL_ID, count: 2 }, client);
    assert.equal(result.success, false);
    assert.deepEqual(result.deleted.map(d => d.id), [ok.id]);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].reason, ERR.UNKNOWN_MESSAGE);
    assert.equal(result.failed[0].id, gone.id);
  });

  test('nothing of hers in range -> success with an empty list, not an error', async () => {
    const { client } = fakeClient({ [SERVER_CHANNEL_ID]: [fakeMessage({ author: ALICE, content: 'only alice' })] });
    const result = await own.toolDeleteMyRecentMessages({ channel_id: SERVER_CHANNEL_ID, count: 3 }, client);
    assert.deepEqual(result, { success: true, matched: 0, deleted: [], failed: [] });
  });
});

describe('describeReplyToOwnMessage', () => {
  const replyMessage = ({ referenced, referenceError, hasReference = true }) => ({
    reference: hasReference ? { messageId: referenced?.id ?? 'x' } : null,
    fetchReference: async () => { if (referenceError) throw referenceError; return referenced; },
  });

  test('a reply to her own message yields a note with its id, channel and preview', async () => {
    const mine = fakeMessage({ content: 'my too long answer', id: '4242' });
    const note = await own.describeReplyToOwnMessage(replyMessage({ referenced: { ...mine, channelId: DM_CHANNEL_ID } }), BOT.id);
    assert.match(note, /msg:4242/);
    assert.match(note, new RegExp(DM_CHANNEL_ID));
    assert.match(note, /my too long answer/);
    assert.match(note, /delete_my_message/);
  });

  test('empty for: not a reply, reply to someone else, deleted referenced message', async () => {
    assert.equal(await own.describeReplyToOwnMessage(replyMessage({ hasReference: false }), BOT.id), '');
    assert.equal(await own.describeReplyToOwnMessage(replyMessage({ referenced: fakeMessage({ author: ALICE }) }), BOT.id), '');
    assert.equal(await own.describeReplyToOwnMessage(replyMessage({ referenced: null, referenceError: discordError(DiscordCode.UnknownMessage, 404) }), BOT.id), '');
  });

  test('other API errors propagate', async () => {
    await assert.rejects(own.describeReplyToOwnMessage(replyMessage({ referenced: null, referenceError: discordError(DiscordCode.MissingAccess, 403) }), BOT.id), DiscordAPIError);
  });
});

describe('wiring into tools.js', () => {
  const NAMES = ['list_my_recent_messages', 'edit_my_message', 'delete_my_message', 'delete_my_recent_messages'];

  test('all four tools are registered with channel_id required and unique names', () => {
    for (const name of NAMES) {
      const defs = toolDefinitions.filter(t => t.function.name === name);
      assert.equal(defs.length, 1, `${name} must be defined exactly once`);
      assert.ok(defs[0].function.parameters.required.includes('channel_id'), `${name} requires channel_id`);
    }
    assert.ok(toolDefinitions.find(t => t.function.name === 'delete_my_recent_messages').function.parameters.required.includes('count'));
  });

  test('executeTool dispatches and passes the requesting user into the audit trail', async () => {
    const mine = fakeMessage({ content: 'delete me' });
    const { client } = fakeClient({ [SERVER_CHANNEL_ID]: [mine] });
    const listed = await executeTool('list_my_recent_messages', { channel_id: SERVER_CHANNEL_ID }, client, ALICE.id);
    assert.equal(listed.messages[0].id, mine.id);
    const edited = await executeTool('edit_my_message', { channel_id: SERVER_CHANNEL_ID, message_id: mine.id, content: 'edited' }, client, ALICE.id);
    assert.equal(edited.success, true, JSON.stringify(edited));
    const deleted = await executeTool('delete_my_message', { channel_id: SERVER_CHANNEL_ID, message_id: mine.id }, client, ALICE.id);
    assert.equal(deleted.success, true, JSON.stringify(deleted));
    const bulk = await executeTool('delete_my_recent_messages', { channel_id: SERVER_CHANNEL_ID, count: 1 }, client, ALICE.id);
    assert.equal(bulk.success, true, JSON.stringify(bulk));
    const rows = await auditRows();
    assert.deepEqual(rows.map(r => [r.action, r.requestedBy]), [[AUDIT_ACTION.EDIT, ALICE.id], [AUDIT_ACTION.DELETE, ALICE.id], [AUDIT_ACTION.DELETE, ALICE.id]]);
  });
});

describe('turn-taking lets "go away" style replies through', () => {
  const HER_LONG_ANSWER = { from: 'sissy', text: 'A very long answer. '.repeat(30), ago: 20 };
  const CASES = [
    ['go away', { from: 'alice', text: 'go away', replyTo: 'sissy' }],
    ['too long', { from: 'alice', text: 'too long', replyTo: 'sissy' }],
    ['delete that', { from: 'alice', text: 'delete that', replyTo: 'sissy' }],
    ['stop', { from: 'alice', text: 'stop', replyTo: 'sissy' }],
    ['wrong', { from: 'alice', text: 'wrong', replyTo: 'sissy' }],
  ];
  for (const [name, latest] of CASES) {
    test(`reply "${name}" to her message -> she gets the turn by rule (so she can clean up)`, () => {
      const snapshot = buildSnapshot({ chat: [HER_LONG_ANSWER], latest });
      const decision = hardRuleDecision(extractSignals(snapshot));
      assert.ok(decision?.talk, `expected a talk decision, got ${JSON.stringify(decision)}`);
    });
  }

  test('unreplied "stop" seconds after her message is a strong follow-up -> talk', () => {
    const snapshot = buildSnapshot({
      chat: [{ from: 'alice', text: 'sissy explain x', ago: 40 }, HER_LONG_ANSWER],
      latest: { from: 'alice', text: 'stop', ago: 0 },
    });
    const decision = hardRuleDecision(extractSignals(snapshot));
    assert.ok(decision?.talk, `expected a talk decision, got ${JSON.stringify(decision)}`);
  });
});
