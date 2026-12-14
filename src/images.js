// Image generation via OpenRouter + delivery to Discord (channels and DMs).
// Tool entry points: toolGenerateImage, toolListImages, toolSendImage (wired up in tools.js).
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { AttachmentBuilder, EmbedBuilder, DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';
import db from './database.js';

// ─── Models (one table, same request/response code path for every tier) ─────

// Picked from OpenRouter's live /models list (output_modalities includes "image").
// FAST:    Gemini 3.1 Flash Lite Image — ~$0.034/image, ~5s.
// QUALITY: Nano Banana Pro (Gemini 3 Pro Image) — ~$0.14/image, ~25s, richest detail.
export const IMAGE_MODEL_FAST = 'google/gemini-3.1-flash-lite-image';
export const IMAGE_MODEL_QUALITY = 'google/gemini-3-pro-image';

export const IMAGE_QUALITY_FAST = 'fast';
export const IMAGE_QUALITY_HIGH = 'high';
export const IMAGE_QUALITY_DEFAULT = IMAGE_QUALITY_FAST;

const IMAGE_TIMEOUT_FAST_MS = 60_000;
const IMAGE_TIMEOUT_HIGH_MS = 150_000;

export const IMAGE_TIERS = {
  [IMAGE_QUALITY_FAST]: { model: IMAGE_MODEL_FAST, timeoutMs: IMAGE_TIMEOUT_FAST_MS },
  [IMAGE_QUALITY_HIGH]: { model: IMAGE_MODEL_QUALITY, timeoutMs: IMAGE_TIMEOUT_HIGH_MS },
};

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
// Image-capable chat models need both modalities declared or they answer text-only.
const IMAGE_MODALITIES = ['image', 'text'];

const IMAGES_DIR = path.resolve(process.env.IMAGES_DIR || 'generated_images');
const DEFAULT_IMAGE_EXTENSION = 'png';
const DATA_URL_PATTERN = /^data:([^;]+);base64,(.+)$/;

// Discord rejects uploads above the per-message limit (10 MiB default today).
// Stay below it with a margin for the embed JSON; no resizing dependency is installed.
export const IMAGE_UPLOAD_LIMIT_BYTES = 8 * 1024 * 1024;
const EMBED_FOOTER_MAX_CHARS = 2048;
const LIST_IMAGES_DEFAULT_LIMIT = 10;
const LIST_IMAGES_MAX_LIMIT = 50;

// ─── Errors ───────────────────────────────────────────────────────────────────

export const IMAGE_ERROR = {
  INVALID_QUALITY: 'invalid_quality',
  CONTENT_FILTER: 'content_filter',
  NO_IMAGE: 'no_image',
  TIMEOUT: 'timeout',
  INSUFFICIENT_CREDITS: 'insufficient_credits',
  RATE_LIMITED: 'rate_limited',
  INPUT_FLAGGED: 'input_flagged',
  API_ERROR: 'api_error',
};

export class ImageGenerationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ImageGenerationError';
    this.code = code;
  }
}

const HTTP_PAYMENT_REQUIRED = 402;
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY_REQUESTS = 429;
const AXIOS_TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT']);
const ERROR_DETAIL_MAX_CHARS = 400;

// finish reasons providers use when a safety filter blocked the image.
const CONTENT_FILTER_FINISH_REASONS = new Set([
  'content_filter', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_OTHER',
  'PROHIBITED_CONTENT', 'SAFETY', 'BLOCKLIST', 'SPII',
]);

// Discord API errors we can explain to the model instead of crashing the tool loop.
const DISCORD_DELIVERY_ERRORS = {
  [RESTJSONErrorCodes.UnknownChannel]: 'channel not found',
  [RESTJSONErrorCodes.UnknownUser]: 'user not found',
  [RESTJSONErrorCodes.MissingAccess]: 'bot has no access to that channel',
  [RESTJSONErrorCodes.MissingPermissions]: 'bot lacks permission to send/attach files there',
  [RESTJSONErrorCodes.CannotSendMessagesToThisUser]: 'user has DMs closed or blocks the bot',
  [RESTJSONErrorCodes.RequestEntityTooLarge]: 'file too large for Discord',
};

// ─── Request / response ───────────────────────────────────────────────────────

