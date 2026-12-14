import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import db from '../src/database.js';
import {
  DISCORD_USER_ID, TOKEN, PROJECT_UUID, PROJECT_NAME, MAIN_TEX, VERSION_1, VERSION_2, WHOAMI, PROJECTS, FILES,
  fileBody, historyBody, EDIT_OK_RESULT, EDIT_FAILED_RESULT, SEARCH_NOT_FOUND_ERROR, WRITE_OVER_EXISTING_ERROR,
  COMMENT_CREATED, ERROR_BODIES, networkError, fakeTransport, routeTable, ok, created, linkUser, unlinkedUser,
} from './helpers/texposit-fixtures.js';

// texposit.js reads its base URLs at import time, so set them first.
const BASE_URL = 'http://texposit.test:8080';
const PUBLIC_URL = 'https://app.texposit.test';
process.env.TEXPOSIT_BASE_URL = BASE_URL;
process.env.TEXPOSIT_PUBLIC_URL = PUBLIC_URL;
const texposit = await import('../src/texposit.js');
const { TexpositApiError, TexpositEditError, TexpositConflictError, TexpositValidationError } = await import('../src/texposit-errors.js');
const { ENDPOINTS, HTTP_METHOD, HTTP_STATUS } = await import('../src/texposit-config.js');
const HTTP_UNAUTHORIZED = HTTP_STATUS.UNAUTHORIZED;

const PROJECT_FILE = ENDPOINTS.file(PROJECT_UUID);
const PROJECT_EDITS = ENDPOINTS.edits(PROJECT_UUID);
const PROJECT_HISTORY = ENDPOINTS.history(PROJECT_UUID);
const PROJECT_FILES = ENDPOINTS.files(PROJECT_UUID);
const PROJECT_COMMENTS = ENDPOINTS.comments(PROJECT_UUID);

beforeEach(() => linkUser());
afterEach(() => mock.restoreAll());

const rejects = (promise, status, messagePattern) => assert.rejects(promise, err => {
  assert.ok(err instanceof TexpositApiError, `expected TexpositApiError, got ${err?.constructor?.name}: ${err?.message}`);
  assert.equal(err.status, status, `status; message was: ${err.message}`);
  if (messagePattern) assert.match(err.message, messagePattern);
  return true;
});

const editBodies = calls => calls.filter(c => c.path === PROJECT_EDITS).map(c => c.data);

describe('link storage', () => {
  test('getLink looks the Discord user up by primary key', async () => {
    const link = await texposit.getLink(DISCORD_USER_ID);
    assert.equal(link.token, TOKEN);
    assert.deepEqual(db.TexpositLink.findByPk.mock.calls[0].arguments, [DISCORD_USER_ID]);
  });

  test('saveLink upserts user, token and scope with a connection time', async () => {
    mock.method(db.TexpositLink, 'upsert', async () => {});
    await texposit.saveLink(DISCORD_USER_ID, TOKEN, 'read_write');
    const [row] = db.TexpositLink.upsert.mock.calls[0].arguments;
    assert.deepEqual({ userId: row.userId, token: row.token, scope: row.scope }, { userId: DISCORD_USER_ID, token: TOKEN, scope: 'read_write' });
    assert.ok(row.connectedAt instanceof Date);
  });

  test('disconnect deletes only that user\'s link', async () => {
    mock.method(db.TexpositLink, 'destroy', async () => 1);
    await texposit.disconnect(DISCORD_USER_ID);
    assert.deepEqual(db.TexpositLink.destroy.mock.calls[0].arguments, [{ where: { userId: DISCORD_USER_ID } }]);
  });
});

describe('getAuthorizeUrl', () => {
  test('registers the app on the server URL, then returns a consent URL on the public URL', async () => {
    const calls = fakeTransport(() => ok({ slug: 'sissy', name: 'Sissy' }));
    const url = new URL(await texposit.getAuthorizeUrl());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, HTTP_METHOD.POST);
    assert.equal(calls[0].path, ENDPOINTS.REGISTER_APP);
    assert.deepEqual(calls[0].data, { slug: 'sissy', name: 'Sissy', description: 'Discord bot with LaTeX project access' });
    assert.equal(url.origin, PUBLIC_URL);
    assert.equal(url.pathname, ENDPOINTS.AUTHORIZE);
    assert.equal(url.searchParams.get('app'), 'sissy');
    assert.equal(url.searchParams.get('scope'), 'read_write');
  });

  test('still returns the URL when self-registration fails (logged, not thrown)', async () => {
    mock.method(console, 'error', () => {});
    fakeTransport(() => [HTTP_STATUS.TOO_MANY_REQUESTS, ERROR_BODIES.RATE_LIMITED]);
    const url = await texposit.getAuthorizeUrl('read');
    assert.equal(new URL(url).searchParams.get('scope'), 'read');
    assert.match(console.error.mock.calls[0].arguments.join(' '), /Rate limit exceeded/);
  });
});

