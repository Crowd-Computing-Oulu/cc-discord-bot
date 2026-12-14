import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateEdits, summariseEditResults, editFailures, splitLines, viewContent,
} from '../src/texposit-content.js';
import { MAX_READ_CHARS, RESULT_PREVIEW_CHARS } from '../src/texposit-config.js';
import { TexpositValidationError } from '../src/texposit-errors.js';
import { MAIN_TEX, EDIT_OK_RESULT, EDIT_FAILED_RESULT, SEARCH_NOT_FOUND_ERROR } from './helpers/texposit-fixtures.js';

describe('validateEdits', () => {
  test('accepts one well-formed edit of every model-facing type and leaves them unchanged', () => {
    const edits = [
      { type: 'replace', search: 'Hello world', replace: 'Hello' },
      { type: 'replace', search: 'gone', replace: '' },
      { type: 'replace_lines', start_line: 2, end_line: 3, replace: 'x' },
      { type: 'insert', at_line: 4, replace: 'y\n' },
      { type: 'delete', start_line: 1, end_line: 1 },
    ];
    assert.deepEqual(validateEdits(edits), edits);
  });

  test('converts stringified line numbers (a known model habit) to integers without mutating the input', () => {
    const input = [{ type: 'delete', start_line: '208', end_line: ' 210 ' }];
    const [out] = validateEdits(input);
    assert.deepEqual(out, { type: 'delete', start_line: 208, end_line: 210 });
    assert.equal(input[0].start_line, '208', 'input must not be mutated');
  });

  test('rejects a delete that carries "search" instead of line numbers (the server would silently delete line 1)', () => {
    assert.throws(
      () => validateEdits([{ type: 'delete', search: 'Hello world' }]),
      err => err instanceof TexpositValidationError
        && /edit #1: missing "start_line"/.test(err.message)
        && /missing "end_line"/.test(err.message)
        && /nothing was sent/i.test(err.message),
    );
  });

  test('rejects insert without at_line, replace without search, and replace_lines without replace', () => {
    for (const [edit, missing] of [
      [{ type: 'insert', replace: 'x' }, 'at_line'],
      [{ type: 'replace', replace: 'x' }, 'search'],
      [{ type: 'replace_lines', start_line: 1, end_line: 1 }, 'replace'],
    ]) {
      assert.throws(() => validateEdits([edit]), new RegExp(`missing "${missing}"`), `${edit.type} without ${missing}`);
    }
  });

  test('rejects an empty search, which would match everywhere', () => {
    assert.throws(() => validateEdits([{ type: 'replace', search: '', replace: 'x' }]), /"search" must not be empty/);
  });

  test('rejects the write type, unknown types and non-object edits', () => {
    assert.throws(() => validateEdits([{ type: 'write', replace: 'x' }]), /type must be one of replace, replace_lines, insert, delete \(got "write"\)/);
    assert.throws(() => validateEdits([{ type: 'frob' }]), /got "frob"/);
    assert.throws(() => validateEdits(['change the title']), /edit #1: is not an object/);
  });

  test('rejects zero, negative, fractional and reversed line numbers', () => {
    assert.throws(() => validateEdits([{ type: 'delete', start_line: 0, end_line: 1 }]), /"start_line" must be a whole number >= 1/);
    assert.throws(() => validateEdits([{ type: 'delete', start_line: 1, end_line: 1.5 }]), /"end_line" must be a whole number/);
    assert.throws(() => validateEdits([{ type: 'delete', start_line: 5, end_line: 2 }]), /"end_line" must be >= "start_line"/);
  });

  test('rejects a missing or empty edits list', () => {
    for (const bad of [undefined, null, [], 'x']) {
      assert.throws(() => validateEdits(bad), /"edits" must be a non-empty array/, `edits=${JSON.stringify(bad)}`);
    }
  });

  test('reports every problem of every edit in one message so the model can fix them together', () => {
    assert.throws(
      () => validateEdits([{ type: 'delete' }, { type: 'insert' }]),
      err => /edit #1: missing "start_line"/.test(err.message) && /edit #2: missing "at_line"/.test(err.message),
    );
  });
});

describe('summariseEditResults / editFailures', () => {
  const edits = [{ type: 'replace', search: 'Hello world' }, { type: 'replace', search: 'zzz' }];

  test('keeps outcome and locations but drops the full-file new_text and patch_text', () => {
    const [summary] = summariseEditResults(edits, [EDIT_OK_RESULT]);
    assert.deepEqual(summary, {
      index: 1, type: 'replace', file: 'main.tex', success: true, error: undefined,
      start_line: 3, end_line: 3, old_text: 'Hello world', new_text: 'Hello Sissy',
    });
    assert.ok(!('patch_text' in summary));
  });

  test('truncates long old/new text previews', () => {
    const long = 'x'.repeat(RESULT_PREVIEW_CHARS + 50);
    const [summary] = summariseEditResults(edits, [{ ...EDIT_OK_RESULT, old_text: long, replace_text: long }]);
    assert.equal(summary.old_text.length, RESULT_PREVIEW_CHARS + 1);
    assert.ok(summary.old_text.endsWith('…'));
  });

  test('reports failures with their position, type and the server error', () => {
    const results = [EDIT_OK_RESULT, EDIT_FAILED_RESULT];
    assert.deepEqual(editFailures(edits, results), [
      { index: 1, type: 'replace', file: 'main.tex', error: SEARCH_NOT_FOUND_ERROR },
    ]);
    const summaries = summariseEditResults(edits, results);
    assert.equal(summaries[1].success, false);
    assert.equal(summaries[1].error, SEARCH_NOT_FOUND_ERROR);
  });

  test('editFailures is empty when every edit succeeded', () => {
    assert.deepEqual(editFailures(edits, [EDIT_OK_RESULT, EDIT_OK_RESULT]), []);
  });
});

describe('splitLines', () => {
  test('does not count the line after a trailing newline', () => {
    assert.deepEqual(splitLines('a\nb\n'), ['a', 'b']);
    assert.deepEqual(splitLines('a\nb'), ['a', 'b']);
  });
  test('empty content is one empty line, not zero', () => {
    assert.deepEqual(splitLines(''), ['']);
  });
  test('keeps blank lines in the middle and at the end before the final newline', () => {
    assert.deepEqual(splitLines('a\n\nb\n\n'), ['a', '', 'b', '']);
  });
});

describe('viewContent', () => {
  test('returns the file untouched, with counts, when it fits', () => {
    assert.deepEqual(viewContent(MAIN_TEX), {
      content: MAIN_TEX, start_line: 1, end_line: 4, total_lines: 4, truncated: false,
    });
  });

  test('slices an inclusive 1-indexed line range', () => {
    const view = viewContent(MAIN_TEX, { startLine: 2, endLine: 3 });
    assert.equal(view.content, '\\begin{document}\nHello world');
    assert.deepEqual([view.start_line, view.end_line, view.total_lines, view.truncated], [2, 3, 4, false]);
  });

  test('prefixes "N: " using real file line numbers, also for a mid-file range', () => {
    assert.equal(viewContent(MAIN_TEX, { lineNumbers: true }).content,
      '1: \\documentclass{article}\n2: \\begin{document}\n3: Hello world\n4: \\end{document}');
    assert.equal(viewContent(MAIN_TEX, { startLine: 3, endLine: 3, lineNumbers: true }).content, '3: Hello world');
  });

  test('clamps an end_line past the end of the file', () => {
    assert.equal(viewContent(MAIN_TEX, { startLine: 4, endLine: 99 }).end_line, 4);
  });

  test('cuts at the size cap on a line boundary, flags truncated, and the rest is readable by range', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i + 1} ${'x'.repeat(50)}`);
    const content = lines.join('\n') + '\n';
    assert.ok(content.length > MAX_READ_CHARS);
    const first = viewContent(content);
    assert.equal(first.truncated, true);
    assert.ok(first.content.length <= MAX_READ_CHARS);
    assert.equal(first.content, lines.slice(0, first.end_line).join('\n'), 'cut must fall on a whole line');
    assert.equal(first.total_lines, 2000);
    const rest = viewContent(content, { startLine: first.end_line + 1 });
    assert.ok(rest.content.startsWith(lines[first.end_line]), 'continuation starts at the next line');
  });

  test('an explicit sub-range under the cap is not reported as truncated', () => {
    const content = Array.from({ length: 3000 }, (_, i) => `l${i}`).join('\n');
    assert.equal(viewContent(content, { startLine: 1, endLine: 10 }).truncated, false);
  });

  test('rejects a start_line past the end and an end_line before the start', () => {
    assert.throws(() => viewContent(MAIN_TEX, { startLine: 9 }), /start_line 9 is past the end of the file \(4 lines\)/);
    assert.throws(() => viewContent(MAIN_TEX, { startLine: 3, endLine: 2 }), /end_line 2 is before start_line 3/);
  });
});