export function resolveImageTier(quality = IMAGE_QUALITY_DEFAULT) {
  const tier = IMAGE_TIERS[quality];
  if (!tier) {
    throw new ImageGenerationError(
      IMAGE_ERROR.INVALID_QUALITY,
      `Unknown quality "${quality}". Use one of: ${Object.keys(IMAGE_TIERS).join(', ')}`
    );
  }
  return { quality, ...tier };
}

export function buildImageRequest(prompt, tier) {
  return {
    model: tier.model,
    modalities: IMAGE_MODALITIES,
    messages: [{ role: 'user', content: prompt }],
  };
}

function describeAxiosError(e) {
  const detail = e.response?.data ? JSON.stringify(e.response.data).slice(0, ERROR_DETAIL_MAX_CHARS) : e.message;
  const status = e.response?.status;
  if (AXIOS_TIMEOUT_CODES.has(e.code)) {
    return new ImageGenerationError(IMAGE_ERROR.TIMEOUT, 'Image generation timed out. Try again, or use quality "fast".');
  }
  if (status === HTTP_PAYMENT_REQUIRED) {
    return new ImageGenerationError(IMAGE_ERROR.INSUFFICIENT_CREDITS, `OpenRouter credits exhausted: ${detail}`);
  }
  if (status === HTTP_TOO_MANY_REQUESTS) {
    return new ImageGenerationError(IMAGE_ERROR.RATE_LIMITED, `Rate limited by OpenRouter, retry shortly: ${detail}`);
  }
  if (status === HTTP_FORBIDDEN) {
    return new ImageGenerationError(IMAGE_ERROR.INPUT_FLAGGED, `Prompt was flagged by moderation: ${detail}`);
  }
  return new ImageGenerationError(IMAGE_ERROR.API_ERROR, `Image generation failed (${status ?? 'network'}): ${detail}`);
}

function textOf(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.filter(p => p.type === 'text').map(p => p.text).join(' ');
  return '';
}

function imageDataUrlOf(message) {
  const first = message?.images?.[0];
  if (first) return first.image_url?.url || first.url;
  if (Array.isArray(message?.content)) return message.content.find(p => p.type === 'image_url')?.image_url?.url;
  return undefined;
}

// Pulls the first base64 image out of an OpenRouter chat completion.
// Throws ImageGenerationError for body-level errors, safety refusals and missing images.
export function extractImage(data) {
  if (data?.error) {
    throw new ImageGenerationError(IMAGE_ERROR.API_ERROR, `OpenRouter error: ${JSON.stringify(data.error).slice(0, ERROR_DETAIL_MAX_CHARS)}`);
  }
  const choice = data?.choices?.[0];
  const message = choice?.message;
  const match = imageDataUrlOf(message)?.match(DATA_URL_PATTERN);
  if (match) {
    return { buffer: Buffer.from(match[2], 'base64'), mimeType: match[1], costUsd: data.usage?.cost };
  }

  const modelText = (message?.refusal || textOf(message)).slice(0, ERROR_DETAIL_MAX_CHARS);
  const blocked = message?.refusal
    || CONTENT_FILTER_FINISH_REASONS.has(choice?.finish_reason)
    || CONTENT_FILTER_FINISH_REASONS.has(choice?.native_finish_reason);
  if (blocked) {
    throw new ImageGenerationError(
      IMAGE_ERROR.CONTENT_FILTER,
      `The image model refused this prompt (content filter). ${modelText}`.trim()
    );
  }
  throw new ImageGenerationError(
    IMAGE_ERROR.NO_IMAGE,
    `The model returned no image. ${modelText ? `It said: ${modelText}` : ''}`.trim()
  );
}

export async function requestImage(prompt, tier, headers) {
  let res;
  try {
    res = await axios.post(OPENROUTER_CHAT_URL, buildImageRequest(prompt, tier), { headers, timeout: tier.timeoutMs });
  } catch (e) {
    throw describeAxiosError(e);
  }
  return extractImage(res.data);
}

// ─── Storage ──────────────────────────────────────────────────────────────────

export function imageExtension(mimeType) {
  return mimeType.split('/')[1] || DEFAULT_IMAGE_EXTENSION;
}

export function saveImage(buffer, mimeType) {
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  const filePath = path.join(IMAGES_DIR, `${Date.now()}.${imageExtension(mimeType)}`);
  fs.writeFileSync(filePath, buffer);
  return filePath;
}

// ─── Discord delivery (shared by generate_image and send_image) ──────────────