describe('request plumbing', () => {
  test('sends the user\'s bearer token to the configured base URL', async () => {
    const calls = fakeTransport(routeTable([['GET', ENDPOINTS.PROJECTS, ok(PROJECTS)]]));
    await texposit.listProjects(DISCORD_USER_ID);
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(new URL(axios.request.mock.calls[0].arguments[0].url).origin, BASE_URL);
  });

  test('a user without a link fails with status 0 before any request is made', async () => {
    unlinkedUser();
    const calls = fakeTransport(() => ok({}));
    await rejects(texposit.listProjects(DISCORD_USER_ID), 0, /not_connected/);
    assert.equal(calls.length, 0);
  });

  test('an unreachable server becomes a 503 saying so, not a bare axios message', async () => {
    mock.method(axios, 'request', async () => { throw networkError('ECONNREFUSED'); });
    await rejects(texposit.listProjects(DISCORD_USER_ID), 503, /unreachable \(ECONNREFUSED\)/);
  });

  test('a non-HTTP failure inside the client is a bug and propagates untouched', async () => {
    mock.method(axios, 'request', async () => { throw new TypeError('bug'); });
    await assert.rejects(texposit.listProjects(DISCORD_USER_ID), TypeError);
  });

  test('API error text and the full body and request are preserved on the error', async () => {
    fakeTransport(routeTable([['GET', PROJECT_FILE, [403, ERROR_BODIES.READ_ONLY]]]));
    await assert.rejects(texposit.readFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex'), err => {
      assert.equal(err.status, 403);
      assert.equal(err.message, 'This token is read-only.');
      assert.deepEqual(err.body, ERROR_BODIES.READ_ONLY);
      assert.deepEqual(err.request, { method: 'GET', path: PROJECT_FILE, params: { path: 'main.tex' } });
      return true;
    });
  });

  describe('401 handling', () => {
    test('a token /whoami also rejects is revoked: the link is dropped and the error says so', async () => {
      mock.method(db.TexpositLink, 'destroy', async () => 1);
      fakeTransport(() => [HTTP_UNAUTHORIZED, ERROR_BODIES.BAD_TOKEN]);
      await rejects(texposit.listProjects(DISCORD_USER_ID), 401, /revoked/);
      assert.equal(db.TexpositLink.destroy.mock.callCount(), 1);
    });

    test('a 401 on one endpoint while /whoami still accepts the token is transient: link kept, status 409', async () => {
      mock.method(db.TexpositLink, 'destroy', async () => 1);
      mock.method(console, 'error', () => {});
      const calls = fakeTransport(call => (call.path === ENDPOINTS.WHOAMI ? ok(WHOAMI) : [401, ERROR_BODIES.BAD_TOKEN]));
      await rejects(texposit.listProjects(DISCORD_USER_ID), 409, /transient_auth_error/);
      assert.equal(db.TexpositLink.destroy.mock.callCount(), 0, 'link must survive a transient 401');
      assert.deepEqual(calls.map(c => c.path), [ENDPOINTS.PROJECTS, ENDPOINTS.WHOAMI]);
    });
  });
});

describe('whoamiWithToken', () => {
  test('returns scope info for a valid token using that token, not a stored link', async () => {
    const calls = fakeTransport(routeTable([['GET', ENDPOINTS.WHOAMI, ok(WHOAMI)]]));
    assert.deepEqual(await texposit.whoamiWithToken('pasted-token'), WHOAMI);
    assert.equal(calls[0].headers.Authorization, 'Bearer pasted-token');
  });

  test('rejects an invalid pasted token with the API\'s own message', async () => {
    fakeTransport(routeTable([['GET', ENDPOINTS.WHOAMI, [401, ERROR_BODIES.BAD_TOKEN]]]));
    await rejects(texposit.whoamiWithToken('nope'), 401, /Invalid or revoked token/);
  });
});

