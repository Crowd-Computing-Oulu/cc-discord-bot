import { test, describe, beforeEach, afterEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import { DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';

// images.js reads IMAGES_DIR at import time, so point it at a temp dir first.
const TEST_IMAGES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sissy-images-'));
process.env.IMAGES_DIR = TEST_IMAGES_DIR;
after(() => fs.rmSync(TEST_IMAGES_DIR, { recursive: true, force: true }));

const images = await import('../src/images.js');
const { default: db } = await import('../src/database.js');
const { toolDefinitions } = await import('../src/tools.js');

const {
  IMAGE_MODEL_FAST, IMAGE_MODEL_QUALITY, IMAGE_QUALITY_FAST, IMAGE_QUALITY_HIGH, IMAGE_QUALITY_DEFAULT,
  IMAGE_TIERS, IMAGE_ERROR, IMAGE_UPLOAD_LIMIT_BYTES, ImageGenerationError,
  resolveImageTier, buildImageRequest, extractImage, requestImage, imageExtension, saveImage,
  deliverImage, toolGenerateImage, toolSendImage, toolListImages,
} = images;

const TEST_HEADERS = { Authorization: 'Bearer test-key' };
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const TEST_PROMPT = 'a robot reading a paper in a Finnish sauna';
const TEST_COST_USD = 0.0336;

const imageCompletion = (overrides = {}) => ({
  choices: [{ finish_reason: 'stop', native_finish_reason: 'STOP', message: { role: 'assistant', content: null, images: [{ type: 'image_url', image_url: { url: PNG_DATA_URL } }] } }],
  usage: { cost: TEST_COST_USD },
  ...overrides,
});

const axiosFailure = ({ status, code, data } = {}) => Object.assign(new Error(`axios fail ${status ?? code}`), {
  code, response: status ? { status, data } : undefined,
});

const discordError = (code) => new DiscordAPIError({ code, message: `discord ${code}` }, code, 403, 'POST', '/x', {});

// Minimal Discord client double that records exactly what would go over the wire.
function fakeDiscord({ channelSendError, userSendError, channelSendable = true } = {}) {
  const sent = { channel: [], user: [] };
  const client = {
    channels: {
      fetch: async (id) => {
        if (id === 'missing') throw discordError(RESTJSONErrorCodes.UnknownChannel);
        return {
          id,
          isSendable: () => channelSendable,
          send: async (payload) => { if (channelSendError) throw channelSendError; sent.channel.push(payload); },
        };
      },
    },
    users: {
      fetch: async (id) => ({
        id,
        send: async (payload) => { if (userSendError) throw userSendError; sent.user.push(payload); },
      }),
    },
  };
  return { client, sent };
}

function assertEmbedPayload(payload, filename, prompt) {
  assert.equal(payload.files.length, 1, 'exactly one attachment');
  assert.equal(payload.files[0].name, filename, 'attachment name');
  assert.ok(Buffer.isBuffer(payload.files[0].attachment), 'attachment holds raw bytes');
  assert.equal(payload.embeds.length, 1, 'exactly one embed');
  const embed = payload.embeds[0].toJSON();
  assert.equal(embed.image.url, `attachment://${filename}`, 'embed references the attachment');
  assert.equal(embed.footer.text, prompt, 'embed footer carries the prompt');
}

describe('resolveImageTier / tier selection', () => {
  test('defaults to the named default tier (fast)', () => {
    assert.equal(IMAGE_QUALITY_DEFAULT, IMAGE_QUALITY_FAST);
    const tier = resolveImageTier();
    assert.equal(tier.quality, IMAGE_QUALITY_FAST);
    assert.equal(tier.model, IMAGE_MODEL_FAST);
  });

  test('"high" selects the quality model', () => {
    const tier = resolveImageTier(IMAGE_QUALITY_HIGH);
    assert.equal(tier.model, IMAGE_MODEL_QUALITY);
  });

  test('fast and high use different models, and high gets the longer timeout', () => {
    assert.notEqual(IMAGE_MODEL_FAST, IMAGE_MODEL_QUALITY);
    assert.ok(IMAGE_TIERS[IMAGE_QUALITY_HIGH].timeoutMs > IMAGE_TIERS[IMAGE_QUALITY_FAST].timeoutMs);
  });

  test('unknown quality throws a specific INVALID_QUALITY error listing valid tiers', () => {
    assert.throws(() => resolveImageTier('ultra'), (e) => {
      assert.ok(e instanceof ImageGenerationError);
      assert.equal(e.code, IMAGE_ERROR.INVALID_QUALITY);
      assert.match(e.message, /fast, high/);
      return true;
    });
  });

  test('generate_image tool definition exposes the quality enum from the tier table', () => {
    const def = toolDefinitions.find(t => t.function.name === 'generate_image').function;
    assert.deepEqual(def.parameters.properties.quality.enum, Object.keys(IMAGE_TIERS));
    assert.match(def.description, /fast.*memes/s, 'tells the model when to use fast');
    assert.match(def.description, /high.*posters/s, 'tells the model when to use high');
    assert.ok(!def.parameters.required.includes('quality'), 'quality stays optional');
  });
});

describe('buildImageRequest', () => {
  test('declares image+text modalities, model and prompt', () => {
    const body = buildImageRequest(TEST_PROMPT, resolveImageTier(IMAGE_QUALITY_HIGH));
    assert.deepEqual(body, {
      model: IMAGE_MODEL_QUALITY,
      modalities: ['image', 'text'],
      messages: [{ role: 'user', content: TEST_PROMPT }],
    });
  });
});

describe('extractImage', () => {
  test('decodes message.images data URL and reports cost', () => {
    const out = extractImage(imageCompletion());
    assert.equal(out.mimeType, 'image/png');
    assert.deepEqual(out.buffer, PNG_BYTES);
    assert.equal(out.costUsd, TEST_COST_USD);
  });

  test('accepts the legacy content-array image_url shape', () => {
    const data = { choices: [{ message: { content: [{ type: 'text', text: 'here' }, { type: 'image_url', image_url: { url: PNG_DATA_URL } }] } }] };
    assert.deepEqual(extractImage(data).buffer, PNG_BYTES);
  });

  test('keeps the real mime type (jpeg) from the data URL', () => {
    const data = imageCompletion();
    data.choices[0].message.images[0].image_url.url = `data:image/jpeg;base64,${PNG_BYTES.toString('base64')}`;
    assert.equal(extractImage(data).mimeType, 'image/jpeg');
  });

  test('message.refusal becomes a CONTENT_FILTER error carrying the refusal text', () => {
    const data = { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'I cannot draw that.' } }] };
    assert.throws(() => extractImage(data), (e) => e.code === IMAGE_ERROR.CONTENT_FILTER && /cannot draw that/.test(e.message));
  });

  for (const reason of ['content_filter', 'IMAGE_SAFETY', 'PROHIBITED_CONTENT']) {
    test(`finish reason ${reason} becomes CONTENT_FILTER`, () => {
      const data = { choices: [{ finish_reason: 'stop', native_finish_reason: reason, message: { content: '' } }] };
      assert.throws(() => extractImage(data), (e) => e.code === IMAGE_ERROR.CONTENT_FILTER);
    });
  }

  test('text-only answer becomes NO_IMAGE and includes what the model said', () => {
    const data = { choices: [{ finish_reason: 'stop', native_finish_reason: 'STOP', message: { content: 'Sorry, describe it more.' } }] };
    assert.throws(() => extractImage(data), (e) => e.code === IMAGE_ERROR.NO_IMAGE && /describe it more/.test(e.message));
  });

  test('empty choices becomes NO_IMAGE', () => {
    assert.throws(() => extractImage({ choices: [] }), (e) => e.code === IMAGE_ERROR.NO_IMAGE);
  });

  test('HTTP 200 body carrying an error object becomes API_ERROR', () => {
    assert.throws(() => extractImage({ error: { code: 502, message: 'upstream down' } }), (e) => e.code === IMAGE_ERROR.API_ERROR && /upstream down/.test(e.message));
  });
});