function describeDeliveryError(target, e) {
  if (e instanceof DiscordAPIError && DISCORD_DELIVERY_ERRORS[e.code]) {
    return `${target}: ${DISCORD_DELIVERY_ERRORS[e.code]}`;
  }
  throw e;
}

function buildImageMessage(buffer, filename, prompt) {
  const embed = new EmbedBuilder()
    .setImage(`attachment://${filename}`)
    .setFooter({ text: prompt.slice(0, EMBED_FOOTER_MAX_CHARS) });
  return { embeds: [embed], files: [new AttachmentBuilder(buffer, { name: filename })] };
}

// Sends the image as an attachment inside an embed to a channel and/or a user's DM.
// Returns which targets succeeded plus a human-readable reason for each failure.
export async function deliverImage(discordClient, { channel_id, user_id }, { buffer, filename, prompt }) {
  const result = { sent_to_channel: false, sent_to_user: false, delivery_errors: [] };
  if (buffer.length > IMAGE_UPLOAD_LIMIT_BYTES) {
    result.delivery_errors.push(`image is ${buffer.length} bytes, over the ${IMAGE_UPLOAD_LIMIT_BYTES} byte upload limit`);
    return result;
  }
  const payload = buildImageMessage(buffer, filename, prompt);

  if (channel_id) {
    try {
      const channel = await discordClient.channels.fetch(channel_id);
      if (!channel?.isSendable?.()) {
        result.delivery_errors.push(`channel ${channel_id}: not a text channel`);
      } else {
        await channel.send(payload);
        result.sent_to_channel = true;
      }
    } catch (e) {
      result.delivery_errors.push(describeDeliveryError(`channel ${channel_id}`, e));
    }
  }

  if (user_id) {
    try {
      const user = await discordClient.users.fetch(user_id);
      await user.send(payload);
      result.sent_to_user = true;
    } catch (e) {
      result.delivery_errors.push(describeDeliveryError(`user ${user_id}`, e));
    }
  }
  return result;
}

function deliveryOutcome(delivery) {
  const { delivery_errors, ...sent } = delivery;
  return delivery_errors.length ? { ...sent, error: `Delivery failed: ${delivery_errors.join('; ')}` } : sent;
}

// ─── Tools ────────────────────────────────────────────────────────────────────

export async function toolGenerateImage({ prompt, channel_id, user_id, quality }, discordClient, headers) {
  let tier;
  let image;
  try {
    tier = resolveImageTier(quality);
    image = await requestImage(prompt, tier, headers);
  } catch (e) {
    if (!(e instanceof ImageGenerationError)) throw e;
    console.error(`[generate_image] ${e.code}: ${e.message}`);
    return { error: e.message, code: e.code };
  }

  const filePath = saveImage(image.buffer, image.mimeType);
  const record = await db.GeneratedImage.create({ filePath, prompt, mimeType: image.mimeType, createdAt: new Date() });
  const delivery = await deliverImage(discordClient, { channel_id, user_id }, {
    buffer: image.buffer, filename: path.basename(filePath), prompt,
  });

  return {
    success: delivery.delivery_errors.length === 0,
    image_id: record.id,
    prompt,
    quality: tier.quality,
    model: tier.model,
    cost_usd: image.costUsd,
    ...deliveryOutcome(delivery),
  };
}

export async function toolListImages({ limit = LIST_IMAGES_DEFAULT_LIMIT } = {}) {
  const rows = await db.GeneratedImage.findAll({ order: [['createdAt', 'DESC']], limit: Math.min(limit, LIST_IMAGES_MAX_LIMIT) });
  return rows.map(r => ({ id: r.id, prompt: r.prompt, createdAt: r.createdAt }));
}

export async function toolSendImage({ image_id, channel_id, user_id }, discordClient) {
  if (!channel_id && !user_id) return { error: 'Provide channel_id or user_id' };
  const record = await db.GeneratedImage.findByPk(image_id);
  if (!record) return { error: `No image found with id ${image_id}` };
  if (!fs.existsSync(record.filePath)) return { error: 'Image file missing from disk' };

  const delivery = await deliverImage(discordClient, { channel_id, user_id }, {
    buffer: fs.readFileSync(record.filePath), filename: path.basename(record.filePath), prompt: record.prompt,
  });
  return { success: delivery.delivery_errors.length === 0, image_id, ...deliveryOutcome(delivery) };
}
