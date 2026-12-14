import { test, describe, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { setupTestDb, rawEmail, OWN_ADDRESS, REQUESTER_USER_ID, REQUESTER_CHANNEL_ID } from './helpers/email-fixtures.js';
import { startFakeImapServer, FAKE_IMAP_USER, FAKE_IMAP_PASSWORD } from './helpers/fake-imap-server.js';

const db = await setupTestDb();
const { ingestEmail, ingestRawMessages, pollInbox, pollInboxIfDue, INGEST_STATUS, POLL_INTERVAL_MS } = await import('../src/email-inbox.js');
const { sendEmail } = await import('../src/email.js');
const { parseRawEmail, IGNORE_REASON } = await import('../src/email-parse.js');
const { InboundEmail, OutboundEmail, EmailPollState } = db;

const normalized = overrides => ({
  messageId: '<n1@example.org>', inReplyTo: null, references: [], fromAddress: 'alice@example.org', fromName: 'Alice',
  subject: 'Hello', body: 'body', receivedAt: new Date(), signals: {}, ...overrides,
});
const asMessages = raws => raws.map((raw, i) => ({ uid: i + 1, raw }));
const imapConfig = server => ({ host: '127.0.0.1', port: server.port, user: FAKE_IMAP_USER, password: FAKE_IMAP_PASSWORD, tls: false });

beforeEach(async () => {
  await InboundEmail.destroy({ where: {} });
  await OutboundEmail.destroy({ where: {} });
  await EmailPollState.destroy({ where: {} });
});

describe('ingestEmail', () => {
  test('stores a normal email', async () => {
    const result = await ingestEmail(normalized());
    console.log('result:', result.status, result.record.toJSON());
    assert.equal(result.status, INGEST_STATUS.STORED);
    assert.equal(result.record.fromAddress, 'alice@example.org');
    assert.equal(result.outbound, null);
    assert.equal(result.record.read, false);
  });
  test('dedupes by Message-ID: the second copy is a duplicate and nothing is added', async () => {
    await ingestEmail(normalized());
    const second = await ingestEmail(normalized());
    assert.equal(second.status, INGEST_STATUS.DUPLICATE);
    assert.equal(await InboundEmail.count(), 1);
  });
  test('two emails without Message-ID are both kept (webhook mail cannot be deduped)', async () => {
    await ingestEmail(normalized({ messageId: null }));
    await ingestEmail(normalized({ messageId: null, subject: 'Other' }));
    assert.equal(await InboundEmail.count(), 2);
  });
  test('a concurrent insert of the same Message-ID is reported as duplicate, not thrown', async () => {
    const results = await Promise.all([ingestEmail(normalized({ messageId: '<race@x>' })), ingestEmail(normalized({ messageId: '<race@x>' }))]);
    console.log('race statuses:', results.map(r => r.status));
    assert.deepEqual(results.map(r => r.status).sort(), [INGEST_STATUS.DUPLICATE, INGEST_STATUS.STORED]);
    assert.equal(await InboundEmail.count(), 1);
  });
  test('ignores classifier hits (self-sent, bounce, auto-reply) and stores nothing', async () => {
    const cases = [
      [{ fromAddress: OWN_ADDRESS }, IGNORE_REASON.SELF_SENT],
      [{ fromAddress: 'mailer-daemon@mx.org' }, IGNORE_REASON.BOUNCE],
      [{ signals: { autoSubmitted: 'auto-generated' } }, IGNORE_REASON.AUTO_REPLY],
    ];
    for (const [overrides, reason] of cases) {
      const result = await ingestEmail(normalized(overrides));
      console.log(`${JSON.stringify(overrides)} -> ${result.status}/${result.reason}`);
      assert.deepEqual([result.status, result.reason], [INGEST_STATUS.IGNORED, reason]);
    }
    assert.equal(await InboundEmail.count(), 0);
  });
  test('ignores the delivered copy of our own outbound mail (e.g. when sending to ourselves)', async () => {
    await OutboundEmail.create({ messageId: '<ours@cc.szab.eu>', toAddress: OWN_ADDRESS, subject: 's', sentAt: new Date() });
    const result = await ingestEmail(normalized({ messageId: '<ours@cc.szab.eu>', fromAddress: 'relay@amazonses.com' }));
    assert.deepEqual([result.status, result.reason], [INGEST_STATUS.IGNORED, IGNORE_REASON.OWN_COPY]);
  });
  test('links a reply to the outbound mail via In-Reply-To and returns who asked for it', async () => {
    const out = await OutboundEmail.create({
      messageId: '<ours@cc.szab.eu>', toAddress: 'alice@example.org', subject: 'Draft', userId: REQUESTER_USER_ID, channelId: REQUESTER_CHANNEL_ID, sentAt: new Date(),
    });
    const result = await ingestEmail(normalized({ inReplyTo: '<ours@cc.szab.eu>', subject: 'Re: Draft' }));
    assert.equal(result.record.outboundEmailId, out.id);
    assert.equal(result.outbound.userId, REQUESTER_USER_ID);
    assert.equal(result.outbound.channelId, REQUESTER_CHANNEL_ID);
  });
});

describe('ingestRawMessages', () => {
  test('parses, filters and stores a mixed batch; a broken message does not stop the rest', async () => {
    const batch = [
      { uid: 1, raw: rawEmail({ subject: 'Real question', messageId: '<h1@x>' }) },
      { uid: 2, raw: rawEmail({ from: 'MAILER-DAEMON@mx.org', subject: 'Undeliverable: x', messageId: '<b1@x>' }) },
      { uid: 3, raw: undefined },
      { uid: 4, raw: rawEmail({ subject: 'Out', messageId: '<a1@x>', extraHeaders: { 'Auto-Submitted': 'auto-replied' } }) },
      { uid: 5, raw: rawEmail({ subject: 'Real question', messageId: '<h1@x>' }) },
    ];
    const results = await ingestRawMessages(batch);
    console.table(results.map(({ uid, status, reason }) => ({ uid, status, reason })));
    assert.deepEqual(results.map(r => r.status), [
      INGEST_STATUS.STORED, INGEST_STATUS.IGNORED, INGEST_STATUS.UNPARSEABLE, INGEST_STATUS.IGNORED, INGEST_STATUS.DUPLICATE,
    ]);
    assert.equal(await InboundEmail.count(), 1);
  });
});

describe('pollInbox end to end (send -> reply arrives over IMAP -> threaded)', () => {
  test('a reply to a real outbound mail is matched to the requester and not re-processed on the next poll', async () => {
    const post = mock.method(axios, 'post', async () => ({ data: { id: 'r1' } }));
    const sent = await sendEmail({ to: 'alice@example.org', subject: 'Paper draft', html: '<p>please review</p>', userId: REQUESTER_USER_ID, channelId: REQUESTER_CHANNEL_ID });
    post.mock.restore();
    console.log('outbound Message-ID:', sent.messageId);

    const reply = rawEmail({
      subject: 'Re: Paper draft', messageId: '<alice-reply@example.org>',
      inReplyTo: sent.messageId, references: sent.messageId, body: 'Reviewed, looks good.\r\n\r\n> please review',
    });
    const server = await startFakeImapServer({ messages: [{ uid: 10, raw: reply }] });
    try {
      const first = await pollInbox(imapConfig(server), new Date('2026-12-14T12:00:00Z'));
      console.log('poll #1:', first.map(r => ({ uid: r.uid, status: r.status })));
      assert.equal(first.length, 1);
      assert.equal(first[0].status, INGEST_STATUS.STORED);
      assert.equal(first[0].outbound.userId, REQUESTER_USER_ID);
      assert.equal(first[0].outbound.channelId, REQUESTER_CHANNEL_ID);
      assert.equal(first[0].record.body, 'Reviewed, looks good.');
      assert.equal(first[0].record.inReplyTo, sent.messageId);

      const state = await EmailPollState.findByPk('INBOX');
      console.log('saved cursor:', state.toJSON());
      assert.equal(Number(state.lastUid), 10);
      assert.equal(Number(state.uidValidity), 777);

      const second = await pollInbox(imapConfig(server), new Date('2026-12-14T12:01:00Z'));
      console.log('poll #2 (same mailbox, "restart"):', second);
      assert.deepEqual(second, [], 'nothing past the saved UID, so nothing re-processed');
      assert.equal(await InboundEmail.count(), 1);

      server.messages.push({ uid: 11, raw: rawEmail({ subject: 'Another', messageId: '<alice-2@example.org>' }) });
      const third = await pollInbox(imapConfig(server), new Date('2026-12-14T12:02:00Z'));
      assert.deepEqual(third.map(r => r.uid), [11]);
      assert.equal(third[0].outbound, null, 'unrelated mail has no requester');
    } finally {
      await server.close();
    }
  });
  test('after cursor loss the same mailbox is re-read but Message-ID dedupe prevents double processing', async () => {
    const server = await startFakeImapServer({ messages: [{ uid: 1, raw: rawEmail({ messageId: '<same@x>' }) }] });
    try {
      await pollInbox(imapConfig(server));
      await EmailPollState.destroy({ where: {} });
      const again = await pollInbox(imapConfig(server));
      assert.deepEqual(again.map(r => r.status), [INGEST_STATUS.DUPLICATE]);
      assert.equal(await InboundEmail.count(), 1);
    } finally {
      await server.close();
    }
  });
});

describe('pollInboxIfDue', () => {
  const setImapEnv = server => Object.assign(process.env, {
    IMAP_HOST: '127.0.0.1', IMAP_PORT: String(server.port), IMAP_USER: FAKE_IMAP_USER, IMAP_PASSWORD: FAKE_IMAP_PASSWORD, IMAP_TLS: 'false',
  });

  test('does nothing when IMAP is not configured', async () => {
    delete process.env.IMAP_HOST;
    const stored = [];
    await pollInboxIfDue(r => stored.push(r), 1_000_000_000_000);
    assert.deepEqual(stored, []);
  });
  test('calls onStored for new mail, throttles within the interval, polls again after it', async () => {
    const server = await startFakeImapServer({ messages: [{ uid: 1, raw: rawEmail({ messageId: '<t1@x>' }) }] });
    setImapEnv(server);
    const stored = [];
    const t0 = 2_000_000_000_000;
    try {
      await pollInboxIfDue(r => stored.push(r.record.messageId), t0);
      assert.deepEqual(stored, ['<t1@x>']);

      server.messages.push({ uid: 2, raw: rawEmail({ messageId: '<t2@x>' }) });
      await pollInboxIfDue(r => stored.push(r.record.messageId), t0 + POLL_INTERVAL_MS - 1);
      assert.deepEqual(stored, ['<t1@x>'], 'too soon: must not poll');

      await pollInboxIfDue(r => stored.push(r.record.messageId), t0 + POLL_INTERVAL_MS);
      assert.deepEqual(stored, ['<t1@x>', '<t2@x>']);
    } finally {
      delete process.env.IMAP_HOST;
      await server.close();
    }
  });
  test('a mail-server outage is logged and swallowed (loop must survive), then recovers', async () => {
    const server = await startFakeImapServer({ messages: [{ uid: 1, raw: rawEmail({ messageId: '<o1@x>' }) }] });
    setImapEnv(server);
    const logged = mock.method(console, 'error', () => {});
    const stored = [];
    const t0 = 3_000_000_000_000;
    try {
      process.env.IMAP_PASSWORD = 'wrong';
      await pollInboxIfDue(r => stored.push(r), t0);
      assert.match(logged.mock.calls[0].arguments[0], /\[email\] IMAP connection to 127\.0\.0\.1/);
      process.env.IMAP_PASSWORD = FAKE_IMAP_PASSWORD;
      await pollInboxIfDue(r => stored.push(r), t0 + POLL_INTERVAL_MS);
      assert.equal(stored.length, 1);
    } finally {
      logged.mock.restore();
      delete process.env.IMAP_HOST;
      await server.close();
    }
  });
  test('half-configured IMAP is logged as a config error, not thrown', async () => {
    process.env.IMAP_HOST = 'h';
    delete process.env.IMAP_USER;
    const logged = mock.method(console, 'error', () => {});
    try {
      await pollInboxIfDue(() => {}, 4_000_000_000_000);
      assert.match(logged.mock.calls[0].arguments[0], /IMAP_USER and\/or IMAP_PASSWORD/);
    } finally {
      logged.mock.restore();
      delete process.env.IMAP_HOST;
    }
  });
});

test('sanity: parseRawEmail output feeds ingestEmail directly', async () => {
  const result = await ingestEmail(await parseRawEmail(rawEmail({ messageId: '<direct@x>' })));
  assert.equal(result.status, INGEST_STATUS.STORED);
});