describe('requestImage', () => {
  let post;
  beforeEach(() => { post = mock.method(axios, 'post'); });
  afterEach(() => mock.restoreAll());

  test('posts the tier model with its own timeout and the supplied headers', async () => {
    post.mock.mockImplementation(async () => ({ data: imageCompletion() }));
    const tier = resolveImageTier(IMAGE_QUALITY_HIGH);
    const out = await requestImage(TEST_PROMPT, tier, TEST_HEADERS);
    const [url, body, config] = post.mock.calls[0].arguments;
    assert.match(url, /openrouter\.ai\/api\/v1\/chat\/completions$/);
    assert.equal(body.model, IMAGE_MODEL_QUALITY);
    assert.deepEqual(body.modalities, ['image', 'text']);
    assert.equal(config.timeout, tier.timeoutMs);
    assert.equal(config.headers, TEST_HEADERS);
    assert.deepEqual(out.buffer, PNG_BYTES);
  });

  const failures = [
    ['ECONNABORTED timeout', { code: 'ECONNABORTED' }, IMAGE_ERROR.TIMEOUT],
    ['HTTP 402', { status: 402, data: { error: 'no credits' } }, IMAGE_ERROR.INSUFFICIENT_CREDITS],
    ['HTTP 429', { status: 429, data: { error: 'slow down' } }, IMAGE_ERROR.RATE_LIMITED],
    ['HTTP 403 moderation', { status: 403, data: { error: { message: 'flagged' } } }, IMAGE_ERROR.INPUT_FLAGGED],
    ['HTTP 500', { status: 500, data: { error: 'boom' } }, IMAGE_ERROR.API_ERROR],
    ['network failure', {}, IMAGE_ERROR.API_ERROR],
  ];
  for (const [label, failure, expectedCode] of failures) {
    test(`${label} maps to ${expectedCode}`, async () => {
      post.mock.mockImplementation(async () => { throw axiosFailure(failure); });
      await assert.rejects(requestImage(TEST_PROMPT, resolveImageTier(), TEST_HEADERS), (e) => {
        assert.ok(e instanceof ImageGenerationError, `got ${e.constructor.name}: ${e.message}`);
        assert.equal(e.code, expectedCode);
        return true;
      });
    });
  }
});

