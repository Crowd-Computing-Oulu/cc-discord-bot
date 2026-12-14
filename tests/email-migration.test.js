// Regression: sync({ alter: true }) must upgrade a pre-existing InboundEmails table.
// SQLite cannot ADD a UNIQUE column, which crashed startup when messageId was declared unique inline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sqlite3 from 'sqlite3';

const LEGACY_SCHEMA = `CREATE TABLE InboundEmails (
  id INTEGER PRIMARY KEY AUTOINCREMENT, fromAddress VARCHAR(255) NOT NULL, fromName VARCHAR(255),
  subject VARCHAR(255) NOT NULL, body TEXT NOT NULL, receivedAt DATETIME NOT NULL,
  read TINYINT(1) DEFAULT 0, processed TINYINT(1) DEFAULT 0, createdAt DATETIME NOT NULL, updatedAt DATETIME NOT NULL)`;
const LEGACY_ROW = `INSERT INTO InboundEmails (fromAddress, subject, body, receivedAt, createdAt, updatedAt)
  VALUES ('old@example.org', 'legacy', 'kept', '2026-01-01 00:00:00', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`;

const exec = (conn, sql) => new Promise((resolve, reject) => conn.exec(sql, err => (err ? reject(err) : resolve())));

test('legacy InboundEmails table is upgraded in place, old rows survive, Message-ID uniqueness is enforced', async () => {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sissy-migrate-')), 'legacy.sqlite');
  const conn = new sqlite3.Database(dbPath);
  await exec(conn, `${LEGACY_SCHEMA}; ${LEGACY_ROW};`);
  await new Promise(resolve => conn.close(resolve));

  process.env.DB_PATH = dbPath;
  const { default: db } = await import('../src/database.js');
  await db.initialize();

  const rows = await db.InboundEmail.findAll();
  console.log('rows after migration:', rows.map(r => r.toJSON()));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].body, 'kept');
  assert.equal(rows[0].messageId, null);

  const fields = { fromAddress: 'a@x.org', subject: 's', body: 'b', receivedAt: new Date(), messageId: '<dup@x>' };
  await db.InboundEmail.create(fields);
  await assert.rejects(() => db.InboundEmail.create(fields), err => err.name === 'SequelizeUniqueConstraintError');
  await db.InboundEmail.create({ ...fields, messageId: null });
  await db.InboundEmail.create({ ...fields, messageId: null });
  assert.equal(await db.InboundEmail.count(), 4, 'NULL Message-IDs (webhook mail) never collide');

  await db.initialize();
  assert.equal(await db.InboundEmail.count(), 4, 'a second startup is a no-op');
});
