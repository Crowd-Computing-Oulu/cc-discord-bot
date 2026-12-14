// Artefact store: create / update / list / delete / resolve published web apps.
// Metadata lives in the Artefact table, files under ARTEFACTS_DIR/apps/<slug>/.
// Deleting moves the directory to ARTEFACTS_DIR/trash/ (never rm -rf).
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import db from './database.js';
import {
  APPS_DIR, TRASH_DIR, ARTEFACT_BASE_URL, SLUG_PLACEHOLDER, URL_PATH_PREFIX, LOCAL_URL_PREFIXES,
  ADMIN_USER_IDS, INDEX_FILE, MAX_ARTEFACTS_PER_USER, MAX_TITLE_LENGTH, MAX_DESCRIPTION_LENGTH,
  MAX_LIST_RESULTS, SLUG_PATTERN, SLUG_MAX_LENGTH, SLUG_BASE_MAX_LENGTH, SLUG_SUFFIX_BYTES,
  SLUG_MAX_ATTEMPTS, FALLBACK_SLUG_BASE,
} from './artefact-config.js';
import {
  InvalidInputError, InvalidPathError, LimitExceededError, ArtefactNotFoundError, NotOwnerError,
} from './artefact-errors.js';
import {
  normaliseFilePath, isBinaryPath, prepareFiles, assertWithinTotals, collectIncomingFiles,
} from './artefact-content.js';

const { Artefact } = db;

const PATH_SEPARATOR = '/';
const FIND_OCCURRENCES_REQUIRED = 1;

// ─── Slugs and URLs ───────────────────────────────────────────────────────────

export function slugify(title) {
  const base = String(title).toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_BASE_MAX_LENGTH).replace(/-+$/g, '');
  return base || FALLBACK_SLUG_BASE;
}

export function assertValidSlug(slug) {
  if (typeof slug !== 'string' || slug.length > SLUG_MAX_LENGTH || !SLUG_PATTERN.test(slug)) {
    throw new InvalidInputError(`Invalid slug "${String(slug).slice(0, 80)}": use lowercase letters, digits and single hyphens`);
  }
}

async function generateUniqueSlug(title) {
  for (let attempt = 0; attempt < SLUG_MAX_ATTEMPTS; attempt++) {
    const slug = `${slugify(title)}-${crypto.randomBytes(SLUG_SUFFIX_BYTES).toString('hex')}`;
    if (!(await Artefact.findByPk(slug))) return slug;
  }
  throw new LimitExceededError(`Could not find a free slug for "${title}" after ${SLUG_MAX_ATTEMPTS} attempts`);
}

export function artefactUrl(slug) {
  if (ARTEFACT_BASE_URL.includes(SLUG_PLACEHOLDER)) return `${ARTEFACT_BASE_URL.replace(SLUG_PLACEHOLDER, slug)}/`;
  return `${ARTEFACT_BASE_URL}${URL_PATH_PREFIX}/${slug}/`;
}

export function isPubliclyReachable() {
  return !LOCAL_URL_PREFIXES.some(prefix => ARTEFACT_BASE_URL.startsWith(prefix));
}

// ─── Filesystem ───────────────────────────────────────────────────────────────

const appDir = slug => path.join(APPS_DIR, slug);

// Map<relative path, bytes> of the regular files currently in an artefact (symlinks ignored).
export function listArtefactFiles(slug) {
  const sizes = new Map();
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}${PATH_SEPARATOR}${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative);
      else if (entry.isFile()) sizes.set(relative, fs.statSync(path.join(dir, entry.name)).size);
    }
  };
  if (fs.existsSync(appDir(slug))) walk(appDir(slug), '');
  return sizes;
}

function writeFiles(slug, preparedFiles) {
  for (const [filePath, buffer] of preparedFiles) {
    const target = path.join(appDir(slug), ...filePath.split(PATH_SEPARATOR));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buffer);
  }
}

function moveToTrash(slug) {
  fs.mkdirSync(TRASH_DIR, { recursive: true });
  const destination = path.join(TRASH_DIR, `${slug}-${Date.now()}`);
  fs.renameSync(appDir(slug), destination);
  return destination;
}

// Maps a (decoded) request path to a real regular file inside the artefact, or
// throws. Rejects traversal, illegal names, disallowed extensions and ANY
// symlink along the way, then double-checks with realpath.
export function resolveArtefactFile(slug, requestPath) {
  assertValidSlug(slug);
  const relative = normaliseFilePath(requestPath === '' || requestPath.endsWith(PATH_SEPARATOR) ? `${requestPath}${INDEX_FILE}` : requestPath);
  const root = appDir(slug);
  let current = root;
  for (const segment of ['', ...relative.split(PATH_SEPARATOR)]) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new ArtefactNotFoundError(`No such file: ${slug}/${relative}`);
      throw error;
    }
    if (stat.isSymbolicLink()) throw new InvalidPathError(`Symlinks are not served: ${slug}/${relative}`);
  }
  if (!fs.statSync(current).isFile()) throw new ArtefactNotFoundError(`Not a file: ${slug}/${relative}`);
  const realRoot = fs.realpathSync(APPS_DIR);
  const realFile = fs.realpathSync(current);
  if (!realFile.startsWith(realRoot + path.sep)) throw new InvalidPathError(`Path escapes the artefacts directory: ${relative}`);
  return realFile;
}

// ─── Validation helpers ───────────────────────────────────────────────────────

function cleanTitle(title) {
  if (typeof title !== 'string' || !title.trim()) throw new InvalidInputError('title must be a non-empty string');
  if (title.trim().length > MAX_TITLE_LENGTH) throw new LimitExceededError(`title longer than ${MAX_TITLE_LENGTH} characters`);
  return title.trim();
}

