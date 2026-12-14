// Constants for the TeXposit external-API client (src/texposit.js). The API is
// documented in TeXposit's app/integrations/openapi.yaml; every route below is
// relative to the TeXposit base URL.

export const APP_SLUG = 'sissy';
export const APP_NAME = 'Sissy';
export const APP_DESCRIPTION = 'Discord bot with LaTeX project access';

export const DEFAULT_BASE_URL = 'http://localhost:5000';
export const REQUEST_TIMEOUT_MS = 15000;
export const EMPTY_READ_RETRY_DELAY_MS = 500;

export const SCOPE = { READ: 'read', READ_WRITE: 'read_write' };
export const SHARE_MODE = { VIEW: 'view', REVIEW: 'review' };

export const HTTP_METHOD = { GET: 'GET', POST: 'POST' };

export const HTTP_STATUS = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  UNPROCESSABLE: 422,
  TOO_MANY_REQUESTS: 429,
  SERVICE_UNAVAILABLE: 503,
};

// Not an HTTP status: marks "this Discord user never linked a TeXposit account".
export const NOT_CONNECTED_STATUS = 0;

// Messages that bot.js / tools.js recognise by status, kept in one place.
export const ERROR_MESSAGE = {
  NOT_CONNECTED: 'not_connected',
  REVOKED: 'revoked',
  TRANSIENT_AUTH: 'transient_auth_error',
};

const API_PREFIX = '/api/external';
const projectRoute = (uuid, suffix) => `${API_PREFIX}/projects/${uuid}${suffix}`;

export const ENDPOINTS = {
  AUTHORIZE: '/integrations/authorize',
  REGISTER_APP: `${API_PREFIX}/apps/register`,
  WHOAMI: `${API_PREFIX}/whoami`,
  PROJECTS: `${API_PREFIX}/projects`,
  files: uuid => projectRoute(uuid, '/files'),
  file: uuid => projectRoute(uuid, '/file'),
  edits: uuid => projectRoute(uuid, '/edits'),
  comments: uuid => projectRoute(uuid, '/comments'),
  history: uuid => projectRoute(uuid, '/history'),
  shareLink: uuid => projectRoute(uuid, '/share_link'),
};

// Edit types accepted by POST .../edits. Sissy's tools never expose WRITE as an
// edit: the server only allows it on new/empty files, so writeFile() owns it.
export const EDIT_TYPE = {
  REPLACE: 'replace',
  REPLACE_LINES: 'replace_lines',
  INSERT: 'insert',
  DELETE: 'delete',
  WRITE: 'write',
};

// Fields each model-facing edit type must carry, or the server silently
// misbehaves (a delete without line numbers removes line 1).
export const REQUIRED_EDIT_FIELDS = {
  [EDIT_TYPE.REPLACE]: ['search', 'replace'],
  [EDIT_TYPE.REPLACE_LINES]: ['start_line', 'end_line', 'replace'],
  [EDIT_TYPE.INSERT]: ['at_line', 'replace'],
  [EDIT_TYPE.DELETE]: ['start_line', 'end_line'],
};
export const LINE_FIELDS = ['start_line', 'end_line', 'at_line'];

// What the model is shown of a long file / edit result.
export const MAX_READ_CHARS = 60000;
export const RESULT_PREVIEW_CHARS = 200;

// Parameter descriptions shared by every texposit_* tool schema in tools.js.
export const TEXPOSIT_PARAM = {
  PROJECT: 'The project "uuid" from texposit_projects (copy it exactly). An exact project name is also accepted.',
  PATH: 'Project-relative file path exactly as texposit_list_files shows it, e.g. "main.tex" or "chapters/intro.tex" (no leading slash). A project\'s main file is its "main_file" in texposit_projects.',
  BASE_VERSION: 'Optional conflict check: the "version" from texposit_read_file or your last edit/write of this file. If the file has changed since, nothing is applied and you get a conflict error. Omit to skip the check.',
};

// Phrases TeXposit puts in its 404 bodies, used to tell a missing file from a missing project.
export const FILE_NOT_FOUND_BODY = 'File not found.';
