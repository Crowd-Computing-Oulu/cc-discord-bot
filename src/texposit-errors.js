// Typed errors for the TeXposit client. Every error carries the HTTP `status`
// (or NOT_CONNECTED_STATUS), the raw response `body` and the `request` that
// failed, so callers can branch on status and the model gets the API's own words.
import { HTTP_STATUS, NOT_CONNECTED_STATUS, ERROR_MESSAGE } from './texposit-config.js';

export class TexpositApiError extends Error {
  constructor(status, message, { body, request } = {}) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.body = body;
    this.request = request;
  }
}

// Raised locally, before any request, when the model's arguments cannot be sent safely.
export class TexpositValidationError extends TexpositApiError {
  constructor(message) { super(HTTP_STATUS.BAD_REQUEST, message); }
}

// The file changed since the caller read it (base_version no longer matches).
export class TexpositConflictError extends TexpositApiError {
  constructor(message) { super(HTTP_STATUS.PRECONDITION_FAILED, message); }
}

// POST .../edits answered 422: each edit is applied (and saved) independently, so a
// batch can be partially applied. `failures` is [{ index, type, file, error }].
export class TexpositEditError extends TexpositApiError {
  constructor(failures, totalEdits, { body, request } = {}) {
    const applied = totalEdits - failures.length;
    const detail = failures.map(f => `#${f.index + 1} (${f.type} on ${f.file}): ${f.error}`).join(' | ');
    super(
      HTTP_STATUS.UNPROCESSABLE,
      `${failures.length} of ${totalEdits} edit(s) failed; ${applied} applied and already saved. ${detail}`,
      { body, request },
    );
    this.failures = failures;
    this.appliedCount = applied;
  }
}

const STATUS_HINT = {
  [HTTP_STATUS.BAD_REQUEST]: 'Fix the arguments named above and retry.',
  [HTTP_STATUS.FORBIDDEN]: 'Not allowed: the user may have granted read-only access, or the path is protected.',
  [HTTP_STATUS.NOT_FOUND]: 'Check project_uuid (texposit_projects) and the file path (texposit_list_files).',
  [HTTP_STATUS.PRECONDITION_FAILED]: 'Call texposit_read_file again and redo the change against the fresh content.',
  [HTTP_STATUS.UNPROCESSABLE]: 'Call texposit_read_file to see the current content, then retry only the failed edits.',
  [HTTP_STATUS.TOO_MANY_REQUESTS]: 'Rate limited by TeXposit: wait a minute before retrying.',
  [HTTP_STATUS.SERVICE_UNAVAILABLE]: 'TeXposit is unreachable right now: tell the user and try again later.',
};

function describeRequest(request) {
  if (!request) return '';
  const query = request.params ? `?${new URLSearchParams(request.params)}` : '';
  return ` on ${request.method} ${request.path}${query}`;
}

// What the LLM sees as a tool result's `error`: status, failing request, the API's
// message, and what to do next, so it can self-correct instead of guessing.
export function toolErrorMessage(e) {
  if (e.status === NOT_CONNECTED_STATUS) {
    return 'This Discord user has not connected a TeXposit account yet — tell them to run /texposit connect.';
  }
  if (e.status === HTTP_STATUS.UNAUTHORIZED) {
    return 'This Discord user\'s TeXposit connection was revoked — tell them to run /texposit connect again.';
  }
  if (e.status === HTTP_STATUS.CONFLICT && e.message === ERROR_MESSAGE.TRANSIENT_AUTH) {
    return 'Transient TeXposit error — the connection is still valid, just retry this call.';
  }
  const hint = STATUS_HINT[e.status];
  return `TeXposit ${e.status}${describeRequest(e.request)}: ${e.message}${hint ? ` ${hint}` : ''}`;
}

// The API's own error text for a failed response body, or `fallback` when it has none.
export function apiErrorText(body, fallback) {
  return typeof body?.error === 'string' ? body.error : fallback;
}
