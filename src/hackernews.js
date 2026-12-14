import axios from 'axios';

// Public Hacker News Firebase API (no key needed).
const HN_API_BASE = 'https://hacker-news.firebaseio.com/v0';
const HN_TOP_STORIES_PATH = '/topstories.json';
const HN_DISCUSSION_URL_BASE = 'https://news.ycombinator.com/item?id=';
const HN_REQUEST_TIMEOUT_MS = 10000;

export const HN_DEFAULT_LIMIT = 15;
export const HN_MAX_LIMIT = 30;

function hnItemPath(id) {
  return `/item/${id}.json`;
}

// One front-page story in the shape the tool returns. `url` is the linked
// article (or the HN thread itself for text posts such as Ask HN).
function toStory(item) {
  const discussionUrl = `${HN_DISCUSSION_URL_BASE}${item.id}`;
  return {
    id: item.id,
    title: item.title,
    url: item.url || discussionUrl,
    discussion_url: discussionUrl,
    score: item.score,
    comments: item.descendants ?? 0,
    by: item.by,
  };
}

// Current Hacker News front page, best-ranked first. `http` is injectable so
// tests can run without network access.
export async function fetchFrontPage({ limit = HN_DEFAULT_LIMIT, http = axios } = {}) {
  const count = Math.min(Math.max(1, limit), HN_MAX_LIMIT);
  const requestOptions = { timeout: HN_REQUEST_TIMEOUT_MS };
  const topIds = (await http.get(`${HN_API_BASE}${HN_TOP_STORIES_PATH}`, requestOptions)).data.slice(0, count);
  const items = await Promise.all(
    topIds.map(async id => (await http.get(`${HN_API_BASE}${hnItemPath(id)}`, requestOptions)).data)
  );
  // Deleted/dead items come back as null or flagged; skip them.
  return items.filter(item => item && !item.deleted && !item.dead).map(toStory);
}
