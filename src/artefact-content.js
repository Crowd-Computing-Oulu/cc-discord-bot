// Pure validation of artefact files: paths, extensions, sizes, totals and
// cheaply detectable abusive content. No filesystem or database access here.
import {
  FILE_TYPES, CDN_ALLOWLIST, MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_FILES,
  MAX_PATH_DEPTH, MAX_PATH_LENGTH, PATH_SEGMENT_PATTERN, INDEX_FILE,
} from './artefact-config.js';
import {
  InvalidInputError, InvalidPathError, DisallowedExtensionError,
  LimitExceededError, ForbiddenContentError,
} from './artefact-errors.js';

const PATH_SEPARATOR = '/';
const BASE64_PATTERN = /^[A-Za-z0-9+/=\s]+$/;

// Each rule explains itself so Sissy can fix her code from the error message alone.
const FORBIDDEN_CONTENT_RULES = [
  { name: 'password input', pattern: /<input[^>]*type\s*=\s*["']?password/i, reason: 'password fields are not allowed (artefacts must not collect credentials)' },
  { name: 'external form action', pattern: /<form[^>]*\saction\s*=\s*["']?\s*(?:https?:)?\/\//i, reason: 'forms posting to external URLs are not allowed' },
  { name: 'meta refresh', pattern: /<meta[^>]*http-equiv\s*=\s*["']?refresh/i, reason: 'meta refresh redirects are not allowed' },
  { name: 'crypto miner', pattern: /coinhive|coin-hive|cryptonight|minero\.cc|webminepool|stratum\+tcp|deepminer|cryptoloot|crypto-loot/i, reason: 'crypto miners are not allowed' },
];

// <script src="https://host/..."> and <link href="//host/...">
const EXTERNAL_RESOURCE_PATTERN = /<(?:script|link)\b[^>]*\s(?:src|href)\s*=\s*["']?(?:https?:)?\/\/([^/"'\s>:?#]+)/gi;

export function extensionOf(filePath) {
  const dot = filePath.lastIndexOf('.');
  return dot === -1 ? '' : filePath.slice(dot + 1).toLowerCase();
}

// Validates and normalises a relative file path. Throws InvalidPathError or
// DisallowedExtensionError. Used for BOTH uploads and HTTP requests so the two
// can never disagree about what a legal path is.
export function normaliseFilePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) throw new InvalidPathError('File path must be a non-empty string');
  if (rawPath.length > MAX_PATH_LENGTH) throw new InvalidPathError(`File path longer than ${MAX_PATH_LENGTH} characters: ${rawPath.slice(0, 30)}...`);
  const segments = rawPath.split(PATH_SEPARATOR);
  if (segments.length > MAX_PATH_DEPTH) throw new InvalidPathError(`File path deeper than ${MAX_PATH_DEPTH} levels: ${rawPath}`);
  for (const segment of segments) {
    if (!PATH_SEGMENT_PATTERN.test(segment) || segment.includes('..')) {
      throw new InvalidPathError(`Illegal path "${rawPath}": segments must be plain names (letters, digits, . _ -), no "..", no leading dot, no empty segments, no absolute paths`);
    }
  }
  const extension = extensionOf(rawPath);
  if (!Object.hasOwn(FILE_TYPES, extension)) {
    throw new DisallowedExtensionError(`Extension ".${extension}" of "${rawPath}" is not allowed. Allowed: ${Object.keys(FILE_TYPES).join(', ')}`);
  }
  return rawPath;
}

export function mimeTypeFor(filePath) {
  return FILE_TYPES[extensionOf(filePath)].mime;
}

export function isBinaryPath(filePath) {
  return FILE_TYPES[extensionOf(filePath)].binary;
}

function assertContentAllowed(filePath, text) {
  for (const rule of FORBIDDEN_CONTENT_RULES) {
    if (rule.pattern.test(text)) throw new ForbiddenContentError(`${filePath} rejected (${rule.name}): ${rule.reason}`);
  }
  for (const match of text.matchAll(EXTERNAL_RESOURCE_PATTERN)) {
    const host = match[1].toLowerCase();
    if (!CDN_ALLOWLIST.includes(host)) {
      throw new ForbiddenContentError(`${filePath} rejected (external resource): "${host}" is not allowed. Allowed hosts: ${CDN_ALLOWLIST.join(', ')}. Inline the code or use one of those CDNs`);
    }
  }
}

// Turns one tool-supplied file (string) into a Buffer, checking path, extension,
// size and content. Binary types must arrive as base64.
export function prepareFile(filePath, content) {
  normaliseFilePath(filePath);
  if (typeof content !== 'string') throw new InvalidInputError(`Content of ${filePath} must be a string`);
  let buffer;
  if (isBinaryPath(filePath)) {
    if (!BASE64_PATTERN.test(content)) throw new InvalidInputError(`${filePath} is binary: content must be base64`);
    buffer = Buffer.from(content, 'base64');
  } else {
    buffer = Buffer.from(content, 'utf8');
  }
  if (buffer.length > MAX_FILE_BYTES) {
    throw new LimitExceededError(`${filePath} is ${buffer.length} bytes, over the ${MAX_FILE_BYTES} byte per-file limit`);
  }
  if (!isBinaryPath(filePath)) assertContentAllowed(filePath, content);
  return buffer;
}

// Validates a { path: content } map into a Map<path, Buffer>.
export function prepareFiles(filesByPath) {
  if (!filesByPath || typeof filesByPath !== 'object' || Array.isArray(filesByPath)) {
    throw new InvalidInputError('files must be an object mapping file path to content');
  }
  const prepared = new Map();
  for (const [filePath, content] of Object.entries(filesByPath)) prepared.set(filePath, prepareFile(filePath, content));
  return prepared;
}

// sizesByPath: Map<path, bytes> describing the complete artefact after the change.
export function assertWithinTotals(sizesByPath) {
  if (!sizesByPath.has(INDEX_FILE)) throw new InvalidInputError(`An artefact needs a ${INDEX_FILE} entry file`);
  if (sizesByPath.size > MAX_FILES) throw new LimitExceededError(`${sizesByPath.size} files, over the ${MAX_FILES} file limit`);
  const total = [...sizesByPath.values()].reduce((sum, bytes) => sum + bytes, 0);
  if (total > MAX_TOTAL_BYTES) throw new LimitExceededError(`${total} bytes in total, over the ${MAX_TOTAL_BYTES} byte limit`);
}

// Combines the single-file `html` shorthand with the `files` map.
export function collectIncomingFiles({ html, files }) {
  if (files != null && (typeof files !== 'object' || Array.isArray(files))) {
    throw new InvalidInputError('files must be an object mapping file path to content');
  }
  const incoming = { ...(files ?? {}) };
  if (html != null) {
    if (Object.hasOwn(incoming, INDEX_FILE)) throw new InvalidInputError(`Give ${INDEX_FILE} either as html or inside files, not both`);
    incoming[INDEX_FILE] = html;
  }
  return incoming;
}
