// Client for TeXposit's external API (app/integrations/api.py there, spec in
// app/integrations/openapi.yaml).
//
// Each Discord user connects their own TeXposit account via /texposit connect,
// which stores a per-user bearer token (TexpositLink, in database.js) that
// TeXposit minted after the user approved the consent screen at
// /integrations/authorize. There is no bot-wide credential — every call is
// scoped to whichever projects that specific user chose to share, and a
// revoke on TeXposit's Connected Apps page takes effect on the very next call.
//
// The API has no whole-file overwrite and no version header: files change only
// through POST .../edits (search/replace, line ranges, insert, delete — every
// edit is a git commit). writeFile() and the optional `baseVersion` (the file's
// latest commit hash from .../history) are built on top of that.
import axios from 'axios';
import db from './database.js';
import {
  APP_SLUG, APP_NAME, APP_DESCRIPTION, DEFAULT_BASE_URL, REQUEST_TIMEOUT_MS, EMPTY_READ_RETRY_DELAY_MS,
  SCOPE, SHARE_MODE, HTTP_METHOD, HTTP_STATUS, NOT_CONNECTED_STATUS, ERROR_MESSAGE, ENDPOINTS,
  EDIT_TYPE, FILE_NOT_FOUND_BODY,
} from './texposit-config.js';
import {
  TexpositApiError, TexpositConflictError, TexpositEditError, TexpositValidationError, apiErrorText,
} from './texposit-errors.js';
import { validateEdits, summariseEditResults, editFailures, viewContent } from './texposit-content.js';

const { TexpositLink } = db;

// Server-to-server: what Sissy's own process uses to call the API. In Docker
// this is host.docker.internal, an address meaningless outside the container.
const TEXPOSIT_BASE_URL = process.env.TEXPOSIT_BASE_URL || DEFAULT_BASE_URL;
// Human-facing: what gets put in a link shown to a Discord user, who needs a
// URL their own browser can actually open. Falls back to TEXPOSIT_BASE_URL so
// single-value setups (bare-metal, same host reachable both ways) still work.
const TEXPOSIT_PUBLIC_URL = process.env.TEXPOSIT_PUBLIC_URL || TEXPOSIT_BASE_URL;

const urlFor = path => new URL(path, TEXPOSIT_BASE_URL).toString();

// Self-registers Sissy's app identity (slug/name only — grants zero access
// by itself) so a TeXposit instance never needs a manual admin/CLI step
// before the first /texposit connect. Idempotent server-side; failures are
// swallowed here because the worst case if this doesn't run is the same
// "unknown app" the consent screen already handled before self-registration
// existed, not a broken connect flow.
async function ensureAppRegistered() {
  try {
    await axios.request({
      method: HTTP_METHOD.POST,
      url: urlFor(ENDPOINTS.REGISTER_APP),
      data: { slug: APP_SLUG, name: APP_NAME, description: APP_DESCRIPTION },
      timeout: REQUEST_TIMEOUT_MS,
    });
  } catch (err) {
    console.error('[texposit] app self-registration failed:', apiErrorText(err.response?.data, err.message));
  }
}

export async function getAuthorizeUrl(scope = SCOPE.READ_WRITE) {
  await ensureAppRegistered();
  const url = new URL(ENDPOINTS.AUTHORIZE, TEXPOSIT_PUBLIC_URL);
  url.searchParams.set('app', APP_SLUG);
  url.searchParams.set('scope', scope);
  return url.toString();
}

export async function getLink(discordUserId) {
  return TexpositLink.findByPk(discordUserId);
}

export async function saveLink(discordUserId, token, scope) {
  await TexpositLink.upsert({
    userId: discordUserId,
    token,
    scope,
    connectedAt: new Date(),
  });
}

export async function disconnect(discordUserId) {
  await TexpositLink.destroy({ where: { userId: discordUserId } });
}

