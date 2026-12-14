// Inbound pipeline: raw/normalized email -> filter -> dedupe -> thread -> persist.
// Shared by the IMAP poller and the HTTP webhook so both behave identically.
import db from './database.js';
import { UniqueConstraintError } from 'sequelize';
import { classifyEmail, parseRawEmail, IGNORE_REASON, EmailParseError } from './email-parse.js';
import { findOutboundForReply, getOwnAddress, EmailConfigError, MS_PER_DAY } from './email.js';
import { getImapConfig, fetchRawMessages, EmailImapError, MAILBOX } from './email-imap.js';

const { InboundEmail, OutboundEmail, EmailPollState } = db;

export const POLL_INTERVAL_MS = 60 * 1000;
export const INITIAL_LOOKBACK_DAYS = 1;

export const INGEST_STATUS = {
  STORED: 'stored',
  IGNORED: 'ignored',
  DUPLICATE: 'duplicate',
  UNPARSEABLE: 'unparseable',
};

// Stores one normalized email unless it is junk, our own, or already seen.
// Returns { status, reason?, record?, outbound? } where outbound is the mail it answers.
export async function ingestEmail(email) {
  const ignoreReason = classifyEmail(email, getOwnAddress());
  if (ignoreReason) return { status: INGEST_STATUS.IGNORED, reason: ignoreReason };

  if (email.messageId) {
    if (await OutboundEmail.findOne({ where: { messageId: email.messageId } })) {
      return { status: INGEST_STATUS.IGNORED, reason: IGNORE_REASON.OWN_COPY };
    }
    if (await InboundEmail.findOne({ where: { messageId: email.messageId } })) {
      return { status: INGEST_STATUS.DUPLICATE };
    }
  }

  const outbound = await findOutboundForReply(email);
  try {
    const record = await InboundEmail.create({
      fromAddress: email.fromAddress,
      fromName: email.fromName,
      subject: email.subject,
      body: email.body,
      receivedAt: email.receivedAt,
      messageId: email.messageId,
      inReplyTo: email.inReplyTo,
      outboundEmailId: outbound?.id ?? null,
    });
    return { status: INGEST_STATUS.STORED, record, outbound };
  } catch (err) {
    // The webhook and the poller can race on the same Message-ID.
    if (err instanceof UniqueConstraintError) return { status: INGEST_STATUS.DUPLICATE };
    throw err;
  }
}

// Parses and ingests fetched messages one by one; one bad message never blocks the rest.
export async function ingestRawMessages(messages) {
  const results = [];
  for (const { uid, raw } of messages) {
    try {
      results.push({ uid, ...(await ingestEmail(await parseRawEmail(raw))) });
    } catch (err) {
      if (!(err instanceof EmailParseError)) throw err;
      results.push({ uid, status: INGEST_STATUS.UNPARSEABLE, reason: err.message });
    }
  }
  return results;
}

// One IMAP round trip. The cursor is saved only after every fetched message was
// handled, so a crash mid-way re-fetches (and Message-ID dedupe absorbs the repeats).
export async function pollInbox(config, now = new Date()) {
  const state = await EmailPollState.findByPk(MAILBOX);
  const sinceDate = new Date(now.getTime() - INITIAL_LOOKBACK_DAYS * MS_PER_DAY);
  const { uidValidity, lastUid, messages } = await fetchRawMessages(config, { cursor: state, sinceDate });
  const results = await ingestRawMessages(messages);
  await EmailPollState.upsert({ mailbox: MAILBOX, uidValidity, lastUid });
  return results;
}

let lastPollAt = 0;
let pollInFlight = false;

// Called from the bot's background loop (every few seconds); polls at most once per
// POLL_INTERVAL_MS. onStored receives each newly stored { record, outbound }.
export async function pollInboxIfDue(onStored, now = Date.now()) {
  if (pollInFlight || now - lastPollAt < POLL_INTERVAL_MS) return;
  pollInFlight = true;
  lastPollAt = now;
  try {
    const config = getImapConfig();
    if (!config) return;
    const results = await pollInbox(config, new Date(now));
    for (const result of results) {
      if (result.status === INGEST_STATUS.STORED) await onStored(result);
      else console.log(`[email] uid ${result.uid}: ${result.status}${result.reason ? ` (${result.reason})` : ''}`);
    }
  } catch (err) {
    if (!(err instanceof EmailImapError || err instanceof EmailConfigError)) throw err;
    console.error(`[email] ${err.message}`);
  } finally {
    pollInFlight = false;
  }
}
