// The texposit_* tools as the LLM uses them: executeTool -> src/tools.js handlers -> src/texposit.js,
// with only the HTTP transport faked (recorded response shapes, see helpers/texposit-fixtures.js).
import { test, describe, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import {
  DISCORD_USER_ID, PROJECT_UUID, PROJECT_NAME, MAIN_TEX, VERSION_1, VERSION_2, PROJECTS, FILES, fileBody, historyBody,
  EDIT_OK_RESULT, EDIT_FAILED_RESULT, SEARCH_NOT_FOUND_ERROR, COMMENT_CREATED, ERROR_BODIES,
  fakeTransport, routeTable, ok, created, linkUser, unlinkedUser,
} from './helpers/texposit-fixtures.js';

process.env.TEXPOSIT_BASE_URL = 'http://texposit.test:8080';
const { toolDefinitions, executeTool } = await import('../src/tools.js');
const { ENDPOINTS, REQUIRED_EDIT_FIELDS, TEXPOSIT_PARAM } = await import('../src/texposit-config.js');

const run = (name, args) => executeTool(name, args, null, DISCORD_USER_ID);
const definition = name => toolDefinitions.find(t => t.function.name === name)?.function;
const TEXPOSIT_TOOLS = toolDefinitions.map(t => t.function.name).filter(name => name.startsWith('texposit_'));

beforeEach(() => linkUser());
afterEach(() => mock.restoreAll());

describe('tool definitions', () => {
  test('the full set exists: projects, list/read/edit/write file, create project, comment, share link', () => {
    assert.deepEqual([...TEXPOSIT_TOOLS].sort(), [
      'texposit_comment', 'texposit_create_project', 'texposit_edit_file', 'texposit_list_files',
      'texposit_projects', 'texposit_read_file', 'texposit_share_link', 'texposit_write_file',
    ]);
  });

  test('every tool is dispatched by executeTool (not "unknown tool") and reports a missing connection clearly', async () => {
    unlinkedUser();
    for (const name of TEXPOSIT_TOOLS) {
      const result = await run(name, {
        project_uuid: PROJECT_UUID, path: 'main.tex', name: 'x', text: 'x', content: 'x', line: 1,
        edits: [{ type: 'replace', search: 'a', replace: 'b' }],
      });
      assert.match(result.error ?? '', /has not connected a TeXposit account.*\/texposit connect/, `${name} -> ${JSON.stringify(result)}`);
    }
  });

  test('no tool lets the model choose whose TeXposit account acts', () => {
    for (const name of TEXPOSIT_TOOLS) {
      const props = Object.keys(definition(name).parameters.properties);
      assert.ok(!props.some(p => /user/i.test(p)), `${name} exposes ${props}`);
    }
  });

  test('project_uuid and path are required wherever they select a file, with the shared precise descriptions', () => {
    for (const name of ['texposit_read_file', 'texposit_edit_file', 'texposit_write_file', 'texposit_comment']) {
      const { parameters } = definition(name);
      assert.ok(parameters.required.includes('project_uuid') && parameters.required.includes('path'), name);
      assert.equal(parameters.properties.project_uuid.description, TEXPOSIT_PARAM.PROJECT, name);
      assert.equal(parameters.properties.path.description, TEXPOSIT_PARAM.PATH, name);
    }
    assert.deepEqual(definition('texposit_list_files').parameters.required, ['project_uuid']);
  });

  test('texposit_edit_file offers exactly the edit types and fields the client validates (no write, has at_line)', () => {
    const item = definition('texposit_edit_file').parameters.properties.edits.items;
    assert.deepEqual(item.properties.type.enum, Object.keys(REQUIRED_EDIT_FIELDS));
    const allFields = new Set(Object.values(REQUIRED_EDIT_FIELDS).flat());
    for (const field of allFields) assert.ok(item.properties[field], `edit schema must declare ${field}`);
    assert.ok(item.properties.at_line, 'insert needs at_line, not start_line');
  });

  test('descriptions steer the model to the right tool and parameters', () => {
    assert.match(definition('texposit_projects').description, /"uuid".*project_uuid/s);
    assert.match(definition('texposit_edit_file').description, /texposit_write_file/);
    assert.match(definition('texposit_write_file').description, /ENTIRE content/);
    assert.match(definition('texposit_read_file').description, /version/);
    assert.match(definition('texposit_comment').description, /must exist/);
  });
});

describe('texposit_projects / texposit_list_files', () => {
  test('texposit_projects returns uuid, name, role and main_file', async () => {
    fakeTransport(routeTable([['GET', ENDPOINTS.PROJECTS, ok(PROJECTS)]]));
    assert.deepEqual(await run('texposit_projects', {}), { projects: PROJECTS.projects });
  });

  test('texposit_list_files accepts a project NAME and resolves it to the uuid', async () => {
    const calls = fakeTransport(routeTable([
      ['GET', ENDPOINTS.PROJECTS, ok(PROJECTS)],
      ['GET', ENDPOINTS.files(PROJECT_UUID), ok(FILES)],
    ]));
    assert.deepEqual(await run('texposit_list_files', { project_uuid: PROJECT_NAME }), { project_uuid: PROJECT_UUID, files: FILES.files });
    assert.equal(calls.at(-1).path, ENDPOINTS.files(PROJECT_UUID));
  });

  test('an unknown project name returns the shared project names as an error result', async () => {
    fakeTransport(routeTable([['GET', ENDPOINTS.PROJECTS, ok(PROJECTS)]]));
    const result = await run('texposit_list_files', { project_uuid: 'Nope' });
    assert.match(result.error, /^TeXposit 404: No shared project matches "Nope"\. Shared projects: Scratch Paper/);
  });

  test('a missing project_uuid argument is an actionable error result, not a thrown TypeError', async () => {
    const result = await run('texposit_list_files', {});
    assert.match(result.error, /^TeXposit 400: "project_uuid" is required/);
  });
});

describe('texposit_read_file', () => {
  const readRoutes = () => routeTable([
    ['GET', ENDPOINTS.history(PROJECT_UUID), ok(historyBody(VERSION_1))],
    ['GET', ENDPOINTS.file(PROJECT_UUID), ok(fileBody(MAIN_TEX))],
  ]);

  test('returns content, version, line counts and the resolved project uuid', async () => {
    fakeTransport(readRoutes());
    assert.deepEqual(await run('texposit_read_file', { project_uuid: PROJECT_UUID, path: 'main.tex' }), {
      project_uuid: PROJECT_UUID, path: 'main.tex', version: VERSION_1, content: MAIN_TEX,
      start_line: 1, end_line: 4, total_lines: 4, truncated: false,
    });
  });

  test('maps start_line / end_line / line_numbers onto the returned view', async () => {
    fakeTransport(readRoutes());
    const result = await run('texposit_read_file', { project_uuid: PROJECT_UUID, path: 'main.tex', start_line: 2, end_line: 3, line_numbers: true });
    assert.equal(result.content, '2: \\begin{document}\n3: Hello world');
    assert.deepEqual([result.start_line, result.end_line, result.total_lines], [2, 3, 4]);
  });

  test('a wrong path comes back as a 404 error that lists the real files (the original live failure)', async () => {
    fakeTransport(routeTable([
      ['GET', ENDPOINTS.history(PROJECT_UUID), ok({ history: [] })],
      ['GET', ENDPOINTS.file(PROJECT_UUID), [404, ERROR_BODIES.FILE_NOT_FOUND]],
      ['GET', ENDPOINTS.files(PROJECT_UUID), ok(FILES)],
    ]));
    const { error } = await run('texposit_read_file', { project_uuid: PROJECT_UUID, path: 'Main.tex' });
    assert.ok(error.startsWith(`TeXposit 404 on GET ${ENDPOINTS.file(PROJECT_UUID)}?path=Main.tex: File not found. Files in this project: main.tex, chapters/intro.tex.`), error);
    assert.match(error, /texposit_list_files/);
  });

  test('an out-of-range start_line is a clear validation error', async () => {
    fakeTransport(readRoutes());
    const { error } = await run('texposit_read_file', { project_uuid: PROJECT_UUID, path: 'main.tex', start_line: 50 });
    assert.match(error, /start_line 50 is past the end of the file \(4 lines\)/);
  });
});

describe('texposit_edit_file', () => {
  const editRoutes = reply => routeTable([
    ['POST', ENDPOINTS.edits(PROJECT_UUID), reply],
    ['GET', ENDPOINTS.history(PROJECT_UUID), ok(historyBody(VERSION_2, VERSION_1))],
  ]);
  const replaceArgs = { project_uuid: PROJECT_UUID, path: 'main.tex', edits: [{ type: 'replace', search: 'Hello world', replace: 'Hello Sissy' }] };

  test('applies the patch and returns per-edit results plus the new version', async () => {
    const calls = fakeTransport(editRoutes(ok({ results: [EDIT_OK_RESULT] })));
    const result = await run('texposit_edit_file', replaceArgs);
    assert.equal(result.project_uuid, PROJECT_UUID);
    assert.equal(result.version, VERSION_2);
    assert.equal(result.edits[0].success, true);
    assert.deepEqual(calls[0].data, { edits: [{ ...replaceArgs.edits[0], file: 'main.tex' }] });
  });

  test('base_version reaches the conflict check: a stale one is reported and nothing is edited', async () => {
    const calls = fakeTransport(editRoutes(ok({ results: [EDIT_OK_RESULT] })));
    const { error } = await run('texposit_edit_file', { ...replaceArgs, base_version: VERSION_1 });
    assert.match(error, /^TeXposit 412: "main\.tex" changed since you read it/);
    assert.ok(!calls.some(c => c.method === 'POST'));
  });

  test('a failed search returns the server\'s exact complaint with status 422 and the request, the original live failure', async () => {
    fakeTransport(editRoutes([422, { results: [EDIT_FAILED_RESULT] }]));
    const { error } = await run('texposit_edit_file', replaceArgs);
    assert.ok(error.startsWith(`TeXposit 422 on POST ${ENDPOINTS.edits(PROJECT_UUID)}: 1 of 1 edit(s) failed; 0 applied`), error);
    assert.ok(error.includes(SEARCH_NOT_FOUND_ERROR));
  });

  test('a delete given "search" instead of lines is refused before reaching TeXposit', async () => {
    const calls = fakeTransport(editRoutes(ok({ results: [EDIT_OK_RESULT] })));
    const { error } = await run('texposit_edit_file', { ...replaceArgs, edits: [{ type: 'delete', search: 'Hello world' }] });
    assert.match(error, /^TeXposit 400: Invalid edits, nothing was sent: edit #1: missing "start_line"; edit #1: missing "end_line"/);
    assert.equal(calls.length, 0);
  });

  test('a read-only grant comes back as 403 with the read-only explanation', async () => {
    fakeTransport(editRoutes([403, ERROR_BODIES.READ_ONLY]));
    const { error } = await run('texposit_edit_file', replaceArgs);
    assert.match(error, /^TeXposit 403 on POST .*: This token is read-only\. Not allowed: the user may have granted read-only access/);
  });
});

describe('texposit_write_file', () => {
  test('replaces the whole file and reports changed/created/version', async () => {
    const calls = fakeTransport(routeTable([
      ['GET', ENDPOINTS.file(PROJECT_UUID), ok(fileBody(MAIN_TEX))],
      ['POST', ENDPOINTS.edits(PROJECT_UUID), ok({ results: [EDIT_OK_RESULT] })],
      ['GET', ENDPOINTS.history(PROJECT_UUID), ok(historyBody(VERSION_2))],
    ]));
    const result = await run('texposit_write_file', { project_uuid: PROJECT_UUID, path: 'main.tex', content: 'new text\n' });
    assert.deepEqual(result, { project_uuid: PROJECT_UUID, path: 'main.tex', changed: true, created: false, version: VERSION_2 });
    assert.deepEqual(calls.find(c => c.method === 'POST').data.edits[0], { type: 'replace', file: 'main.tex', search: MAIN_TEX, replace: 'new text\n' });
  });

  test('a missing content argument is a clear validation error, not a crash', async () => {
    fakeTransport(routeTable([['GET', ENDPOINTS.file(PROJECT_UUID), ok(fileBody(MAIN_TEX))]]));
    const { error } = await run('texposit_write_file', { project_uuid: PROJECT_UUID, path: 'main.tex' });
    assert.match(error, /^TeXposit 400: "content" must be a string/);
  });
});

describe('texposit_comment', () => {
  test('posts the comment on an existing file and returns the comment uuid', async () => {
    const calls = fakeTransport(routeTable([
      ['GET', ENDPOINTS.files(PROJECT_UUID), ok(FILES)],
      ['POST', ENDPOINTS.comments(PROJECT_UUID), created(COMMENT_CREATED)],
    ]));
    const result = await run('texposit_comment', { project_uuid: PROJECT_UUID, path: 'main.tex', text: 'probe comment', line: 2 });
    assert.deepEqual(result, { success: true, comment_uuid: COMMENT_CREATED.uuid });
    assert.deepEqual(calls.at(-1).data, { filename: 'main.tex', text: 'probe comment', start_line: 2 });
  });

  test('commenting on a path that does not exist is refused with the real file list', async () => {
    fakeTransport(routeTable([['GET', ENDPOINTS.files(PROJECT_UUID), ok(FILES)]]));
    const { error } = await run('texposit_comment', { project_uuid: PROJECT_UUID, path: 'ghost.tex', text: 'x' });
    assert.match(error, /File "ghost\.tex" does not exist.*Files in this project: main\.tex, chapters\/intro\.tex\./);
  });
});

describe('texposit_create_project / texposit_share_link', () => {
  test('create returns the new project', async () => {
    fakeTransport(routeTable([['POST', ENDPOINTS.PROJECTS, created({ uuid: PROJECT_UUID, name: 'Paper' })]]));
    assert.deepEqual(await run('texposit_create_project', { name: 'Paper' }), { success: true, project: { uuid: PROJECT_UUID, name: 'Paper' } });
  });

  test('share link defaults to view mode and echoes the mode', async () => {
    fakeTransport(routeTable([['POST', ENDPOINTS.shareLink(PROJECT_UUID), ok({ mode: 'view', url: 'https://t.test/v' })]]));
    assert.deepEqual(await run('texposit_share_link', { project_uuid: PROJECT_UUID }), { url: 'https://t.test/v', mode: 'view' });
  });

  test('share link passes review mode through', async () => {
    const calls = fakeTransport(routeTable([['POST', ENDPOINTS.shareLink(PROJECT_UUID), ok({ mode: 'review', url: 'https://t.test/r' })]]));
    assert.deepEqual(await run('texposit_share_link', { project_uuid: PROJECT_UUID, mode: 'review' }), { url: 'https://t.test/r', mode: 'review' });
    assert.deepEqual(calls[0].data, { mode: 'review' });
  });
});

test('a bug that is not a TeXposit API failure propagates instead of being reported as an API error', async () => {
  mock.method(axios, 'request', async () => { throw new TypeError('bug in client'); });
  await assert.rejects(run('texposit_projects', {}), TypeError);
});