function toApiError(err, request) {
  if (!err.response) {
    return new TexpositApiError(
      HTTP_STATUS.SERVICE_UNAVAILABLE, `TeXposit is unreachable (${err.code || err.message}).`, { request });
  }
  const { status, data: body } = err.response;
  return new TexpositApiError(status, apiErrorText(body, err.message), { body, request });
}

// One authenticated call. Only transport/HTTP failures become TexpositApiError;
// anything else (a bug in this file) propagates untouched.
async function sendRequest(token, method, path, { params, data } = {}) {
  try {
    const res = await axios.request({
      method,
      url: urlFor(path),
      params,
      data,
      headers: { Authorization: `Bearer ${token}` },
      timeout: REQUEST_TIMEOUT_MS,
    });
    return res.data;
  } catch (err) {
    if (!axios.isAxiosError(err)) throw err;
    throw toApiError(err, { method, path, params });
  }
}

export function whoamiWithToken(token) {
  return sendRequest(token, HTTP_METHOD.GET, ENDPOINTS.WHOAMI);
}

// A 401 used to be treated as an unconditional revoke and the local link was
// dropped on the spot. That was wrong: a 401 on one endpoint doesn't prove the
// token is dead — it can also be a transient hiccup (e.g. right after
// connecting, before TeXposit has fully propagated the new token). Confirm
// against /whoami, which is the actual source of truth for "is this token still
// valid", before throwing away a connection the user still has. Always throws.
async function rejectUnauthorized(discordUserId, link, err) {
  const stillValid = await whoamiWithToken(link.token).then(() => true).catch(() => false);
  if (!stillValid) {
    await disconnect(discordUserId);
    throw new TexpositApiError(HTTP_STATUS.UNAUTHORIZED, ERROR_MESSAGE.REVOKED, { body: err.body, request: err.request });
  }
  console.error(
    `[texposit] transient 401 on ${err.request.method} ${err.request.path} for discord user ${discordUserId} ` +
    `(token still valid per /whoami, link kept). Response: ${JSON.stringify(err.body)}`
  );
  throw new TexpositApiError(HTTP_STATUS.CONFLICT, ERROR_MESSAGE.TRANSIENT_AUTH, { body: err.body, request: err.request });
}

async function apiRequest(discordUserId, method, path, options) {
  const link = await getLink(discordUserId);
  if (!link) {
    throw new TexpositApiError(NOT_CONNECTED_STATUS, ERROR_MESSAGE.NOT_CONNECTED);
  }
  try {
    return await sendRequest(link.token, method, path, options);
  } catch (err) {
    if (err instanceof TexpositApiError && err.status === HTTP_STATUS.UNAUTHORIZED) {
      return rejectUnauthorized(discordUserId, link, err);
    }
    throw err;
  }
}

export async function createProject(discordUserId, name) {
  return apiRequest(discordUserId, HTTP_METHOD.POST, ENDPOINTS.PROJECTS, { data: { name } }); // { uuid, name }
}

