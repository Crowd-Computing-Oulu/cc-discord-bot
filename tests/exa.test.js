import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  exaSearch, exaFetchPage, ExaError,
  EXA_DEFAULT_RESULTS, EXA_MAX_RESULTS, EXA_SEARCH_TEXT_CHARS, EXA_PAGE_TEXT_CHARS,
} from '../src/exa.js';

const TEST_KEY = 'test-key';

// Response shapes copied from live Exa calls.
const SEARCH_RESPONSE = {
  requestId: 'abc',
  results: [
    { id: 'https://a.example/x.pdf', title: 'Computing Krippendorff’s Alpha', url: 'https://a.example/x.pdf', author: 'K', text: 'Systematic disagreement ...' },
    { id: 'https://b.example/post', title: 'Alpha for annotation', url: 'https://b.example/post', publishedDate: '2025-05-19T00:00:00.000Z', text: 'How to use alpha' },
  ],
};
const CONTENTS_RESPONSE = {
  results: [{ id: 'https://example.com', title: 'Example Domain', url: 'https://example.com', text: 'Example Domain\n\nThis domain is for use in documentation.' }],
  statuses: [{ id: 'https://example.com', status: 'success', source: 'cached' }],
};

// Fake axios: records every POST and replies with `reply` (a value, or an Error to throw).
function fakeHttp(reply) {
  const calls = [];
  return {
    calls,
    post: async (url, payload, config) => {
      calls.push({ url, payload, config });
      if (reply instanceof Error) throw reply;
      return { data: reply };
    },
  };
}

function axiosError(status, data) {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

describe('exaSearch', () => {
  test('posts the query with auto type, text excerpts and the api key header', async () => {
    const http = fakeHttp(SEARCH_RESPONSE);
    await exaSearch({ query: 'krippendorff', numResults: 3, apiKey: TEST_KEY, http });
    const [call] = http.calls;
    console.log('  request:', JSON.stringify(call));
    assert.equal(call.url, 'https://api.exa.ai/search');
    assert.equal(call.config.headers['x-api-key'], TEST_KEY);
    assert.equal(call.payload.query, 'krippendorff');
    assert.equal(call.payload.type, 'auto');
    assert.equal(call.payload.numResults, 3);
    assert.equal(call.payload.contents.text.maxCharacters, EXA_SEARCH_TEXT_CHARS);
  });

  test('maps results to title/url/content/published and builds a numbered sources block', async () => {
    const out = await exaSearch({ query: 'q', apiKey: TEST_KEY, http: fakeHttp(SEARCH_RESPONSE) });
    console.log('  output:', JSON.stringify(out));
    assert.equal(out.query, 'q');
    assert.deepEqual(out.results[0], { title: 'Computing Krippendorff’s Alpha', url: 'https://a.example/x.pdf', content: 'Systematic disagreement ...', published: undefined });
    assert.equal(out.results[1].published, '2025-05-19T00:00:00.000Z');
    assert.equal(out.sources, '[1] https://a.example/x.pdf\n[2] https://b.example/post');
  });

  test('clamps numResults into 1..EXA_MAX_RESULTS and defaults to EXA_DEFAULT_RESULTS', async () => {
    const http = fakeHttp(SEARCH_RESPONSE);
    await exaSearch({ query: 'q', numResults: 999, apiKey: TEST_KEY, http });
    await exaSearch({ query: 'q', numResults: 0, apiKey: TEST_KEY, http });
    await exaSearch({ query: 'q', apiKey: TEST_KEY, http });
    const sent = http.calls.map(c => c.payload.numResults);
    console.log('  numResults sent:', sent);
    assert.deepEqual(sent, [EXA_MAX_RESULTS, 1, EXA_DEFAULT_RESULTS]);
  });

  test('returns a "No results found" message for an empty result list', async () => {
    const out = await exaSearch({ query: 'zzz', apiKey: TEST_KEY, http: fakeHttp({ results: [] }) });
    assert.deepEqual(out, { message: 'No results found', query: 'zzz' });
  });

  test('throws ExaError without calling the API when the key is missing', async () => {
    const http = fakeHttp(SEARCH_RESPONSE);
    await assert.rejects(() => exaSearch({ query: 'q', apiKey: '', http }), err => {
      console.log('  error:', err.message);
      return err instanceof ExaError && /EXA_APIKEY/.test(err.message);
    });
    assert.equal(http.calls.length, 0);
  });

  for (const [status, expected] of [[401, /invalid or missing/], [402, /credits are exhausted/], [429, /rate limit/]]) {
    test(`maps HTTP ${status} to an actionable ExaError carrying status and body`, async () => {
      const body = { error: 'raw' };
      await assert.rejects(
        () => exaSearch({ query: 'q', apiKey: TEST_KEY, http: fakeHttp(axiosError(status, body)) }),
        err => {
          console.log('  error:', err.message);
          return err instanceof ExaError && err.status === status && expected.test(err.message) && err.body === body;
        },
      );
    });
  }

  test('falls back to the API error body for other statuses, and to the network message without a response', async () => {
    await assert.rejects(
      () => exaSearch({ query: 'q', apiKey: TEST_KEY, http: fakeHttp(axiosError(400, { error: 'bad numResults' })) }),
      err => err.status === 400 && /bad numResults/.test(err.message),
    );
    await assert.rejects(
      () => exaSearch({ query: 'q', apiKey: TEST_KEY, http: fakeHttp(new Error('timeout of 20000ms exceeded')) }),
      err => err instanceof ExaError && err.status === null && /timeout of 20000ms exceeded/.test(err.message),
    );
  });
});

describe('exaFetchPage', () => {
  test('posts the url with a text cap and returns the page text', async () => {
    const http = fakeHttp(CONTENTS_RESPONSE);
    const out = await exaFetchPage({ url: 'https://example.com', apiKey: TEST_KEY, http });
    const [call] = http.calls;
    console.log('  request:', JSON.stringify(call.payload), '→', JSON.stringify(out));
    assert.equal(call.url, 'https://api.exa.ai/contents');
    assert.deepEqual(call.payload, { urls: ['https://example.com'], text: { maxCharacters: EXA_PAGE_TEXT_CHARS } });
    assert.deepEqual(out, { url: 'https://example.com', content: 'Example Domain\n\nThis domain is for use in documentation.' });
  });

  test('throws ExaError when Exa reports the page could not be fetched', async () => {
    const failed = { results: [], statuses: [{ id: 'https://x.example', status: 'error', error: { tag: 'CRAWL_NOT_FOUND' } }] };
    await assert.rejects(
      () => exaFetchPage({ url: 'https://x.example', apiKey: TEST_KEY, http: fakeHttp(failed) }),
      err => {
        console.log('  error:', err.message);
        return err instanceof ExaError && /CRAWL_NOT_FOUND/.test(err.message);
      },
    );
  });

  test('returns empty content when the response has no results but no error status', async () => {
    const out = await exaFetchPage({ url: 'https://x.example', apiKey: TEST_KEY, http: fakeHttp({ results: [] }) });
    assert.deepEqual(out, { url: 'https://x.example', content: '' });
  });

  test('maps HTTP errors like search does', async () => {
    await assert.rejects(
      () => exaFetchPage({ url: 'https://x.example', apiKey: TEST_KEY, http: fakeHttp(axiosError(402, {})) }),
      err => err.status === 402 && /credits are exhausted/.test(err.message),
    );
  });
});
