// Shared test fixtures: temp SQLite DB and hand-built RFC 822 messages.
import fs from 'fs';
import os from 'os';
import path from 'path';

export const OWN_ADDRESS = 'sissy@cc.szab.eu';
export const OWN_FROM_HEADER = 'Sissy Test <sissy@cc.szab.eu>';
export const REQUESTER_USER_ID = '111111111111111111';
export const REQUESTER_CHANNEL_ID = '222222222222222222';

// Must run before database.js is imported (it reads DB_PATH at import time).
export async function setupTestDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sissy-email-test-'));
  process.env.DB_PATH = path.join(dir, 'test.sqlite');
  process.env.RESEND_FROM = OWN_FROM_HEADER;
  process.env.RESEND_APIKEY = 're_test_key';
  const { default: db } = await import('../../src/database.js');
  await db.initialize();
  return db;
}

// Builds a raw RFC 822 string. extraHeaders: { 'Auto-Submitted': 'auto-replied', ... }
export function rawEmail({
  from = 'Alice Researcher <alice@example.org>',
  to = OWN_ADDRESS,
  subject = 'Hello',
  messageId = '<m1@example.org>',
  inReplyTo,
  references,
  body = 'Plain body text.',
  html,
  contentType,
  extraHeaders = {},
} = {}) {
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: Mon, 14 Dec 2026 12:00:00 +0200`,
    'MIME-Version: 1.0',
  ];
  if (messageId) headers.push(`Message-ID: ${messageId}`);
  if (inReplyTo) headers.push(`In-Reply-To: ${inReplyTo}`);
  if (references) headers.push(`References: ${references}`);
  for (const [name, value] of Object.entries(extraHeaders)) headers.push(`${name}: ${value}`);
  headers.push(`Content-Type: ${contentType ?? (html ? 'text/html' : 'text/plain')}; charset=utf-8`);
  return `${headers.join('\r\n')}\r\n\r\n${html ?? body}\r\n`;
}
