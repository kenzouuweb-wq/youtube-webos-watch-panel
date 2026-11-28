// The Return YouTube Dislike API and its short-lived in-memory cache.
import { API, TIMING } from './constants.js';
import { fetchJsonWithTimeout } from '../../core/fetch-timeout.js';

const dislikeCache = new Map();
// The whole answer of the same endpoint (dislikes, likes, view count), for the
// watch-page info block (features/watch-panel/metadata.js).
const voteCache = new Map();

/** The cached count for a video, or undefined when absent or stale. */
export function getCachedDislikes(videoID) {
  const cached = dislikeCache.get(videoID);
  if (cached && Date.now() - cached.timestamp < TIMING.CACHE_MS) return cached.dislikes;
  return undefined;
}

/** Remembers a video's dislike count, keeping the 50 most recent videos. */
export function setCachedDislikes(videoID, dislikes) {
  dislikeCache.set(videoID, { dislikes, timestamp: Date.now() });
  if (dislikeCache.size > 50) dislikeCache.delete(dislikeCache.keys().next().value);
}

/** The cached vote data for a video (an object of numbers), or undefined when absent or stale. */
export function getCachedVotes(videoID) {
  const cached = voteCache.get(videoID);
  if (cached && Date.now() - cached.timestamp < TIMING.CACHE_MS) return cached.votes;
  return undefined;
}

/** Remembers a video's vote data, keeping the 50 most recent videos. */
export function setCachedVotes(videoID, votes) {
  if (!votes || typeof votes !== 'object') return;
  voteCache.set(videoID, { votes, timestamp: Date.now() });
  if (voteCache.size > 50) voteCache.delete(voteCache.keys().next().value);
}

/**
 * Asks the API for a video's vote data (`{ likes, dislikes, viewCount }`, as far as the answer
 * carries them): `promise` rejects on HTTP errors, network errors and after the timeout.
 */
export function fetchVotes(videoID) {
  const request = fetchJsonWithTimeout(API.url + videoID, API.timeoutMs);
  return {
    abort: request.abort,
    promise: request.promise.then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = res.data;
      return data && typeof data === 'object' ? data : {};
    })
  };
}

/**
 * Asks the API for the dislike count: `promise` rejects on HTTP errors,
 * network errors and after the timeout, so the caller decides about retries;
 * `abort()` drops the request.
 */
export function fetchDislikeCount(videoID) {
  const request = fetchJsonWithTimeout(API.url + videoID, API.timeoutMs);
  return {
    abort: request.abort,
    promise: request.promise.then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.data?.dislikes || 0;
    })
  };
}
