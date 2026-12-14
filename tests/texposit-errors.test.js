import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  TexpositApiError, TexpositValidationError, TexpositConflictError, TexpositEditError, toolErrorMessage, apiErrorText,
} from '../src/texposit-errors.js';
import { HTTP_STATUS, NOT_CONNECTED_STATUS, ERROR_MESSAGE } from '../src/texposit-config.js';
import { ERROR_BODIES, SEARCH_NOT_FOUND_ERROR, PROJECT_UUID } from './helpers/texposit-fixtures.js';

const fileRequest = { method: 'GET', path: `/api/external/projects/${PROJECT_UUID}/file`, params: { path: 'x.tex' } };

describe('error classes', () => {
  test('TexpositApiError carries status, body and request and keeps its subclass name', () => {
    const err = new TexpositApiError(404, 'File not found.', { body: ERROR_BODIES.FILE_NOT_FOUND, request: fileRequest });
    assert.equal(err.name, 'TexpositApiError');
    assert.equal(err.status, 404);
    assert.deepEqual(err.body, ERROR_BODIES.FILE_NOT_FOUND);
    assert.equal(err.request, fileRequest);
    assert.ok(err instanceof Error);
  });

  test('validation and conflict errors are TexpositApiErrors with 400 and 412', () => {
    const validation = new TexpositValidationError('bad');
    const conflict = new TexpositConflictError('stale');
    assert.ok(validation instanceof TexpositApiError && conflict instanceof TexpositApiError);
    assert.equal(validation.status, HTTP_STATUS.BAD_REQUEST);
    assert.equal(conflict.status, HTTP_STATUS.PRECONDITION_FAILED);
    assert.equal(validation.name, 'TexpositValidationError');
  });

  test('TexpositEditError says how many edits applied and lists each failure by number, type and file', () => {
    const failures = [{ index: 1, type: 'replace', file: 'main.tex', error: SEARCH_NOT_FOUND_ERROR }];
    const err = new TexpositEditError(failures, 3, { body: { results: [] } });
    assert.equal(err.status, HTTP_STATUS.UNPROCESSABLE);
    assert.equal(err.appliedCount, 2);
    assert.deepEqual(err.failures, failures);
    assert.match(err.message, /^1 of 3 edit\(s\) failed; 2 applied and already saved\./);
    assert.ok(err.message.includes(`#2 (replace on main.tex): ${SEARCH_NOT_FOUND_ERROR}`));
  });
});

describe('apiErrorText', () => {
  test('uses the API error string when there is one', () => {
    assert.equal(apiErrorText(ERROR_BODIES.READ_ONLY, 'fallback'), 'This token is read-only.');
  });
  test('falls back for bodies without a string error (HTML proxy pages, edit results, nothing)', () => {
    assert.equal(apiErrorText({ results: [] }, 'fallback'), 'fallback');
    assert.equal(apiErrorText('<html>502</html>', 'fallback'), 'fallback');
    assert.equal(apiErrorText(undefined, 'fallback'), 'fallback');
    assert.equal(apiErrorText({ error: { nested: true } }, 'fallback'), 'fallback');
  });
});

describe('toolErrorMessage (what the LLM reads)', () => {
  test('not connected tells the model to send the user to /texposit connect', () => {
    const msg = toolErrorMessage(new TexpositApiError(NOT_CONNECTED_STATUS, ERROR_MESSAGE.NOT_CONNECTED));
    assert.match(msg, /not connected a TeXposit account.*\/texposit connect/);
  });

  test('revoked and transient auth errors keep their dedicated guidance', () => {
    assert.match(toolErrorMessage(new TexpositApiError(401, ERROR_MESSAGE.REVOKED)), /revoked.*\/texposit connect/);
    assert.match(toolErrorMessage(new TexpositApiError(409, ERROR_MESSAGE.TRANSIENT_AUTH)), /just retry this call/);
  });

  test('a 404 names status, method, endpoint with query, the API text and next steps', () => {
    const msg = toolErrorMessage(new TexpositApiError(404, 'File not found. Files in this project: main.tex.', { request: fileRequest }));
    assert.equal(msg, `TeXposit 404 on GET ${fileRequest.path}?path=x.tex: File not found. Files in this project: main.tex. ` +
      'Check project_uuid (texposit_projects) and the file path (texposit_list_files).');
  });

  test('a 422 edit failure carries the per-edit errors verbatim plus the re-read hint', () => {
    const err = new TexpositEditError(
      [{ index: 0, type: 'replace', file: 'main.tex', error: SEARCH_NOT_FOUND_ERROR }], 1,
      { request: { method: 'POST', path: `/api/external/projects/${PROJECT_UUID}/edits` } });
    const msg = toolErrorMessage(err);
    assert.ok(msg.startsWith(`TeXposit 422 on POST /api/external/projects/${PROJECT_UUID}/edits: 1 of 1 edit(s) failed`));
    assert.ok(msg.includes(SEARCH_NOT_FOUND_ERROR));
    assert.match(msg, /texposit_read_file/);
  });

  test('403, 412, 429 and 503 each get an actionable hint', () => {
    assert.match(toolErrorMessage(new TexpositApiError(403, 'This token is read-only.')), /read-only access/);
    assert.match(toolErrorMessage(new TexpositConflictError('stale')), /^TeXposit 412: stale Call texposit_read_file again/);
    assert.match(toolErrorMessage(new TexpositApiError(429, 'Rate limit exceeded. Please slow down.')), /wait a minute/);
    assert.match(toolErrorMessage(new TexpositApiError(503, 'TeXposit is unreachable (ECONNREFUSED).')), /unreachable.*try again later/);
  });

  test('an unmapped status still reports status and message, with no dangling hint', () => {
    assert.equal(toolErrorMessage(new TexpositApiError(500, 'boom')), 'TeXposit 500: boom');
  });
});