function cleanDescription(description) {
  if (description == null) return null;
  if (typeof description !== 'string') throw new InvalidInputError('description must be a string');
  if (description.length > MAX_DESCRIPTION_LENGTH) throw new LimitExceededError(`description longer than ${MAX_DESCRIPTION_LENGTH} characters`);
  return description;
}

async function requireActiveArtefact(slug) {
  assertValidSlug(slug);
  const row = await Artefact.findByPk(slug);
  if (!row || row.deletedAt) throw new ArtefactNotFoundError(`No artefact with slug "${slug}"`);
  return row;
}

function assertCanModify(row, userId) {
  if (!userId) throw new NotOwnerError('Cannot identify the requesting user');
  if (row.creatorId !== userId && !ADMIN_USER_IDS.has(userId)) {
    throw new NotOwnerError(`Only the creator (${row.creatorId}) or an admin can change "${row.slug}"`);
  }
}

function toSummary(row) {
  return {
    slug: row.slug,
    title: row.title,
    description: row.description,
    creator_id: row.creatorId,
    channel_id: row.channelId,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    url: artefactUrl(row.slug),
  };
}

// Applies [{ path, find, replace }] to current/staged text. Each `find` must
// match exactly once so an edit can never silently hit the wrong spot.
function applyEdits(slug, edits, stagedFiles) {
  if (!Array.isArray(edits)) throw new InvalidInputError('edits must be an array of { path, find, replace }');
  for (const edit of edits) {
    const { path: filePath, find, replace } = edit ?? {};
    normaliseFilePath(filePath);
    if (isBinaryPath(filePath)) throw new InvalidInputError(`${filePath} is binary: use files to replace it, not edits`);
    if (typeof find !== 'string' || find === '' || typeof replace !== 'string') {
      throw new InvalidInputError(`Edit on ${filePath} needs a non-empty "find" string and a "replace" string`);
    }
    const current = Object.hasOwn(stagedFiles, filePath)
      ? stagedFiles[filePath]
      : fs.readFileSync(resolveArtefactFile(slug, filePath), 'utf8');
    const occurrences = current.split(find).length - 1;
    if (occurrences !== FIND_OCCURRENCES_REQUIRED) {
      throw new InvalidInputError(`Edit on ${filePath}: "find" text occurs ${occurrences} times, it must occur exactly ${FIND_OCCURRENCES_REQUIRED} time. Make it longer/more specific`);
    }
    stagedFiles[filePath] = current.replace(find, () => replace);
  }
}

// ─── Public operations (called by the tool layer) ────────────────────────────

export async function createArtefact({ title, description, html, files, creatorId, channelId }) {
  if (!creatorId) throw new NotOwnerError('Cannot identify the requesting user');
  const cleanedTitle = cleanTitle(title);
  const cleanedDescription = cleanDescription(description);
  const prepared = prepareFiles(collectIncomingFiles({ html, files }));
  assertWithinTotals(new Map([...prepared].map(([filePath, buffer]) => [filePath, buffer.length])));

  const owned = await Artefact.count({ where: { creatorId, deletedAt: null } });
  if (owned >= MAX_ARTEFACTS_PER_USER) {
    throw new LimitExceededError(`You already have ${owned} artefacts (limit ${MAX_ARTEFACTS_PER_USER}). Delete one first`);
  }

  const slug = await generateUniqueSlug(cleanedTitle);
  writeFiles(slug, prepared);
  try {
    await Artefact.create({ slug, title: cleanedTitle, description: cleanedDescription, creatorId, channelId: channelId ?? null });
  } catch (error) {
    moveToTrash(slug);
    throw error;
  }
  return { slug, url: artefactUrl(slug), files: [...prepared.keys()], publicly_reachable: isPubliclyReachable() };
}

export async function updateArtefact({ slug, title, description, html, files, edits, userId }) {
  const row = await requireActiveArtefact(slug);
  assertCanModify(row, userId);

  const staged = collectIncomingFiles({ html, files });
  if (edits != null) applyEdits(slug, edits, staged);
  if (Object.keys(staged).length === 0 && title == null && description == null) {
    throw new InvalidInputError('Nothing to update: give files, html, edits, title or description');
  }
  const prepared = prepareFiles(staged);
  const sizes = listArtefactFiles(slug);
  for (const [filePath, buffer] of prepared) sizes.set(filePath, buffer.length);
  assertWithinTotals(sizes);

  writeFiles(slug, prepared);
  await row.update({
    title: title == null ? row.title : cleanTitle(title),
    description: description == null ? row.description : cleanDescription(description),
    updatedAt: new Date(),
  });
  return { slug, url: artefactUrl(slug), updated_files: [...prepared.keys()], total_files: sizes.size, publicly_reachable: isPubliclyReachable() };
}

export async function listArtefacts({ userId, mineOnly = false }) {
  const where = { deletedAt: null };
  if (mineOnly) where.creatorId = userId;
  const rows = await Artefact.findAll({ where, order: [['updatedAt', 'DESC']], limit: MAX_LIST_RESULTS });
  return rows.map(toSummary);
}

export async function getArtefactUrl({ slug }) {
  const row = await requireActiveArtefact(slug);
  return { slug, title: row.title, url: artefactUrl(slug), publicly_reachable: isPubliclyReachable() };
}

export async function deleteArtefact({ slug, userId }) {
  const row = await requireActiveArtefact(slug);
  assertCanModify(row, userId);
  const trashedTo = moveToTrash(slug);
  try {
    await row.update({ deletedAt: new Date() });
  } catch (error) {
    fs.renameSync(trashedTo, appDir(slug));
    throw error;
  }
  return { slug, deleted: true, moved_to_trash: path.basename(trashedTo) };
}