describe('saveImage / imageExtension', () => {
  test('extension follows mime type with png fallback', () => {
    assert.equal(imageExtension('image/jpeg'), 'jpeg');
    assert.equal(imageExtension('image/webp'), 'webp');
    assert.equal(imageExtension('weird'), 'png');
  });

  test('writes the exact bytes into the images dir', () => {
    const filePath = saveImage(PNG_BYTES, 'image/png');
    assert.equal(path.dirname(filePath), TEST_IMAGES_DIR);
    assert.match(path.basename(filePath), /^\d+\.png$/);
    assert.deepEqual(fs.readFileSync(filePath), PNG_BYTES);
  });
});

describe('deliverImage', () => {
  const image = { buffer: PNG_BYTES, filename: 'sissy-test.png', prompt: TEST_PROMPT };

  test('channel: sends one embed + attachment', async () => {
    const { client, sent } = fakeDiscord();
    const out = await deliverImage(client, { channel_id: 'chan1' }, image);
    assert.deepEqual(out, { sent_to_channel: true, sent_to_user: false, delivery_errors: [] });
    assert.equal(sent.channel.length, 1);
    assertEmbedPayload(sent.channel[0], image.filename, TEST_PROMPT);
  });

  test('DM: sends the same payload shape to the user', async () => {
    const { client, sent } = fakeDiscord();
    const out = await deliverImage(client, { user_id: 'user1' }, image);
    assert.deepEqual(out, { sent_to_channel: false, sent_to_user: true, delivery_errors: [] });
    assertEmbedPayload(sent.user[0], image.filename, TEST_PROMPT);
  });

  test('channel and DM together both receive it', async () => {
    const { client, sent } = fakeDiscord();
    const out = await deliverImage(client, { channel_id: 'chan1', user_id: 'user1' }, image);
    assert.ok(out.sent_to_channel && out.sent_to_user);
    assert.equal(sent.channel.length + sent.user.length, 2);
  });

  test('no targets sends nothing and reports no errors', async () => {
    const { client, sent } = fakeDiscord();
    const out = await deliverImage(client, {}, image);
    assert.deepEqual(out, { sent_to_channel: false, sent_to_user: false, delivery_errors: [] });
    assert.equal(sent.channel.length + sent.user.length, 0);
  });

  test('very long prompt is cut to the embed footer limit', async () => {
    const { client, sent } = fakeDiscord();
    await deliverImage(client, { channel_id: 'c' }, { ...image, prompt: 'x'.repeat(5000) });
    assert.equal(sent.channel[0].embeds[0].toJSON().footer.text.length, 2048);
  });

  test('over the upload limit: nothing is sent, error explains why', async () => {
    const { client, sent } = fakeDiscord();
    const huge = Buffer.alloc(IMAGE_UPLOAD_LIMIT_BYTES + 1);
    const out = await deliverImage(client, { channel_id: 'c', user_id: 'u' }, { ...image, buffer: huge });
    assert.equal(sent.channel.length + sent.user.length, 0);
    assert.match(out.delivery_errors[0], /upload limit/);
  });

  test('unknown channel is reported, not thrown', async () => {
    const { client } = fakeDiscord();
    const out = await deliverImage(client, { channel_id: 'missing' }, image);
    assert.equal(out.sent_to_channel, false);
    assert.match(out.delivery_errors[0], /channel missing: channel not found/);
  });

  test('non-text channel is reported', async () => {
    const { client } = fakeDiscord({ channelSendable: false });
    const out = await deliverImage(client, { channel_id: 'voice' }, image);
    assert.match(out.delivery_errors[0], /not a text channel/);
  });

  test('missing Attach Files permission is reported', async () => {
    const { client } = fakeDiscord({ channelSendError: discordError(RESTJSONErrorCodes.MissingPermissions) });
    const out = await deliverImage(client, { channel_id: 'c' }, image);
    assert.match(out.delivery_errors[0], /lacks permission/);
  });

  test('user with DMs closed is reported while the channel still succeeds', async () => {
    const { client, sent } = fakeDiscord({ userSendError: discordError(RESTJSONErrorCodes.CannotSendMessagesToThisUser) });
    const out = await deliverImage(client, { channel_id: 'c', user_id: 'u' }, image);
    assert.equal(out.sent_to_channel, true);
    assert.equal(out.sent_to_user, false);
    assert.match(out.delivery_errors[0], /user u: user has DMs closed/);
    assert.equal(sent.channel.length, 1);
  });

  test('unexpected errors propagate instead of being swallowed', async () => {
    const { client } = fakeDiscord({ channelSendError: new TypeError('bug') });
    await assert.rejects(deliverImage(client, { channel_id: 'c' }, image), TypeError);
  });
});

