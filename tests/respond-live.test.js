// Live end-to-end check of the real respondTo() tool loop against OpenRouter.
// Needs OPENROUTER_APIKEY (run: node --env-file=.env --test test/). Uses a throwaway
// SQLite file so the bot's real database is never touched. Only tools that need no
// Discord client (memory_*) are exercised.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const HAS_KEY = Boolean(process.env.OPENROUTER_APIKEY);
const TEST_CHANNEL_ID = 'test-channel-live';
const TEST_USER_ID = 'test-user-live';
const TEST_USERNAME = 'tester';
const TOOL_LOG_PREFIX = '[tool] ';
const TOOL_ERROR_LOG_PREFIX = '[tool error] ';
const LIVE_TEST_TIMEOUT_MS = 120000;
const MEMORY_SECRET = 'violet-walrus-4721';
// Publicly fetchable image (Wikimedia rejects provider fetchers with HTTP 400).
const TEST_IMAGE_URL = 'https://www.google.com/images/branding/googlelogo/2x/googlelogo_color_272x92dp.png';
const TEST_IMAGE_EXPECTED_WORD = /google/i;

let respondTo;
let tempDir;

before(async () => {
  if (!HAS_KEY) return;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sissy-live-'));
  process.env.DB_PATH = path.join(tempDir, 'test.sqlite');
  const db = (await import('../src/database.js')).default;
  await db.initialize();
  ({ respondTo } = await import('../src/ai.js'));
});

after(() => {
  if (tempDir) console.log(`throwaway DB kept at ${tempDir}`);
});

// Runs respondTo while recording which tools the loop executed and which errored.
async function respondAndCollectToolCalls(params) {
  const toolsCalled = [];
  const toolErrors = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => {
    originalLog(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(TOOL_LOG_PREFIX)) {
      toolsCalled.push(args[0].slice(TOOL_LOG_PREFIX.length));
    }
  };
  console.error = (...args) => {
    originalError(...args);
    if (typeof args[0] === 'string' && args[0].startsWith(TOOL_ERROR_LOG_PREFIX)) toolErrors.push(args.join(' '));
  };
  try {
    const reply = await respondTo(params);
    return { reply, toolsCalled, toolErrors };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

test('respondTo: dependent tool calls (memory_write then memory_read) round-trip through Gemini', { skip: !HAS_KEY, timeout: LIVE_TEST_TIMEOUT_MS }, async () => {
  const { reply, toolsCalled, toolErrors } = await respondAndCollectToolCalls({
    channelId: TEST_CHANNEL_ID,
    userId: TEST_USER_ID,
    username: TEST_USERNAME,
    input: `sissy use memory_write to store key "live_test_secret" with value "${MEMORY_SECRET}", then use memory_read on that key and tell me exactly what it returned`,
    isDM: true,
  });
  console.log('tools called:', toolsCalled, '| tool errors:', toolErrors, '| reply:', JSON.stringify(reply));

  assert.ok(toolsCalled.includes('memory_write'), `expected memory_write, got [${toolsCalled}]`);
  assert.ok(toolsCalled.includes('memory_read'), `expected memory_read, got [${toolsCalled}]`);
  assert.deepEqual(toolErrors, [], 'no tool may fail');
  assert.ok(reply && reply.includes(MEMORY_SECRET), `reply must quote the value that came back from the tool, got: ${reply}`);
});

test('respondTo: image URL input is understood by the model', { skip: !HAS_KEY, timeout: LIVE_TEST_TIMEOUT_MS }, async () => {
  const reply = await respondTo({
    channelId: `${TEST_CHANNEL_ID}-image`,
    userId: TEST_USER_ID,
    username: TEST_USERNAME,
    input: 'sissy what company logo is in the attached picture? one short sentence',
    imageUrls: [TEST_IMAGE_URL],
    isDM: true,
  });
  console.log('image reply:', JSON.stringify(reply));
  assert.match(reply || '', TEST_IMAGE_EXPECTED_WORD, 'model must recognise the logo from the image');
});
