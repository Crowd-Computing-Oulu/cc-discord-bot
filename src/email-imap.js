// IMAP transport only: connects, reads new raw messages read-only (never sets
// \Seen, never deletes), disconnects. Parsing and persistence live elsewhere.
import Imap from 'imap';
import { EmailConfigError } from './email.js';

export const MAILBOX = 'INBOX';
export const IMAP_DEFAULT_PORT = 993;
export const IMAP_CONNECT_TIMEOUT_MS = 15000;
export const IMAP_AUTH_TIMEOUT_MS = 15000;
const FETCH_BODY_WHOLE_MESSAGE = '';

export class EmailImapError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'EmailImapError';
  }
}

// null when IMAP is not configured (polling is simply off); throws when half-configured.
export function getImapConfig(env = process.env) {
  if (!env.IMAP_HOST) return null;
  if (!env.IMAP_USER || !env.IMAP_PASSWORD) {
    throw new EmailConfigError('IMAP_HOST is set but IMAP_USER and/or IMAP_PASSWORD is missing');
  }
  return {
    host: env.IMAP_HOST,
    port: parseInt(env.IMAP_PORT || String(IMAP_DEFAULT_PORT), 10),
    user: env.IMAP_USER,
    password: env.IMAP_PASSWORD,
    tls: env.IMAP_TLS !== 'false',
  };
}

function connect(config) {
  return new Promise((resolve, reject) => {
    const imap = new Imap({
      ...config,
      connTimeout: IMAP_CONNECT_TIMEOUT_MS,
      authTimeout: IMAP_AUTH_TIMEOUT_MS,
      tlsOptions: { servername: config.host },
    });
    imap.once('ready', () => resolve(imap));
    imap.once('error', err => reject(new EmailImapError(`IMAP connection to ${config.host}:${config.port} failed: ${err.message}`, err)));
    imap.connect();
  });
}

const call = (fn) => new Promise((resolve, reject) => fn((err, result) => (err ? reject(err) : resolve(result))));

function readMessages(imap, uids) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const fetch = imap.fetch(uids, { bodies: FETCH_BODY_WHOLE_MESSAGE, markSeen: false });
    fetch.on('message', msg => {
      const chunks = [];
      const entry = { uid: null, raw: null };
      msg.on('body', stream => stream.on('data', c => chunks.push(c)));
      msg.once('attributes', attrs => { entry.uid = attrs.uid; });
      msg.once('end', () => {
        entry.raw = Buffer.concat(chunks);
        messages.push(entry);
      });
    });
    fetch.once('error', err => reject(new EmailImapError(`IMAP fetch failed: ${err.message}`, err)));
    fetch.once('end', () => resolve(messages));
  });
}

// The saved cursor only applies if the server still uses the same UIDVALIDITY;
// otherwise UIDs were renumbered and we fall back to a date-based search (null).
export function resolveAfterUid(cursor, uidValidity) {
  return cursor && Number(cursor.uidValidity) === Number(uidValidity) ? Number(cursor.lastUid) : null;
}

// cursor: { uidValidity, lastUid } from the previous poll, or null for the first poll
// (then everything SINCE sinceDate is fetched; later polls rely on Message-ID dedupe).
// Returns { uidValidity, lastUid, messages: [{ uid, raw }] }. lastUid is the newest UID
// that existed when the mailbox was opened: store it as the next afterUid. Mail arriving
// mid-poll has a higher UID, so it is picked up next time (and deduped by Message-ID if
// it was also fetched now).
export async function fetchRawMessages(config, { cursor = null, sinceDate }) {
  const imap = await connect(config);
  try {
    const box = await call(cb => imap.openBox(MAILBOX, true, cb));
    const afterUid = resolveAfterUid(cursor, box.uidvalidity);
    const criteria = afterUid === null ? [['SINCE', sinceDate]] : [['UID', `${afterUid + 1}:*`]];
    const found = await call(cb => imap.search(criteria, cb));
    // "N:*" always matches the newest message even when its UID is below N.
    const uids = found.filter(uid => afterUid === null || uid > afterUid);
    const messages = uids.length ? await readMessages(imap, uids) : [];
    return { uidValidity: box.uidvalidity, lastUid: box.uidnext - 1, messages: messages.sort((a, b) => a.uid - b.uid) };
  } catch (err) {
    throw err instanceof EmailImapError ? err : new EmailImapError(`IMAP poll failed: ${err.message}`, err);
  } finally {
    imap.end();
  }
}