// [{ uuid, name, role, main_file }]
export async function listProjects(discordUserId) {
  const data = await apiRequest(discordUserId, HTTP_METHOD.GET, ENDPOINTS.PROJECTS);
  return data.projects;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The model calling these tools sees project names in texposit_projects'
// output and sometimes passes one of those back instead of copying the UUID
// verbatim — indistinguishable from a real "wrong ID" case if we just 404.
// Resolving by name here means that mistake self-corrects instead of
// reporting shared projects as inaccessible.
export async function resolveProjectUuid(discordUserId, projectUuidOrName) {
  if (typeof projectUuidOrName !== 'string' || projectUuidOrName.trim() === '') {
    throw new TexpositValidationError('"project_uuid" is required: the uuid from texposit_projects.');
  }
  if (UUID_RE.test(projectUuidOrName)) return projectUuidOrName;

  const projects = await listProjects(discordUserId);
  const needle = projectUuidOrName.trim().toLowerCase();
  const exact = projects.find(p => p.name.toLowerCase() === needle);
  if (exact) return exact.uuid;
  const partial = projects.find(p => p.name.toLowerCase().includes(needle));
  if (partial) return partial.uuid;

  throw new TexpositApiError(
    HTTP_STATUS.NOT_FOUND,
    `No shared project matches "${projectUuidOrName}". Shared projects: ${projects.map(p => p.name).join(', ') || '(none)'}.`
  );
}

// ["main.tex", "refs.bib", "figures/plot.png"] — hidden/build folders excluded.
export async function listFiles(discordUserId, projectUuid) {
  const data = await apiRequest(discordUserId, HTTP_METHOD.GET, ENDPOINTS.files(projectUuid));
  return data.files;
}

async function fetchFileContent(discordUserId, projectUuid, path) {
  const readOnce = () => apiRequest(discordUserId, HTTP_METHOD.GET, ENDPOINTS.file(projectUuid), { params: { path } });
  const data = await readOnce();
  if (data.content) return data.content;

  // An empty body is indistinguishable from a genuinely empty file, and
  // trusting it blindly is dangerous: an edit built against "empty" content
  // can end up overwriting real content instead of failing to match. One
  // retry after a short delay rules out the transient case (e.g. hitting
  // TeXposit right as it's still writing the file after a previous edit)
  // before we accept the file really is empty.
  await new Promise(resolve => setTimeout(resolve, EMPTY_READ_RETRY_DELAY_MS));
  const retryData = await readOnce();
  if (!retryData.content) {
    console.error(
      `[texposit] "${path}" in project ${projectUuid} read empty twice for discord user ${discordUserId}. ` +
      `Raw response: ${JSON.stringify(retryData)}`
    );
  }
  return retryData.content;
}

// A bare "File not found." leaves the model guessing at the right path; name the real ones.
async function explainMissingFile(err, discordUserId, projectUuid) {
  if (err.status !== HTTP_STATUS.NOT_FOUND || err.body?.error !== FILE_NOT_FOUND_BODY) return err;
  try {
    const files = await listFiles(discordUserId, projectUuid);
    return new TexpositApiError(
      err.status, `${err.message} Files in this project: ${files.join(', ') || '(none)'}.`,
      { body: err.body, request: err.request });
  } catch (listErr) {
    if (listErr instanceof TexpositApiError) return err;
    throw listErr;
  }
}

export async function readFile(discordUserId, projectUuid, path) {
  try {
    return await fetchFileContent(discordUserId, projectUuid, path);
  } catch (err) {
    throw await explainMissingFile(err, discordUserId, projectUuid);
  }
}

// The file's latest commit hash (null if it has no history). Changes on every
// edit by anyone, so it serves as the file's version for conflict checks.
export async function getFileVersion(discordUserId, projectUuid, path) {
  const data = await apiRequest(discordUserId, HTTP_METHOD.GET, ENDPOINTS.history(projectUuid), { params: { path } });
  return data.history[0]?.hash ?? null;
}

// Version is fetched before the content: if the file changes in between, the
// version is the older one and a later edit conflicts safely instead of passing.
export async function readFileVersioned(discordUserId, projectUuid, path, range = {}) {
  const version = await getFileVersion(discordUserId, projectUuid, path);
  const content = await readFile(discordUserId, projectUuid, path);
  return { path, version, ...viewContent(content, range) };
}

async function assertBaseVersion(discordUserId, projectUuid, path, baseVersion) {
  if (baseVersion === undefined) return;
  const current = await getFileVersion(discordUserId, projectUuid, path);
  if (current !== baseVersion) {
    throw new TexpositConflictError(
      `"${path}" changed since you read it (your base_version ${baseVersion}, current version ${current}). ` +
      'Someone else — or an earlier edit of yours — modified it, so this change was NOT applied.');
  }
}

// POST .../edits applies each edit in order and saves each one immediately, so a
// 422 means "some failed" while the others are already committed.
async function applyEdits(discordUserId, projectUuid, edits) {
  try {
    const data = await apiRequest(discordUserId, HTTP_METHOD.POST, ENDPOINTS.edits(projectUuid), { data: { edits } });
    return data.results;
  } catch (err) {
    if (err.status === HTTP_STATUS.UNPROCESSABLE && Array.isArray(err.body?.results)) {
      throw new TexpositEditError(
        editFailures(edits, err.body.results), edits.length, { body: err.body, request: err.request });
    }
    throw err;
  }
}

// Targeted patches against one file: replace (search → replace), replace_lines,
// insert (at_line), delete (start_line..end_line). Search/replace on text you
// just read is itself the conflict check: if a collaborator changed that text,
// the search no longer matches and nothing is applied. `baseVersion` (from
// readFileVersioned) additionally rejects any change to the file at all.
export async function editFile(discordUserId, projectUuid, path, edits, { baseVersion } = {}) {
  const fileEdits = validateEdits(edits).map(edit => ({ ...edit, file: path }));
  await assertBaseVersion(discordUserId, projectUuid, path, baseVersion);
  const results = await applyEdits(discordUserId, projectUuid, fileEdits);
  return {
    path,
    edits: summariseEditResults(fileEdits, results),
    version: await getFileVersion(discordUserId, projectUuid, path),
  };
}

// Full replace (or create). The server refuses a 'write' over existing content,
// so an existing file is replaced via a 'replace' whose search is the whole text
// just read: if anyone changed the file in between, that search no longer
// matches and the write fails loudly instead of clobbering their change.
export async function writeFile(discordUserId, projectUuid, path, content, { baseVersion } = {}) {
  if (typeof content !== 'string') {
    throw new TexpositValidationError('"content" must be a string (the complete new file text).');
  }
  let current = null;
  try {
    current = await fetchFileContent(discordUserId, projectUuid, path);
  } catch (err) {
    if (err.status !== HTTP_STATUS.NOT_FOUND) throw err;
  }
  await assertBaseVersion(discordUserId, projectUuid, path, baseVersion);

  if (current === content) {
    return { path, changed: false, created: false, version: await getFileVersion(discordUserId, projectUuid, path) };
  }
  const hasContent = current !== null && current.trim() !== '';
  const edit = hasContent
    ? { type: EDIT_TYPE.REPLACE, file: path, search: current, replace: content }
    : { type: EDIT_TYPE.WRITE, file: path, replace: content };
  await applyEdits(discordUserId, projectUuid, [edit]);
  return {
    path,
    changed: true,
    created: current === null,
    version: await getFileVersion(discordUserId, projectUuid, path),
  };
}

// TeXposit accepts a comment on any filename, including one that doesn't exist
// (it would then never show in the editor), so the file is checked first.
export async function createComment(discordUserId, projectUuid, filename, text, startLine) {
  const files = await listFiles(discordUserId, projectUuid);
  if (!files.includes(filename)) {
    throw new TexpositApiError(
      HTTP_STATUS.NOT_FOUND,
      `File "${filename}" does not exist in this project, so the comment was not posted. ` +
      `Files in this project: ${files.join(', ') || '(none)'}.`,
      { request: { method: HTTP_METHOD.POST, path: ENDPOINTS.comments(projectUuid) } });
  }
  return apiRequest(discordUserId, HTTP_METHOD.POST, ENDPOINTS.comments(projectUuid), {
    data: { filename, text, start_line: startLine },
  });
}

export async function getShareLink(discordUserId, projectUuid, mode = SHARE_MODE.VIEW) {
  const data = await apiRequest(discordUserId, HTTP_METHOD.POST, ENDPOINTS.shareLink(projectUuid), {
    data: { mode },
  });
  return data.url;
}
