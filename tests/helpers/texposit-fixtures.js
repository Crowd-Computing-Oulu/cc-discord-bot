// Response bodies recorded from TeXposit's real external API (app/integrations/api.py
// run from source, Dec 2026) plus a fake transport for src/texposit.js. Shapes are
// verbatim from the server; long values (patch_text, avatars, timestamps) are trimmed.
import { mock } from 'node:test';
import axios, { AxiosError } from 'axios';
import db from '../../src/database.js';

export const DISCORD_USER_ID = '339825173576286219';
export const TOKEN = 'scratch-rw-token';
export const PROJECT_UUID = '97cadab7-3e5d-4fa2-aa6c-8cdabb4a3bde';
export const PROJECT_NAME = 'Scratch Paper';
export const MAIN_TEX = '\\documentclass{article}\n\\begin{document}\nHello world\n\\end{document}\n';
export const VERSION_1 = '3b8f5d3aec0c9cc0aa57eaf75f854d32533a2bc6';
export const VERSION_2 = 'd40eeaea5c5659336fd947a05edb109127afdd98';

const HTTP_OK = 200;
const HTTP_CREATED = 201;

export const WHOAMI = { all_projects: true, app: 'sissy', scope: 'read_write' };
export const PROJECTS = {
  projects: [{ main_file: 'main.tex', name: PROJECT_NAME, role: 'owner', uuid: PROJECT_UUID }],
};
export const FILES = { files: ['main.tex', 'chapters/intro.tex'] };
export const fileBody = (content, path = 'main.tex') => ({ content, path });
export const historyBody = (...hashes) => ({
  history: hashes.map(hash => ({
    approved_by: null, author_email: 'app+sissy@external.texposit', author_name: 'Sissy',
    edit_type: 'replace', hash, source: 'external_app', timestamp: '2026-12-14T14:17:15+02:00',
  })),
});
export const EDIT_OK_RESULT = {
  end_col: 12, end_line: 3, file: 'main.tex', old_text: 'Hello world', replace_text: 'Hello Sissy',
  start_col: 1, start_line: 3, success: true,
  new_text: '\\documentclass{article}\n\\begin{document}\nHello Sissy\n\\end{document}\n',
  patch_text: '@@ -25,19 +25,19 @@\n ent%7D%0A\n-Hello world\n+Hello Sissy\n',
};
export const SEARCH_NOT_FOUND_ERROR =
  "Search text for 'main.tex' not found exactly. This is often due to mismatched indentation or line breaks. " +
  "PLEASE READ THE FILE AGAIN to get the exact text, or use 'replace_lines' with coordinates.";
export const EDIT_FAILED_RESULT = { error: SEARCH_NOT_FOUND_ERROR, file: 'main.tex', success: false };
export const WRITE_OVER_EXISTING_ERROR =
  "Edit rejected: 'write' replaces the whole file and is only allowed for new or empty files. " +
  'This file already has content. Use \'replace\' edits with a small unique \'search\' text ' +
  "(or 'replace_lines' after read_file) to change only what needs changing.";
export const COMMENT_CREATED = {
  author: { displayname: 'Scratch Owner', email: 'owner@scratch.test', is_ai: false, uuid: '55b232b9-97e9-4260-b700-3cf6f61acf46' },
  end_col: 0, end_line: 0, filename: 'main.tex', id: 1, is_resolved: false, is_todo: false, replies: [],
  start_col: 0, start_line: 2, text: "(Created by 'Sissy') probe comment",
  uuid: '4fb387b1-f71f-4829-85af-689372f0e64f',
};
export const ERROR_BODIES = {
  FILE_NOT_FOUND: { error: 'File not found.' },
  PROJECT_NOT_FOUND: { error: 'Project not found.' },
  MISSING_PATH: { error: 'Missing path query parameter.' },
  READ_ONLY: { error: 'This token is read-only.' },
  BAD_TOKEN: { error: 'Invalid or revoked token.' },
  RATE_LIMITED: { error: 'Rate limit exceeded. Please slow down.' },
  EMPTY_EDITS: { error: "Missing non-empty 'edits' list." },
};

export function axiosError(status, body) {
  const response = { status, data: body, headers: {}, config: {} };
  return new AxiosError(`Request failed with status code ${status}`, AxiosError.ERR_BAD_REQUEST, {}, {}, response);
}

export function networkError(code = 'ECONNREFUSED') {
  return new AxiosError(`connect ${code} 127.0.0.1:8080`, code, {}, {});
}

// Replaces axios.request with `handler(call) -> [status, body]` (or throws a transport
// error) and returns the recorded calls: [{ method, path, params, data, headers }].
// Non-2xx statuses become the same AxiosError axios raises for them.
export function fakeTransport(handler) {
  const calls = [];
  mock.method(axios, 'request', async config => {
    const call = {
      method: config.method, path: new URL(config.url).pathname, params: config.params,
      data: config.data, headers: config.headers,
    };
    calls.push(call);
    const [status, body] = await handler(call);
    if (status >= 400) throw axiosError(status, body);
    return { status, data: body };
  });
  return calls;
}

// Routes a call to the first matching [method, path, reply] entry; unmatched calls fail the test loudly.
export function routeTable(routes) {
  return call => {
    const route = routes.find(([method, path]) => method === call.method && path === call.path);
    if (!route) throw new Error(`Unexpected request in test: ${call.method} ${call.path}`);
    const [, , reply] = route;
    return typeof reply === 'function' ? reply(call) : reply;
  };
}

export const ok = body => [HTTP_OK, body];
export const created = body => [HTTP_CREATED, body];

export function linkUser(token = TOKEN) {
  mock.method(db.TexpositLink, 'findByPk', async () => ({ userId: DISCORD_USER_ID, token, scope: 'read_write' }));
}

export function unlinkedUser() {
  mock.method(db.TexpositLink, 'findByPk', async () => null);
}