describe('toolGenerateImage (axios + db mocked, real file save and delivery payload)', () => {
  const RECORD_ID = 42;
  let post; let create;
  beforeEach(() => {
    post = mock.method(axios, 'post', async () => ({ data: imageCompletion() }));
    create = mock.method(db.GeneratedImage, 'create', async (row) => ({ id: RECORD_ID, ...row }));
  });
  afterEach(() => mock.restoreAll());

  for (const [quality, model] of [[undefined, IMAGE_MODEL_FAST], [IMAGE_QUALITY_FAST, IMAGE_MODEL_FAST], [IMAGE_QUALITY_HIGH, IMAGE_MODEL_QUALITY]]) {
    test(`quality=${quality} calls ${model}, saves, records and posts to channel`, async () => {
      const { client, sent } = fakeDiscord();
      const out = await toolGenerateImage({ prompt: TEST_PROMPT, channel_id: 'chan1', quality }, client, TEST_HEADERS);
      assert.equal(post.mock.calls[0].arguments[1].model, model);
      assert.equal(out.success, true);
      assert.equal(out.model, model);
      assert.equal(out.quality, quality ?? IMAGE_QUALITY_DEFAULT);
      assert.equal(out.image_id, RECORD_ID);
      assert.equal(out.cost_usd, TEST_COST_USD);
      assert.equal(out.sent_to_channel, true);
      const savedPath = create.mock.calls[0].arguments[0].filePath;
      assert.deepEqual(fs.readFileSync(savedPath), PNG_BYTES);
      assertEmbedPayload(sent.channel[0], path.basename(savedPath), TEST_PROMPT);
    });
  }

  test('DM delivery via user_id', async () => {
    const { client, sent } = fakeDiscord();
    const out = await toolGenerateImage({ prompt: TEST_PROMPT, user_id: 'user1' }, client, TEST_HEADERS);
    assert.equal(out.sent_to_user, true);
    assert.equal(sent.user.length, 1);
  });

  test('no target: saved only, nothing sent', async () => {
    const { client, sent } = fakeDiscord();
    const out = await toolGenerateImage({ prompt: TEST_PROMPT }, client, TEST_HEADERS);
    assert.equal(out.success, true);
    assert.equal(sent.channel.length + sent.user.length, 0);
  });

  test('invalid quality returns an error object and never calls the API', async () => {
    const { client } = fakeDiscord();
    const out = await toolGenerateImage({ prompt: TEST_PROMPT, quality: 'ultra' }, client, TEST_HEADERS);
    assert.equal(out.code, IMAGE_ERROR.INVALID_QUALITY);
    assert.equal(post.mock.callCount(), 0);
  });

  test('content filter refusal returns code, saves nothing', async () => {
    post.mock.mockImplementation(async () => ({ data: { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'No.' } }] } }));
    const { client } = fakeDiscord();
    const out = await toolGenerateImage({ prompt: TEST_PROMPT, channel_id: 'c' }, client, TEST_HEADERS);
    assert.equal(out.code, IMAGE_ERROR.CONTENT_FILTER);
    assert.equal(create.mock.callCount(), 0);
  });

  test('timeout returns code TIMEOUT', async () => {
    post.mock.mockImplementation(async () => { throw axiosFailure({ code: 'ECONNABORTED' }); });
    const { client } = fakeDiscord();
    const out = await toolGenerateImage({ prompt: TEST_PROMPT, quality: IMAGE_QUALITY_HIGH }, client, TEST_HEADERS);
    assert.equal(out.code, IMAGE_ERROR.TIMEOUT);
  });

  test('delivery failure keeps the image_id so send_image can retry, and flags the error', async () => {
    const { client } = fakeDiscord();
    const out = await toolGenerateImage({ prompt: TEST_PROMPT, channel_id: 'missing' }, client, TEST_HEADERS);
    assert.equal(out.success, false);
    assert.equal(out.image_id, RECORD_ID);
    assert.match(out.error, /Delivery failed: channel missing/);
  });
});

