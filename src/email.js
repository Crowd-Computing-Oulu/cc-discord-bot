// Outbound email (Resend API), outbound bookkeeping, reply threading and the
// inbox read model used by the LLM tools. Inbound transport lives in
// email-imap.js / email-inbox.js; pure parsing lives in email-parse.js.
import axios from 'axios';
import crypto from 'crypto';
import db from './database.js';
import { parseAddress, normalizeSubject, replySubject, wrapUntrusted } from './email-parse.js';

const { InboundEmail, OutboundEmail, Op } = db;

export const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
export const DEFAULT_FROM = 'Sissy <sissy@cc.szab.eu>';
export const SEND_TIMEOUT_MS = 15000;
export const HTTP_UNAUTHORIZED = 401;
export const HTTP_FORBIDDEN = 403;
export const HTTP_UNPROCESSABLE = 422;
export const THREAD_FALLBACK_WINDOW_DAYS = 30;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const INBOX_DEFAULT_LIMIT = 10;
export const INBOX_MAX_LIMIT = 50;
const MESSAGE_ID_RANDOM_BYTES = 8;

export class EmailConfigError extends Error {
  constructor(message) { super(message); this.name = 'EmailConfigError'; }
}
export class EmailValidationError extends Error {
  constructor(message) { super(message); this.name = 'EmailValidationError'; }
}
export class EmailSendError extends Error {
  constructor(message, { status = null, cause } = {}) {
    super(message, { cause });
    this.name = 'EmailSendError';
    this.status = status;
  }
}

// Read lazily so tests / late dotenv loading see the current environment.
export function getFromHeader() {
  return process.env.RESEND_FROM || DEFAULT_FROM;
}

export function getOwnAddress() {
  const parsed = parseAddress(getFromHeader());
  if (!parsed) throw new EmailConfigError(`RESEND_FROM "${getFromHeader()}" has no valid email address`);
  return parsed.address;
}

export function buildMessageId(ownAddress, now = new Date(), randomHex = crypto.randomBytes(MESSAGE_ID_RANDOM_BYTES).toString('hex')) {
  const domain = ownAddress.split('@')[1];
  return `<${now.getTime().toString(36)}.${randomHex}@${domain}>`;
}

// Turns a Resend HTTP failure into a message that says what to fix.
export function describeSendFailure(status, providerMessage) {
  if (status === HTTP_UNAUTHORIZED) return `Resend rejected the API key (401: ${providerMessage}). RESEND_APIKEY is invalid or revoked; create a new key in the Resend dashboard.`;
  if (status === HTTP_FORBIDDEN) return `Resend refused the request (403: ${providerMessage}). The sending domain is probably not verified for ${getFromHeader()}.`;
  if (status === HTTP_UNPROCESSABLE) return `Resend rejected the email contents (422: ${providerMessage}).`;
  return `Resend send failed${status ? ` (${status})` : ''}: ${providerMessage}`;
}

export function buildSendPayload({ from, to, subject, html, text, attachments, messageId, inReplyTo, references }) {
  const headers = { 'Message-ID': messageId };
  if (inReplyTo) headers['In-Reply-To'] = inReplyTo;
  if (references?.length) headers.References = references.join(' ');
  const payload = { from, to, subject, headers };
  if (html) payload.html = html;
  if (text) payload.text = text;
  if (attachments) payload.attachments = attachments;
  return payload;
}

// Sends one email and records it so replies can be routed back to userId/channelId.
export async function sendEmail({ to, subject, html, text, attachments, inReplyTo, references, userId = null, channelId = null }) {
  const apiKey = process.env.RESEND_APIKEY;
  if (!apiKey) throw new EmailConfigError('RESEND_APIKEY is not set');
  const recipient = parseAddress(to);
  if (!recipient) throw new EmailValidationError(`"${to}" is not a valid email address`);
  if (!subject?.trim()) throw new EmailValidationError('Email subject is empty');
  if (!html && !text) throw new EmailValidationError('Email body is empty');

  const messageId = buildMessageId(getOwnAddress());
  const payload = buildSendPayload({ from: getFromHeader(), to: recipient.address, subject, html, text, attachments, messageId, inReplyTo, references });
  let providerId;
  try {
    const res = await axios.post(RESEND_EMAILS_URL, payload, {
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      timeout: SEND_TIMEOUT_MS,
    });
    providerId = res.data.id;
  } catch (err) {
    const status = err.response?.status ?? null;
    const providerMessage = err.response?.data?.message ?? err.message;
    throw new EmailSendError(describeSendFailure(status, providerMessage), { status, cause: err });
  }
  const outbound = await OutboundEmail.create({ messageId, toAddress: recipient.address, subject, userId, channelId, sentAt: new Date() });
  return { id: providerId, messageId, outboundId: outbound.id, to: recipient.address, subject };
}

// Finds the outbound mail an incoming email answers: Message-ID headers first
// (In-Reply-To, then References newest-first), then same sender + same subject
// within the fallback window for relays that rewrite Message-IDs.
export async function findOutboundForReply({ inReplyTo, references = [], fromAddress, subject, receivedAt = new Date() }) {
  const candidateIds = [inReplyTo, ...[...references].reverse()].filter(Boolean);
  if (candidateIds.length) {
    const rows = await OutboundEmail.findAll({ where: { messageId: { [Op.in]: candidateIds } } });
    for (const id of candidateIds) {
      const hit = rows.find(r => r.messageId === id);
      if (hit) return hit;
    }
  }
  const since = new Date(receivedAt.getTime() - THREAD_FALLBACK_WINDOW_DAYS * MS_PER_DAY);
  const recent = await OutboundEmail.findAll({
    where: { toAddress: fromAddress, sentAt: { [Op.gte]: since, [Op.lte]: receivedAt } },
    order: [['sentAt', 'DESC']],
  });
  const wanted = normalizeSubject(subject);
  return recent.find(r => normalizeSubject(r.subject) === wanted) ?? null;
}

// Replies to a stored inbound email, keeping the thread headers intact.
export async function replyToEmail({ emailId, text, userId = null, channelId = null }) {
  const inbound = await InboundEmail.findByPk(emailId);
  if (!inbound) throw new EmailValidationError(`No inbound email with id ${emailId}`);
  const original = inbound.outboundEmailId ? await OutboundEmail.findByPk(inbound.outboundEmailId) : null;
  const references = [original?.messageId, inbound.messageId].filter(Boolean);
  return sendEmail({
    to: inbound.fromAddress,
    subject: replySubject(inbound.subject),
    text,
    inReplyTo: inbound.messageId ?? undefined,
    references,
    userId,
    channelId,
  });
}

// Recent inbound emails for the LLM. Bodies are fenced as untrusted data.
export async function listInbox({ limit = INBOX_DEFAULT_LIMIT, unreadOnly = false, markRead = true } = {}) {
  const emails = await InboundEmail.findAll({
    where: unreadOnly ? { read: false } : {},
    order: [['receivedAt', 'DESC']],
    limit: Math.min(limit, INBOX_MAX_LIMIT),
  });
  if (markRead && emails.length > 0) {
    await InboundEmail.update({ read: true }, { where: { id: emails.map(e => e.id) } });
  }
  return {
    count: emails.length,
    emails: emails.map(e => ({
      id: e.id,
      from: e.fromName ? `${e.fromName} <${e.fromAddress}>` : e.fromAddress,
      subject: e.subject,
      body: wrapUntrusted(e.body),
      receivedAt: e.receivedAt,
      read: e.read,
      isReplyToOurEmail: Boolean(e.outboundEmailId),
    })),
  };
}
