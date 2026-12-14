import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fetchFrontPage, HN_DEFAULT_LIMIT, HN_MAX_LIMIT } from '../src/hackernews.js';

const STORIES = {
  101: { id: 101, title: 'A paper about crowds', url: 'https://example.org/crowds', score: 321, descendants: 88, by: 'pg' },
  102: { id: 102, title: 'Ask HN: how do you annotate?', score: 55, descendants: 12, by: 'alice' },
  103: null,
  104: { id: 104, title: 'Killed story', dead: true, score: 1, by: 'x' },
  105: { id: 105, title: 'Deleted story', deleted: true },
  106: { id: 106, title: 'Last good one', url: 'https://example.net/x', score: 9, by: 'bob' },
};

// Fake axios: records the URLs requested and serves the story table above.
function fakeHttp(topIds) {
  const requested = [];
  return {
    requested,
    get: async url => {
      requested.push(url);
      if (url.endsWith('/topstories.json')) return { data: topIds };
      const id = Number(/\/item\/(\d+)\.json$/.exec(url)[1]);
      return { data: STORIES[id] };
    },
  };
}

describe('fetchFrontPage', () => {
  test('returns stories in rank order with article and discussion URLs, skipping null/dead/deleted items', async () => {
    const http = fakeHttp([101, 102, 103, 104, 105, 106]);
    const stories = await fetchFrontPage({ limit: 10, http });
    console.log('  stories:', JSON.stringify(stories));
    assert.deepEqual(stories.map(s => s.id), [101, 102, 106]);
    assert.equal(stories[0].url, 'https://example.org/crowds');
    assert.equal(stories[0].discussion_url, 'https://news.ycombinator.com/item?id=101');
    assert.equal(stories[0].comments, 88);
  });

  test('text posts without an external URL fall back to the HN thread itself, and missing comment counts become 0', async () => {
    const stories = await fetchFrontPage({ limit: 2, http: fakeHttp([102, 106]) });
    assert.equal(stories[0].url, 'https://news.ycombinator.com/item?id=102');
    assert.equal(stories[1].comments, 0);
  });

  test('only fetches as many items as asked for', async () => {
    const http = fakeHttp([101, 102, 106]);
    await fetchFrontPage({ limit: 2, http });
    const itemRequests = http.requested.filter(u => u.includes('/item/'));
    assert.equal(itemRequests.length, 2, `requested: ${http.requested.join(', ')}`);
  });

  test('limit is clamped to [1, HN_MAX_LIMIT] and defaults to HN_DEFAULT_LIMIT', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => 101 + (i % 2));
    const countFor = async limit => (await fakeHttpCount(ids, limit));
    assert.equal(await countFor(0), 1);
    assert.equal(await countFor(9999), HN_MAX_LIMIT);
    assert.equal(await countFor(undefined), HN_DEFAULT_LIMIT);
  });

  test('network failures propagate to the caller instead of returning an empty page', async () => {
    const http = { get: async () => { throw new Error('ECONNRESET'); } };
    await assert.rejects(() => fetchFrontPage({ http }), /ECONNRESET/);
  });
});

async function fakeHttpCount(ids, limit) {
  const http = fakeHttp(ids);
  await fetchFrontPage({ limit, http });
  return http.requested.filter(u => u.includes('/item/')).length;
}