describe('projects', () => {
  test('listProjects returns the recorded project summaries (uuid, name, role, main_file)', async () => {
    fakeTransport(routeTable([['GET', ENDPOINTS.PROJECTS, ok(PROJECTS)]]));
    assert.deepEqual(await texposit.listProjects(DISCORD_USER_ID), PROJECTS.projects);
  });

  test('createProject posts the name and returns { uuid, name }', async () => {
    const calls = fakeTransport(routeTable([['POST', ENDPOINTS.PROJECTS, created({ uuid: PROJECT_UUID, name: 'New' })]]));
    assert.deepEqual(await texposit.createProject(DISCORD_USER_ID, 'New'), { uuid: PROJECT_UUID, name: 'New' });
    assert.deepEqual(calls[0].data, { name: 'New' });
  });

  test('createProject with a read-only token surfaces the 403 text', async () => {
    fakeTransport(routeTable([['POST', ENDPOINTS.PROJECTS, [403, ERROR_BODIES.READ_ONLY]]]));
    await rejects(texposit.createProject(DISCORD_USER_ID, 'x'), 403, /read-only/);
  });

  describe('resolveProjectUuid', () => {
    test('passes a UUID through with no request, in any case', async () => {
      const calls = fakeTransport(() => ok({}));
      assert.equal(await texposit.resolveProjectUuid(DISCORD_USER_ID, PROJECT_UUID.toUpperCase()), PROJECT_UUID.toUpperCase());
      assert.equal(calls.length, 0);
    });

    test('resolves an exact name, case-insensitively', async () => {
      fakeTransport(routeTable([['GET', ENDPOINTS.PROJECTS, ok(PROJECTS)]]));
      assert.equal(await texposit.resolveProjectUuid(DISCORD_USER_ID, '  scratch PAPER '), PROJECT_UUID);
    });

    test('falls back to a partial name match', async () => {
      fakeTransport(routeTable([['GET', ENDPOINTS.PROJECTS, ok(PROJECTS)]]));
      assert.equal(await texposit.resolveProjectUuid(DISCORD_USER_ID, 'scratch'), PROJECT_UUID);
    });

    test('prefers an exact name over an earlier partial match', async () => {
      const projects = { projects: [{ uuid: 'a', name: 'Thesis draft' }, { uuid: PROJECT_UUID, name: 'Thesis' }] };
      fakeTransport(routeTable([['GET', ENDPOINTS.PROJECTS, ok(projects)]]));
      assert.equal(await texposit.resolveProjectUuid(DISCORD_USER_ID, 'Thesis'), PROJECT_UUID);
    });

    test('an unknown name is a 404 listing the shared project names', async () => {
      fakeTransport(routeTable([['GET', ENDPOINTS.PROJECTS, ok(PROJECTS)]]));
      await rejects(texposit.resolveProjectUuid(DISCORD_USER_ID, 'Ghost'), 404, new RegExp(`No shared project matches "Ghost"\\. Shared projects: ${PROJECT_NAME}`));
    });

    test('with nothing shared the 404 says (none)', async () => {
      fakeTransport(routeTable([['GET', ENDPOINTS.PROJECTS, ok({ projects: [] })]]));
      await rejects(texposit.resolveProjectUuid(DISCORD_USER_ID, 'Ghost'), 404, /\(none\)/);
    });

    test('a missing, blank or non-string project is a validation error, not a TypeError', async () => {
      for (const bad of [undefined, null, '', '   ', 42]) {
        await assert.rejects(texposit.resolveProjectUuid(DISCORD_USER_ID, bad), TexpositValidationError, `project=${JSON.stringify(bad)}`);
      }
    });
  });
});

describe('listFiles', () => {
  test('returns the recorded path list for the project', async () => {
    const calls = fakeTransport(routeTable([['GET', PROJECT_FILES, ok(FILES)]]));
    assert.deepEqual(await texposit.listFiles(DISCORD_USER_ID, PROJECT_UUID), FILES.files);
    assert.equal(calls[0].path, `/api/external/projects/${PROJECT_UUID}/files`);
  });

  test('an unknown project is the API\'s 404 "Project not found."', async () => {
    fakeTransport(routeTable([['GET', PROJECT_FILES, [404, ERROR_BODIES.PROJECT_NOT_FOUND]]]));
    await rejects(texposit.listFiles(DISCORD_USER_ID, PROJECT_UUID), 404, /^Project not found\.$/);
  });
});

