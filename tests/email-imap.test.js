import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDb, rawEmail } from './helpers/email-fixtures.js';
import { startFakeImapServer, FAKE_IMAP_USER, FAKE_IMAP_PASSWORD } from './helpers/fake-imap-server.js';

await setupTestDb();
const { getImapConfig, fetchRawMessages, resolveAfterUid, EmailImapError, IMAP_DEFAULT_PORT } = await import('../src/email-imap.js');
const { EmailConfigError } = await import('../src/email.js');

const SINCE = new Date('2026-12-13T00:00:00Z');
const message = (uid, subject) => ({ uid, raw: rawEmail({ subject, messageId: `<uid${uid}@example.org>` }) });
const configFor = (server, overrides = {}) => ({ host: '127.0.0.1', port: server.port, user: FAKE_IMAP_USER, password: FAKE_IMAP_PASSWORD, tls: false, ...overrides });

describe('getImapConfig', () => {
  test('returns null when IMAP_HOST is unset (polling disabled)', () => {
    assert.equal(getImapConfig({}), null);
    assert.equal(getImapConfig({ IMAP_HOST: '' }), null);
  });
  test('applies defaults: port 993, TLS on', () => {
    const config = getImapConfig({ IMAP_HOST: 'imap.example.org', IMAP_USER: 'u', IMAP_PASSWORD: 'p' });
    console.log('config (password omitted):', { ...config, password: '***' });
    assert.equal(config.port, IMAP_DEFAULT_PORT);
    assert.equal(config.tls, true);
  });
  test('honours explicit port and IMAP_TLS=false', () => {
    const config = getImapConfig({ IMAP_HOST: 'h', IMAP_PORT: '143', IMAP_USER: 'u', IMAP_PASSWORD: 'p', IMAP_TLS: 'false' });
    assert.equal(config.port, 143);
    assert.equal(config.tls, false);
  });
  test('host without credentials is a loud EmailConfigError, not silent no-op', () => {
    assert.throws(() => getImapConfig({ IMAP_HOST: 'h', IMAP_USER: 'u' }), EmailConfigError);
  });
});

describe('resolveAfterUid', () => {
  test('uses the saved cursor when UIDVALIDITY matches (numbers or strings)', () => {
    assert.equal(resolveAfterUid({ uidValidity: '777', lastUid: '41' }, 777), 41);
  });
  test('discards the cursor when UIDVALIDITY changed (UIDs renumbered)', () => {
    assert.equal(resolveAfterUid({ uidValidity: 1, lastUid: 41 }, 2), null);
  });
  test('null cursor means first poll', () => {
    assert.equal(resolveAfterUid(null, 777), null);
  });
});

describe('fetchRawMessages against a real IMAP wire protocol', () => {
  test('first poll (no cursor) fetches mail SINCE the lookback date, read-only', async () => {
    const server = await startFakeImapServer({ messages: [message(1, 'first'), message(2, 'second')] });
    try {
      const result = await fetchRawMessages(configFor(server), { cursor: null, sinceDate: SINCE });
      console.log('commands:', server.commands);
      console.log('result:', { uidValidity: result.uidValidity, lastUid: result.lastUid, uids: result.messages.map(m => m.uid) });
      assert.deepEqual(result.messages.map(m => m.uid), [1, 2]);
      assert.equal(result.uidValidity, 777);
      assert.equal(result.lastUid, 2);
      assert.match(result.messages[0].raw.toString(), /Subject: first/);
      assert.ok(server.commands.some(c => /EXAMINE "?INBOX"?/i.test(c)), 'mailbox must be opened with EXAMINE (read-only)');
      assert.ok(!server.commands.some(c => /\b(SELECT|STORE|EXPUNGE|DELETE|APPEND|COPY)\b/i.test(c)), 'no mutating commands');
      assert.ok(server.commands.some(c => /BODY\.PEEK\[\]/i.test(c)), 'bodies fetched with PEEK so \\Seen is untouched');
    } finally {
      await server.close();
    }
  });
  test('later polls fetch only UIDs after the cursor, even though "N:*" echoes the newest old message', async () => {
    const server = await startFakeImapServer({ messages: [message(1, 'a'), message(2, 'b')] });
    try {
      const result = await fetchRawMessages(configFor(server), { cursor: { uidValidity: 777, lastUid: 2 }, sinceDate: SINCE });
      console.log('commands:', server.commands.filter(c => /UID/.test(c)));
      assert.deepEqual(result.messages, [], 'UID 2 is <= cursor and must be filtered out');
      assert.equal(result.lastUid, 2);
    } finally {
      await server.close();
    }
  });
  test('picks up only the new message when one arrives after the cursor', async () => {
    const server = await startFakeImapServer({ messages: [message(1, 'a'), message(2, 'b'), message(3, 'new one')] });
    try {
      const result = await fetchRawMessages(configFor(server), { cursor: { uidValidity: 777, lastUid: 2 }, sinceDate: SINCE });
      assert.deepEqual(result.messages.map(m => m.uid), [3]);
      assert.equal(result.lastUid, 3);
    } finally {
      await server.close();
    }
  });
  test('a changed UIDVALIDITY ignores the cursor and re-reads by date', async () => {
    const server = await startFakeImapServer({ messages: [message(1, 'a'), message(2, 'b')], uidValidity: 999 });
    try {
      const result = await fetchRawMessages(configFor(server), { cursor: { uidValidity: 777, lastUid: 2 }, sinceDate: SINCE });
      assert.deepEqual(result.messages.map(m => m.uid), [1, 2]);
      assert.equal(result.uidValidity, 999);
    } finally {
      await server.close();
    }
  });
  test('bad credentials raise EmailImapError naming the host', async () => {
    const server = await startFakeImapServer({ messages: [] });
    try {
      await assert.rejects(() => fetchRawMessages(configFor(server, { password: 'wrong' }), { sinceDate: SINCE }), err => {
        console.log(`${err.name}: ${err.message}`);
        return err instanceof EmailImapError && /127\.0\.0\.1/.test(err.message);
      });
    } finally {
      await server.close();
    }
  });
  test('connection refused raises EmailImapError', async () => {
    const server = await startFakeImapServer({ messages: [] });
    const config = configFor(server);
    await server.close();
    await assert.rejects(() => fetchRawMessages(config, { sinceDate: SINCE }), EmailImapError);
  });
});