describe('toolSendImage / toolListImages', () => {
  afterEach(() => mock.restoreAll());

  test('requires a target', async () => {
    const out = await toolSendImage({ image_id: 1 }, fakeDiscord().client);
    assert.match(out.error, /channel_id or user_id/);
  });

  test('unknown id and missing file are reported', async () => {
    const find = mock.method(db.GeneratedImage, 'findByPk', async () => null);
    assert.match((await toolSendImage({ image_id: 9, channel_id: 'c' }, fakeDiscord().client)).error, /No image found with id 9/);
    find.mock.mockImplementation(async () => ({ filePath: path.join(TEST_IMAGES_DIR, 'nope.png'), mimeType: 'image/png', prompt: 'p' }));
    assert.match((await toolSendImage({ image_id: 9, channel_id: 'c' }, fakeDiscord().client)).error, /missing from disk/);
  });

  test('re-sends a stored file to channel and DM with the shared embed shape', async () => {
    const filePath = saveImage(PNG_BYTES, 'image/png');
    mock.method(db.GeneratedImage, 'findByPk', async () => ({ filePath, mimeType: 'image/png', prompt: TEST_PROMPT }));
    const { client, sent } = fakeDiscord();
    const out = await toolSendImage({ image_id: 1, channel_id: 'c', user_id: 'u' }, client);
    assert.deepEqual(out, { success: true, image_id: 1, sent_to_channel: true, sent_to_user: true });
    assertEmbedPayload(sent.channel[0], path.basename(filePath), TEST_PROMPT);
    assertEmbedPayload(sent.user[0], path.basename(filePath), TEST_PROMPT);
  });

  test('list caps the limit at 50 and maps rows', async () => {
    const findAll = mock.method(db.GeneratedImage, 'findAll', async () => [{ id: 1, prompt: 'p', createdAt: 'd', filePath: 'secret' }]);
    const out = await toolListImages({ limit: 500 });
    assert.equal(findAll.mock.calls[0].arguments[0].limit, 50);
    assert.deepEqual(out, [{ id: 1, prompt: 'p', createdAt: 'd' }]);
  });
});
