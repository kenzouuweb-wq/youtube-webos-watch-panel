// The channel name of a video, fetched from YouTube's own oEmbed endpoint.
//
// The TV app's watch page only renders the title and the view count; the channel name lives in
// YouTube's own info panel, which this layout replaces, so it is never in the page to read. oEmbed
// answers a request from any origin (it echoes the caller's Origin in its CORS header), which is
// what makes it usable from inside the app. It carries the title and the channel name only: the
// subscriber count, the channel's avatar picture and the description are not in any answer that a
// page is allowed to fetch, and are left out rather than guessed.
import { fetchJsonWithTimeout } from '../../core/fetch-timeout.js';
import { createLogger } from '../../core/log.js';

const log = createLogger('VideoInfo');

const ENDPOINT = 'https://www.youtube.com/oembed?format=json&url=';
const TIMEOUT_MS = 6000;
// The last few answers, so opening the layout on the same video does not fetch again.
const CACHE_MAX = 30;

const cache = new Map();

/** The cached answer for a video id, or undefined. */
function cached(id) {
  const hit = cache.get(id);
  if (!hit) return undefined;
  if (Date.now() - hit.at > 1000 * 60 * 30) {
    cache.delete(id);
    return undefined;
  }
  return hit.info;
}

/** Keeps an answer for the next open, dropping the oldest ones. */
function remember(id, info) {
  cache.set(id, { info, at: Date.now() });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

/**
 * The title and channel name of a video: `{ title, channel }`, empty strings when the answer has
 * neither. The promise rejects when the request fails, so the caller can keep what it has.
 */
export function fetchVideoInfo(id) {
  if (!id) return Promise.reject(new Error('no video id'));
  const known = cached(id);
  if (known) return Promise.resolve(known);
  const url = ENDPOINT + encodeURIComponent('https://www.youtube.com/watch?v=' + id);
  const request = fetchJsonWithTimeout(url, TIMEOUT_MS);
  return request.promise.then((res) => {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = res.data;
    if (!data || typeof data !== 'object') throw new Error('no data');
    const info = {
      title: typeof data.title === 'string' ? data.title.trim() : '',
      channel: typeof data.author_name === 'string' ? data.author_name.trim() : ''
    };
    remember(id, info);
    log.debug('Video info:', JSON.stringify(info));
    return info;
  });
}
