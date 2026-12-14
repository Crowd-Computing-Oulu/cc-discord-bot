// Pure helpers for what goes to and comes back from TeXposit's file endpoints:
// validating model-supplied edits, summarising edit results, and slicing /
// numbering file content for the model. No network, no state.
import {
  EDIT_TYPE, REQUIRED_EDIT_FIELDS, LINE_FIELDS, MAX_READ_CHARS, RESULT_PREVIEW_CHARS,
} from './texposit-config.js';
import { TexpositValidationError } from './texposit-errors.js';

const MIN_LINE_NUMBER = 1;
const LINE_SEPARATOR = '\n';
const LINE_NUMBER_SEPARATOR = ': ';
const MODEL_EDIT_TYPES = Object.keys(REQUIRED_EDIT_FIELDS);

// Models often stringify numbers ("208"); anything not a whole number is returned unchanged.
function toLineNumber(value) {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isInteger(parsed) ? parsed : value;
}

function problemsWithEdit(edit) {
  if (typeof edit !== 'object' || edit === null) return ['is not an object'];
  if (!MODEL_EDIT_TYPES.includes(edit.type)) {
    return [`type must be one of ${MODEL_EDIT_TYPES.join(', ')} (got ${JSON.stringify(edit.type)})`];
  }
  const problems = [];
  for (const field of REQUIRED_EDIT_FIELDS[edit.type]) {
    if (edit[field] === undefined || edit[field] === null) problems.push(`missing "${field}"`);
  }
  if (edit.type === EDIT_TYPE.REPLACE && edit.search === '') problems.push('"search" must not be empty');
  for (const field of LINE_FIELDS) {
    if (edit[field] !== undefined && !(Number.isInteger(edit[field]) && edit[field] >= MIN_LINE_NUMBER)) {
      problems.push(`"${field}" must be a whole number >= ${MIN_LINE_NUMBER} (1-indexed)`);
    }
  }
  if (Number.isInteger(edit.start_line) && Number.isInteger(edit.end_line) && edit.end_line < edit.start_line) {
    problems.push('"end_line" must be >= "start_line"');
  }
  return problems;
}

// Returns the edits with line numbers normalised to integers, or throws one
// TexpositValidationError naming every problem in every edit (nothing is sent).
export function validateEdits(edits) {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new TexpositValidationError('"edits" must be a non-empty array of edit objects.');
  }
  const normalised = edits.map(edit => {
    if (typeof edit !== 'object' || edit === null) return edit;
    const copy = { ...edit };
    for (const field of LINE_FIELDS) {
      if (field in copy) copy[field] = toLineNumber(copy[field]);
    }
    return copy;
  });
  const problems = normalised.flatMap((edit, index) =>
    problemsWithEdit(edit).map(problem => `edit #${index + 1}: ${problem}`));
  if (problems.length > 0) {
    throw new TexpositValidationError(
      `Invalid edits, nothing was sent: ${problems.join('; ')}. ` +
      `Required fields per type: ${JSON.stringify(REQUIRED_EDIT_FIELDS)}.`);
  }
  return normalised;
}

const preview = text => (typeof text === 'string' && text.length > RESULT_PREVIEW_CHARS
  ? `${text.slice(0, RESULT_PREVIEW_CHARS)}…`
  : text);

// One entry per sent edit (results align with edits by index). Drops the server's
// full new_text/patch_text, which would put the entire file back into the model's context.
export function summariseEditResults(edits, results) {
  return results.map((result, index) => ({
    index: index + 1,
    type: edits[index]?.type,
    file: result.file,
    success: Boolean(result.success),
    error: result.error,
    start_line: result.start_line,
    end_line: result.end_line,
    old_text: preview(result.old_text),
    new_text: preview(result.replace_text),
  }));
}

// [{ index, type, file, error }] for every failed edit, for TexpositEditError.
export function editFailures(edits, results) {
  return results
    .map((result, index) => ({ result, index }))
    .filter(({ result }) => !result.success)
    .map(({ result, index }) => ({
      index, type: edits[index]?.type, file: result.file, error: result.error,
    }));
}

// Lines as TeXposit counts them: a trailing newline does not start another line.
export function splitLines(content) {
  const lines = content.split(LINE_SEPARATOR);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// The part of a file to show the model: an optional 1-indexed inclusive line range,
// optional "N: " line prefixes, capped at MAX_READ_CHARS (whole lines only).
export function viewContent(content, { startLine, endLine, lineNumbers = false } = {}) {
  const lines = splitLines(content);
  const total = lines.length;
  const first = startLine ?? MIN_LINE_NUMBER;
  const last = Math.min(endLine ?? total, total);
  if (first > total) {
    throw new TexpositValidationError(`start_line ${first} is past the end of the file (${total} lines).`);
  }
  if (last < first) {
    throw new TexpositValidationError(`end_line ${last} is before start_line ${first}.`);
  }
  const wholeFile = first === MIN_LINE_NUMBER && last === total;
  if (wholeFile && !lineNumbers && content.length <= MAX_READ_CHARS) {
    return { content, start_line: first, end_line: last, total_lines: total, truncated: false };
  }

  const shown = [];
  let chars = 0;
  for (let n = first; n <= last; n += 1) {
    const text = lineNumbers ? `${n}${LINE_NUMBER_SEPARATOR}${lines[n - 1]}` : lines[n - 1];
    if (shown.length > 0 && chars + text.length + 1 > MAX_READ_CHARS) break;
    shown.push(text);
    chars += text.length + 1;
  }
  const shownLast = first + shown.length - 1;
  return {
    content: shown.join(LINE_SEPARATOR),
    start_line: first,
    end_line: shownLast,
    total_lines: total,
    truncated: shownLast < last,
  };
}
