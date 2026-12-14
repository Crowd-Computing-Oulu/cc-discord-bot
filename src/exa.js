import axios from 'axios';

// Exa web search + page contents (https://docs.exa.ai). Key: EXA_APIKEY.
const EXA_API_BASE = 'https://api.exa.ai';
const EXA_SEARCH_PATH = '/search';
const EXA_CONTENTS_PATH = '/contents';
const EXA_KEY_HEADER = 'x-api-key';
const EXA_SEARCH_TYPE = 'auto';
const EXA_REQUEST_TIMEOUT_MS = 20000;

export const EXA_DEFAULT_RESULTS = 5;
export const EXA_MAX_RESULTS = 10;
export const EXA_SEARCH_TEXT_CHARS = 2000;
export const EXA_PAGE_TEXT_CHARS = 10000;

const HTTP_UNAUTHORIZED = 401;
const HTTP_PAYMENT_REQUIRED = 402;
const HTTP_RATE_LIMITED = 429;

const STATUS_HINTS = {
  [HTTP_UNAUTHORIZED]: 'EXA_APIKEY is invalid or missing',
  [HTTP_PAYMENT_REQUIRED]: 'Exa credits are exhausted; top up at dashboard.exa.ai',
  [HTTP_RATE_LIMITED]: 'Exa rate limit hit; retry shortly',
};

export class ExaError extends Error {
  constructor(message, { status = null, body = null } = {}) {
    super(message);
    this.name = 'ExaError';
    this.status = status;
    this.body = body;
  }
}

function requireKey(apiKey) {
  if (!apiKey) throw new ExaError(STATUS_HINTS[HTTP_UNAUTHORIZED]);
  return { [EXA_KEY_HEADER]: apiKey, 'Content-Type': 'application/json' };
}

// Turns an axios failure into an ExaError that tells the LLM what went wrong.
function toExaError(err) {
  const status = err.response?.status ?? null;
  const body = err.response?.data ?? null;
  if (status === null) return new ExaError(`Exa request failed: ${err.message}`);
  const detail = STATUS_HINTS[status] ?? body?.error ?? body?.message ?? 'request rejected';
  return new ExaError(`Exa HTTP ${status}: ${detail}`, { status, body });
}

async function postExa(path, payload, apiKey, http) {
  const headers = requireKey(apiKey);
  try {
    const res = await http.post(`${EXA_API_BASE}${path}`, payload, { headers, timeout: EXA_REQUEST_TIMEOUT_MS });
    return res.data;
  } catch (err) {
    throw toExaError(err);
  }
}

// Shape returned to the LLM: { results: [{ title, url, content, published }], sources, query }.
export async function exaSearch({ query, numResults = EXA_DEFAULT_RESULTS, apiKey = process.env.EXA_APIKEY, http = axios }) {
  const limit = Math.min(Math.max(1, numResults), EXA_MAX_RESULTS);
  const data = await postExa(EXA_SEARCH_PATH, {
    query,
    type: EXA_SEARCH_TYPE,
    numResults: limit,
    contents: { text: { maxCharacters: EXA_SEARCH_TEXT_CHARS } },
  }, apiKey, http);
  const items = data?.results ?? [];
  if (items.length === 0) return { message: 'No results found', query };
  const results = items.map(r => ({
    title: r.title,
    url: r.url,
    content: r.text || undefined,
    published: r.publishedDate || undefined,
  }));
  const sources = results.map((r, i) => `[${i + 1}] ${r.url}`).join('\n');
  return { results, sources, query };
}

// Page text as markdown-ish plain text, capped at EXA_PAGE_TEXT_CHARS.
export async function exaFetchPage({ url, apiKey = process.env.EXA_APIKEY, http = axios }) {
  const data = await postExa(EXA_CONTENTS_PATH, {
    urls: [url],
    text: { maxCharacters: EXA_PAGE_TEXT_CHARS },
  }, apiKey, http);
  const status = data?.statuses?.[0];
  if (status && status.status !== 'success') {
    throw new ExaError(`Exa could not fetch ${url}: ${status.error?.tag ?? status.status}`, { body: status });
  }
  return { url, content: data?.results?.[0]?.text ?? '' };
}