describe('readFile', () => {
  test('requests ?path= and returns the content string', async () => {
    const calls = fakeTransport(routeTable([['GET', PROJECT_FILE, ok(fileBody(MAIN_TEX))]]));
    assert.equal(await texposit.readFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex'), MAIN_TEX);
    assert.deepEqual(calls[0].params, { path: 'main.tex' });
  });

  test('a missing file is a 404 that lists the files that do exist', async () => {
    fakeTransport(routeTable([
      ['GET', PROJECT_FILE, [404, ERROR_BODIES.FILE_NOT_FOUND]],
      ['GET', PROJECT_FILES, ok(FILES)],
    ]));
    await rejects(texposit.readFile(DISCORD_USER_ID, PROJECT_UUID, 'mian.tex'), 404,
      /File not found\. Files in this project: main\.tex, chapters\/intro\.tex\./);
  });

  test('a missing project stays "Project not found." and does not trigger a file listing', async () => {
    const calls = fakeTransport(routeTable([['GET', PROJECT_FILE, [404, ERROR_BODIES.PROJECT_NOT_FOUND]]]));
    await rejects(texposit.readFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex'), 404, /^Project not found\.$/);
    assert.equal(calls.length, 1);
  });

  test('if listing the files also fails, the original 404 is what the caller gets', async () => {
    fakeTransport(routeTable([
      ['GET', PROJECT_FILE, [404, ERROR_BODIES.FILE_NOT_FOUND]],
      ['GET', PROJECT_FILES, [429, ERROR_BODIES.RATE_LIMITED]],
    ]));
    await rejects(texposit.readFile(DISCORD_USER_ID, PROJECT_UUID, 'x.tex'), 404, /^File not found\.$/);
  });

  test('a missing path query is the API\'s 400 text', async () => {
    fakeTransport(routeTable([['GET', PROJECT_FILE, [400, ERROR_BODIES.MISSING_PATH]]]));
    await rejects(texposit.readFile(DISCORD_USER_ID, PROJECT_UUID, undefined), 400, /Missing path query parameter/);
  });

  test('an empty body is re-read once before it is believed (transient empty read)', async () => {
    mock.method(console, 'error', () => {});
    let reads = 0;
    fakeTransport(routeTable([['GET', PROJECT_FILE, () => ok(fileBody(++reads === 1 ? '' : MAIN_TEX))]]));
    assert.equal(await texposit.readFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex'), MAIN_TEX);
    assert.equal(reads, 2);
    assert.equal(console.error.mock.callCount(), 0);
  });

  test('a file that is empty on both reads is returned empty and logged', async () => {
    mock.method(console, 'error', () => {});
    fakeTransport(routeTable([['GET', PROJECT_FILE, ok(fileBody(''))]]));
    assert.equal(await texposit.readFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex'), '');
    assert.match(console.error.mock.calls[0].arguments[0], /read empty twice/);
  });
});

describe('getFileVersion', () => {
  test('is the newest commit hash from the file\'s history (the API lists newest first)', async () => {
    const calls = fakeTransport(routeTable([['GET', PROJECT_HISTORY, ok(historyBody(VERSION_2, VERSION_1))]]));
    assert.equal(await texposit.getFileVersion(DISCORD_USER_ID, PROJECT_UUID, 'main.tex'), VERSION_2);
    assert.deepEqual(calls[0].params, { path: 'main.tex' });
  });

  test('is null for a path with no history (the API answers 200 with an empty list)', async () => {
    fakeTransport(routeTable([['GET', PROJECT_HISTORY, ok({ history: [] })]]));
    assert.equal(await texposit.getFileVersion(DISCORD_USER_ID, PROJECT_UUID, 'ghost.tex'), null);
  });
});

describe('readFileVersioned', () => {
  test('returns content, version and line counts in one object', async () => {
    fakeTransport(routeTable([
      ['GET', PROJECT_HISTORY, ok(historyBody(VERSION_1))],
      ['GET', PROJECT_FILE, ok(fileBody(MAIN_TEX))],
    ]));
    assert.deepEqual(await texposit.readFileVersioned(DISCORD_USER_ID, PROJECT_UUID, 'main.tex'), {
      path: 'main.tex', version: VERSION_1, content: MAIN_TEX, start_line: 1, end_line: 4, total_lines: 4, truncated: false,
    });
  });

  test('fetches the version before the content so a racing edit can only make the version stale, never newer', async () => {
    const calls = fakeTransport(routeTable([
      ['GET', PROJECT_HISTORY, ok(historyBody(VERSION_1))],
      ['GET', PROJECT_FILE, ok(fileBody(MAIN_TEX))],
    ]));
    await texposit.readFileVersioned(DISCORD_USER_ID, PROJECT_UUID, 'main.tex');
    assert.deepEqual(calls.map(c => c.path), [PROJECT_HISTORY, PROJECT_FILE]);
  });

  test('applies line range and numbering options', async () => {
    fakeTransport(routeTable([
      ['GET', PROJECT_HISTORY, ok(historyBody(VERSION_1))],
      ['GET', PROJECT_FILE, ok(fileBody(MAIN_TEX))],
    ]));
    const view = await texposit.readFileVersioned(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', { startLine: 3, endLine: 3, lineNumbers: true });
    assert.equal(view.content, '3: Hello world');
    assert.equal(view.total_lines, 4);
  });

  test('reading a missing file lists the real files (history is empty, content 404s)', async () => {
    fakeTransport(routeTable([
      ['GET', PROJECT_HISTORY, ok({ history: [] })],
      ['GET', PROJECT_FILE, [404, ERROR_BODIES.FILE_NOT_FOUND]],
      ['GET', PROJECT_FILES, ok(FILES)],
    ]));
    await rejects(texposit.readFileVersioned(DISCORD_USER_ID, PROJECT_UUID, 'nope.tex'), 404, /Files in this project: main\.tex/);
  });
});

describe('editFile', () => {
  const replaceEdit = { type: 'replace', search: 'Hello world', replace: 'Hello Sissy' };
  const editRoutes = (editReply = ok({ results: [EDIT_OK_RESULT] })) => routeTable([
    ['POST', PROJECT_EDITS, editReply],
    ['GET', PROJECT_HISTORY, ok(historyBody(VERSION_2, VERSION_1))],
  ]);

  test('sends the edits with "file" injected, and returns a slim summary plus the new version', async () => {
    const calls = fakeTransport(editRoutes());
    const result = await texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [replaceEdit]);
    assert.deepEqual(editBodies(calls), [{ edits: [{ ...replaceEdit, file: 'main.tex' }] }]);
    assert.equal(result.version, VERSION_2);
    assert.equal(result.path, 'main.tex');
    assert.deepEqual(result.edits, [{
      index: 1, type: 'replace', file: 'main.tex', success: true, error: undefined,
      start_line: 3, end_line: 3, old_text: 'Hello world', new_text: 'Hello Sissy',
    }]);
    assert.ok(!JSON.stringify(result).includes('patch_text'), 'full-file payload must not reach the model');
  });

  test('overrides a model-supplied "file" so one call can never touch another file', async () => {
    const calls = fakeTransport(editRoutes());
    await texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [{ ...replaceEdit, file: 'secret.tex' }]);
    assert.equal(editBodies(calls)[0].edits[0].file, 'main.tex');
  });

  test('invalid edits are rejected locally: nothing is sent at all', async () => {
    const calls = fakeTransport(editRoutes());
    await assert.rejects(
      texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [{ type: 'delete', search: 'Hello world' }]),
      TexpositValidationError);
    assert.equal(calls.length, 0);
  });

  test('a stale base_version is a 412 conflict and the edit endpoint is never called', async () => {
    const calls = fakeTransport(editRoutes());
    await assert.rejects(
      texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [replaceEdit], { baseVersion: VERSION_1 }),
      err => err instanceof TexpositConflictError && err.status === 412
        && err.message.includes(VERSION_1) && err.message.includes(VERSION_2) && /NOT applied/.test(err.message));
    assert.deepEqual(editBodies(calls), []);
  });

  test('a matching base_version lets the edit through', async () => {
    const calls = fakeTransport(editRoutes());
    await texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [replaceEdit], { baseVersion: VERSION_2 });
    assert.equal(editBodies(calls).length, 1);
  });

  test('without base_version no extra history request is made before the edit', async () => {
    const calls = fakeTransport(editRoutes());
    await texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [replaceEdit]);
    assert.deepEqual(calls.map(c => c.path), [PROJECT_EDITS, PROJECT_HISTORY]);
  });

  test('a 422 with a failed search becomes a TexpositEditError carrying the server\'s exact message', async () => {
    fakeTransport(editRoutes([422, { results: [EDIT_FAILED_RESULT] }]));
    await assert.rejects(
      texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [replaceEdit]),
      err => err instanceof TexpositEditError && err.status === 422 && err.appliedCount === 0
        && err.failures[0].error === SEARCH_NOT_FOUND_ERROR && err.message.includes(SEARCH_NOT_FOUND_ERROR)
        && err.request.path === PROJECT_EDITS);
  });

  test('a partially applied batch reports which edit failed and how many were already saved', async () => {
    fakeTransport(editRoutes([422, { results: [EDIT_OK_RESULT, EDIT_FAILED_RESULT] }]));
    await assert.rejects(
      texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [replaceEdit, { ...replaceEdit, search: 'zzz' }]),
      err => err instanceof TexpositEditError && err.appliedCount === 1 && err.failures.length === 1
        && err.failures[0].index === 1 && /^1 of 2 edit\(s\) failed; 1 applied and already saved/.test(err.message));
  });

  test('other statuses from the edit endpoint stay plain TexpositApiErrors with the API text', async () => {
    fakeTransport(editRoutes([403, ERROR_BODIES.READ_ONLY]));
    await rejects(texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [replaceEdit]), 403, /read-only/);
    mock.restoreAll(); linkUser();
    fakeTransport(editRoutes([404, ERROR_BODIES.PROJECT_NOT_FOUND]));
    await rejects(texposit.editFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', [replaceEdit]), 404, /Project not found/);
  });
});

describe('writeFile', () => {
  const NEW_CONTENT = '\\documentclass{article}\n\\begin{document}\nRewritten\n\\end{document}\n';
  const writeRoutes = ({ file = ok(fileBody(MAIN_TEX)), edits = ok({ results: [EDIT_OK_RESULT] }) } = {}) => routeTable([
    ['GET', PROJECT_FILE, file],
    ['POST', PROJECT_EDITS, edits],
    ['GET', PROJECT_HISTORY, ok(historyBody(VERSION_2, VERSION_1))],
  ]);

  test('replaces an existing file via a "replace" whose search is the entire current text', async () => {
    const calls = fakeTransport(writeRoutes());
    const result = await texposit.writeFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', NEW_CONTENT);
    assert.deepEqual(editBodies(calls), [{ edits: [{ type: 'replace', file: 'main.tex', search: MAIN_TEX, replace: NEW_CONTENT }] }]);
    assert.deepEqual(result, { path: 'main.tex', changed: true, created: false, version: VERSION_2 });
  });

  test('never sends a "write" edit over existing content (the server answers 422: ' + WRITE_OVER_EXISTING_ERROR.slice(0, 30) + '...)', async () => {
    const calls = fakeTransport(writeRoutes());
    await texposit.writeFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', NEW_CONTENT);
    assert.ok(editBodies(calls).every(body => body.edits.every(e => e.type !== 'write')));
  });

  test('creates a file that does not exist with a "write" edit', async () => {
    const calls = fakeTransport(writeRoutes({ file: [404, ERROR_BODIES.FILE_NOT_FOUND] }));
    const result = await texposit.writeFile(DISCORD_USER_ID, PROJECT_UUID, 'chapters/new.tex', 'hi\n');
    assert.deepEqual(editBodies(calls), [{ edits: [{ type: 'write', file: 'chapters/new.tex', replace: 'hi\n' }] }]);
    assert.deepEqual(result, { path: 'chapters/new.tex', changed: true, created: true, version: VERSION_2 });
  });

  test('fills an existing but empty file with a "write" edit (the only case the server allows)', async () => {
    mock.method(console, 'error', () => {});
    const calls = fakeTransport(writeRoutes({ file: ok(fileBody('  \n')) }));
    const result = await texposit.writeFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', NEW_CONTENT);
    assert.equal(editBodies(calls)[0].edits[0].type, 'write');
    assert.equal(result.created, false);
  });

  test('identical content is a no-op: no edit is sent', async () => {
    const calls = fakeTransport(writeRoutes());
    const result = await texposit.writeFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', MAIN_TEX);
    assert.deepEqual(result, { path: 'main.tex', changed: false, created: false, version: VERSION_2 });
    assert.deepEqual(editBodies(calls), []);
  });

  test('a stale base_version is a conflict and nothing is written', async () => {
    const calls = fakeTransport(writeRoutes());
    await assert.rejects(
      texposit.writeFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', NEW_CONTENT, { baseVersion: VERSION_1 }),
      TexpositConflictError);
    assert.deepEqual(editBodies(calls), []);
  });

  test('a collaborator changing the file between read and write makes the search miss: loud 422, not a silent overwrite', async () => {
    fakeTransport(writeRoutes({ edits: [422, { results: [EDIT_FAILED_RESULT] }] }));
    await assert.rejects(
      texposit.writeFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', NEW_CONTENT),
      err => err instanceof TexpositEditError && err.message.includes('not found exactly'));
  });

  test('a read failure that is not "file missing" (e.g. 403) aborts instead of creating the file', async () => {
    const calls = fakeTransport(writeRoutes({ file: [403, ERROR_BODIES.READ_ONLY] }));
    await rejects(texposit.writeFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', NEW_CONTENT), 403, /read-only/);
    assert.deepEqual(editBodies(calls), []);
  });

  test('non-string content is rejected before any request', async () => {
    const calls = fakeTransport(writeRoutes());
    for (const bad of [undefined, null, 42, { text: 'x' }]) {
      await assert.rejects(texposit.writeFile(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', bad), TexpositValidationError);
    }
    assert.equal(calls.length, 0);
  });
});

describe('createComment', () => {
  const commentRoutes = (reply = created(COMMENT_CREATED)) => routeTable([
    ['GET', PROJECT_FILES, ok(FILES)],
    ['POST', PROJECT_COMMENTS, reply],
  ]);

  test('posts filename, text and start_line and returns the created comment (uuid included)', async () => {
    const calls = fakeTransport(commentRoutes());
    const comment = await texposit.createComment(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', 'probe comment', 2);
    assert.equal(comment.uuid, COMMENT_CREATED.uuid);
    assert.deepEqual(calls.find(c => c.path === PROJECT_COMMENTS).data, { filename: 'main.tex', text: 'probe comment', start_line: 2 });
  });

  test('without a line the field is left out of the JSON so the server default (top of file) applies', async () => {
    const calls = fakeTransport(commentRoutes());
    await texposit.createComment(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', 'x');
    assert.equal(JSON.stringify(calls.find(c => c.path === PROJECT_COMMENTS).data), '{"filename":"main.tex","text":"x"}');
  });

  test('a filename that is not in the project is refused with the real file list (the server would accept and orphan it)', async () => {
    const calls = fakeTransport(commentRoutes());
    await rejects(texposit.createComment(DISCORD_USER_ID, PROJECT_UUID, 'ghost.tex', 'x'), 404,
      /File "ghost\.tex" does not exist.*comment was not posted\. Files in this project: main\.tex, chapters\/intro\.tex\./);
    assert.ok(!calls.some(c => c.path === PROJECT_COMMENTS), 'no comment request may be sent');
  });

  test('a read-only token gets the 403 text from the comment endpoint', async () => {
    fakeTransport(commentRoutes([403, ERROR_BODIES.READ_ONLY]));
    await rejects(texposit.createComment(DISCORD_USER_ID, PROJECT_UUID, 'main.tex', 'x'), 403, /read-only/);
  });
});

describe('getShareLink', () => {
  test('defaults to a view link and returns just the URL', async () => {
    const calls = fakeTransport(routeTable([['POST', ENDPOINTS.shareLink(PROJECT_UUID), ok({ mode: 'view', url: `${PUBLIC_URL}/view/${PROJECT_UUID}` })]]));
    assert.equal(await texposit.getShareLink(DISCORD_USER_ID, PROJECT_UUID), `${PUBLIC_URL}/view/${PROJECT_UUID}`);
    assert.deepEqual(calls[0].data, { mode: 'view' });
  });

  test('passes review mode through', async () => {
    const calls = fakeTransport(routeTable([['POST', ENDPOINTS.shareLink(PROJECT_UUID), ok({ mode: 'review', url: 'u' })]]));
    await texposit.getShareLink(DISCORD_USER_ID, PROJECT_UUID, 'review');
    assert.deepEqual(calls[0].data, { mode: 'review' });
  });
});
