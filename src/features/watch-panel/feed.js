// The recommendation feed behind the watch-page panel (features/watch-panel).
//
// It reads the tiles YouTube's own responses already carry, as they pass through the parse hook (adblock/parse-hook.js calls
// captureResponse after the filters, so removed ads and Shorts never get in):
//
//   - "personal" pool: the tiles of the account's home feed and its
//     continuations (YouTube's own personalisation for this signed-in
//     account; a guest or a TV that never loaded the home feed has none).
//   - "related" pool: the tiles of the watch-next response of the video being
//     watched (related videos, same creator, YouTube's usual picks).
//
// mixFeed then interleaves them about 70/30.
//
// More videos (fetchMore): the app's own browse request is remembered (url, headers, client
// context) and the home feed's continuation token is kept from its responses; fetchMore replays
// that request with the token, the way the app does when you scroll its home feed. The answer goes
// through the parse hook like any other, so the ad and Shorts filters apply, and its tiles land in
// the personal pool. Nothing here touches the DOM.
import { detectResponseType, getByPath, SCHEMA_REGISTRY, forEachItemList } from '../../core/innertube.js';

const VIDEO_TILE = 'TILE_CONTENT_TYPE_VIDEO';
const VIDEO_ID_RE = /^[\w-]{11}$/;

export const MAX_PERSONAL = 300;
export const MAX_RELATED = 80;
export const FEED_SIZE = 24;
// Out of every ten slots, these three hold the original (related) picks: 30%.
const RELATED_SLOTS = { 2: true, 5: true, 8: true };
const MAX_PER_CHANNEL = 2;

// Keys the NEXT walk never enters: commands and tracking hold copies of a
// tile's data, not tiles.
const SKIP_KEYS = {
  responseContext: true,
  frameworkUpdates: true,
  onSelectCommand: true,
  onLongPressCommand: true,
  onFocusCommand: true,
  trackingParams: true
};
const WALK_MAX_DEPTH = 16;
const WALK_MAX_NODES = 8000;

let enabled = true;
let watching = false;
let personal = [];
let personalIds = {};
let related = [];
let relatedIds = {};
let current = { id: '', channel: '', title: '', views: '', description: '' };
// The home feed's continuation token ('' when there is none), the app's last browse request, and
// whether a fetchMore answer is being parsed (its tiles are then the personal pool's, not related).
let homeToken = '';
let template = null;
let fetchingOwn = false;
let fetchBusy = false;
let personalAdds = 0;
// Video ids shown in the last panels, so the next mix prefers fresh ones.
let recent = {};
let recentOrder = [];
const RECENT_MAX = 72;

/** Turns the capture on or off (off: responses pass untouched). */
export function setCaptureEnabled(on) {
  enabled = !!on;
}

/** Tells the feed whether the watch page is showing (a continuation then belongs to the related list). */
export function setWatching(on) {
  watching = !!on;
}

/** The text of a YouTube text object ({ simpleText } or { runs }), '' when there is none. */
function textOf(t) {
  if (!t) return '';
  if (typeof t === 'string') return t;
  if (typeof t.simpleText === 'string') return t.simpleText;
  if (Array.isArray(t.runs)) {
    let s = '';
    for (let i = 0; i < t.runs.length; i++) s += (t.runs[i] && t.runs[i].text) || '';
    return s;
  }
  return '';
}

/** The texts of a metadata line's items, joined with " • ". */
function lineText(line) {
  const items = line && line.lineRenderer && line.lineRenderer.items;
  if (!Array.isArray(items)) return '';
  const parts = [];
  for (let i = 0; i < items.length; i++) {
    const t = textOf(items[i] && items[i].lineItemRenderer && items[i].lineItemRenderer.text);
    if (t) parts.push(t);
  }
  return parts.join(' \u2022 ');
}

/** The thumbnail URL to draw: the smallest one at least 320 wide, else the last, else the standard one. */
function pickThumb(tile, id) {
  const list = tile.header && tile.header.tileHeaderRenderer && tile.header.tileHeaderRenderer.thumbnail;
  const thumbs = list && list.thumbnails;
  if (Array.isArray(thumbs)) {
    let small = null; // the smallest one that is at least 320 wide
    let last = null; // else the last usable one
    for (let i = 0; i < thumbs.length; i++) {
      const t = thumbs[i];
      if (!t || typeof t.url !== 'string') continue;
      last = t;
      if ((t.width || 0) >= 320 && (!small || t.width < small.width)) small = t;
    }
    if (small || last) return (small || last).url;
  }
  return 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg';
}

/** The length text ("12:34") of a tile's time badge, '' when there is none. */
function durationOf(tile) {
  const overlays = tile.header && tile.header.tileHeaderRenderer && tile.header.tileHeaderRenderer.thumbnailOverlays;
  if (!Array.isArray(overlays)) return '';
  for (let i = 0; i < overlays.length; i++) {
    const r = overlays[i] && overlays[i].thumbnailOverlayTimeStatusRenderer;
    if (r) return textOf(r.text);
  }
  return '';
}

/**
 * A feed item { id, title, channel, meta, duration, thumb, command } from a tileRenderer, or null
 * when it is not a plain video (playlist, channel, Short, live) or lacks an id or a title.
 * `command` is the tile's own onSelectCommand, kept as YouTube sent it so the panel can play the
 * video through the app's own resolver (features/watch-panel/index.js) instead of a hash route;
 * null for a tile that carries none.
 */
export function itemFromTile(tile) {
  if (!tile || typeof tile !== 'object') return null;
  if (tile.contentType && tile.contentType !== VIDEO_TILE) return null;
  let id = tile.contentId;
  if (typeof id !== 'string') {
    const ep = tile.onSelectCommand && tile.onSelectCommand.watchEndpoint;
    id = ep && ep.videoId;
  }
  if (typeof id !== 'string' || !VIDEO_ID_RE.test(id)) return null;
  const meta = tile.metadata && tile.metadata.tileMetadataRenderer;
  const title = textOf(meta && meta.title);
  if (!title) return null;
  const lines = (meta && meta.lines) || [];
  const command = tile.onSelectCommand;
  return {
    id: id,
    title: title,
    channel: lineText(lines[0]),
    meta: lineText(lines[1]),
    duration: durationOf(tile),
    thumb: pickThumb(tile, id),
    command: command && typeof command === 'object' ? command : null
  };
}

/** Calls fn(item) for every plain-video tile in a list of `{ tileRenderer }` entries. */
function eachTileIn(items, fn) {
  if (!Array.isArray(items)) return;
  for (let i = 0; i < items.length; i++) {
    const entry = items[i];
    if (!entry || !entry.tileRenderer) continue;
    const item = itemFromTile(entry.tileRenderer);
    if (item) fn(item);
  }
}

/** Calls fn(item) for the tiles of every section of a section list. */
function eachTileInSections(sections, fn) {
  if (!Array.isArray(sections)) return;
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    if (!section) continue;
    forEachItemList(section, eachTileInList, fn);
  }
}

/** forEachItemList's callback: the tiles of one item list into the function passed as the argument. */
function eachTileInList(items, fn) {
  eachTileIn(items, fn);
}

/** A bounded walk over a watch-next response, handing every plain-video tile to fn. */
function walkTiles(root, fn) {
  const stack = [root, 0];
  let nodes = 0;
  while (stack.length && nodes < WALK_MAX_NODES) {
    const depth = stack.pop();
    const node = stack.pop();
    nodes++;
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        if (node[i] && typeof node[i] === 'object') stack.push(node[i], depth + 1);
      }
      continue;
    }
    if (node.tileRenderer) {
      const item = itemFromTile(node.tileRenderer);
      if (item) fn(item);
      continue;
    }
    if (depth >= WALK_MAX_DEPTH) continue;
    for (const key in node) {
      if (SKIP_KEYS[key] === true) continue;
      const child = node[key];
      if (child && typeof child === 'object') stack.push(child, depth + 1);
    }
  }
}

/** Adds an item to the personal pool (no duplicates; the oldest go when it is full). */
function addPersonal(item) {
  if (personalIds[item.id] === true) return;
  personalIds[item.id] = true;
  personalAdds++;
  personal.push(item);
  if (personal.length > MAX_PERSONAL) {
    const gone = personal.shift();
    delete personalIds[gone.id];
  }
}

/** Adds an item to the related pool (no duplicates, capped). */
function addRelated(item) {
  if (relatedIds[item.id] === true || related.length >= MAX_RELATED) return;
  relatedIds[item.id] = true;
  related.push(item);
}

/** A string field of a response, '' when it is missing or not a string. */
function strOf(v) {
  return typeof v === 'string' ? v : '';
}

/**
 * The video a player response is for: its id and author (remembered for "not the current
 * creator"), and the title, view count and description YouTube sends in videoDetails, which the
 * panel shows under the player.
 */
/**
 * The video's details in a response, wherever the app put them: a player response of its own, or
 * one wrapped in the page response the watch page is fetched with (`{ playerResponse: { ... } }`,
 * sometimes one level deeper). The watch page's data comes wrapped, and a reader that only knew
 * the unwrapped shape found nothing for the video being watched.
 */
function videoDetailsOf(data) {
  if (data.videoDetails) return data.videoDetails;
  const page = data.playerResponse;
  if (page && typeof page === 'object') {
    if (page.videoDetails) return page.videoDetails;
    const inner = page.playerResponse;
    if (inner && inner.videoDetails) return inner.videoDetails;
  }
  return null;
}

function notePlayer(data) {
  const d = data.videoDetails;
  if (d && typeof d.videoId === 'string') {
    // A second response for the same video that lacks a field keeps what the first one gave.
    const same = current.id === d.videoId ? current : {};
    current = {
      id: d.videoId,
      channel: strOf(d.author) || same.channel || '',
      title: strOf(d.title) || same.title || '',
      views: strOf(d.viewCount) || same.views || '',
      description: strOf(d.shortDescription).slice(0, 2000) || same.description || ''
    };
  }
}

/** The continuation token in a `continuations` array ('' when there is none). */
function tokenOfList(list) {
  if (!Array.isArray(list)) return '';
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const next = c && c.nextContinuationData && c.nextContinuationData.continuation;
    if (typeof next === 'string') return next;
    const cmd =
      c &&
      c.continuationItemRenderer &&
      c.continuationItemRenderer.continuationEndpoint &&
      c.continuationItemRenderer.continuationEndpoint.continuationCommand;
    if (cmd && typeof cmd.token === 'string') return cmd.token;
  }
  return '';
}

/** The token that continues the home feed, from a home response. */
function tokenOfHome(data) {
  const list = getByPath(data, [
    'contents',
    'tvBrowseRenderer',
    'content',
    'tvSurfaceContentRenderer',
    'content',
    'sectionListRenderer'
  ]);
  return tokenOfList(list && list.continuations);
}

/** The token that continues the feed, from a continuation response. */
function tokenOfContinuation(data) {
  const cc = data.continuationContents;
  if (!cc || typeof cc !== 'object') return '';
  const kinds = [
    'sectionListContinuation',
    'gridContinuation',
    'horizontalListContinuation',
    'tvSurfaceContentContinuation'
  ];
  for (let i = 0; i < kinds.length; i++) {
    const k = cc[kinds[i]];
    if (!k) continue;
    const t =
      tokenOfList(k.continuations) ||
      tokenOfList(k.content && k.content.sectionListRenderer && k.content.sectionListRenderer.continuations);
    if (t) return t;
  }
  return '';
}

/**
 * Called by the parse hook with every InnerTube response, after the filters. Reads only the kinds
 * that hold feed tiles (home, a continuation, watch-next) and the player response's author; the
 * rest costs one type check.
 */
export function captureResponse(data) {
  if (!enabled) return;
  // The watched video's details first: they arrive in the page response as well as in a player
  // response, and a page response matches no schema below.
  const details = videoDetailsOf(data);
  if (details) notePlayer({ videoDetails: details });
  const type = detectResponseType(data);
  if (type === 'PLAYER') {
    notePlayer(data);
  } else if (type === 'HOME_BROWSE') {
    eachTileInSections(getByPath(data, SCHEMA_REGISTRY.paths.HOME_BROWSE.mainContent), addPersonal);
    homeToken = tokenOfHome(data);
  } else if (type === 'NEXT') {
    const fresh = [];
    walkTiles(data.contents.singleColumnWatchNextResults, (item) => fresh.push(item));
    if (fresh.length) {
      related = [];
      relatedIds = {};
      for (let i = 0; i < fresh.length; i++) addRelated(fresh[i]);
    }
  } else if (type === 'CONTINUATION') {
    const p = SCHEMA_REGISTRY.paths.CONTINUATION;
    const toRelated = watching && !fetchingOwn;
    const sink = toRelated ? addRelated : addPersonal;
    eachTileInSections(getByPath(data, p.sectionPath), sink);
    eachTileInSections(getByPath(data, p.tvSurfacePath), sink);
    eachTileIn(getByPath(data, p.gridPath), sink);
    eachTileIn(getByPath(data, p.horizontalPath), sink);
    if (!toRelated) homeToken = tokenOfContinuation(data);
  }
}

/** The two pools and the current video's author, for the mixer. */
export function getFeedSources() {
  return { personal: personal, related: related, current: current };
}

/** Remembers the ids a panel showed, so the next mix puts fresh videos first. */
export function rememberShown(items) {
  for (let i = 0; i < items.length; i++) {
    const id = items[i].id;
    if (recent[id] === true) continue;
    recent[id] = true;
    recentOrder.push(id);
    if (recentOrder.length > RECENT_MAX) delete recent[recentOrder.shift()];
  }
}

/** Fisher-Yates shuffle in place with `rand` (0 <= rand() < 1). */
function shuffle(list, rand) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = list[i];
    list[i] = list[j];
    list[j] = t;
  }
  return list;
}

/** `list` with the items not shown recently first, each group in its own order. */
function freshFirst(list, recentIds) {
  const fresh = [];
  const stale = [];
  for (let i = 0; i < list.length; i++) {
    (recentIds[list[i].id] === true ? stale : fresh).push(list[i]);
  }
  return fresh.concat(stale);
}

/**
 * The feed: `size` slots, three of every ten from the related list (YouTube's order) and the rest
 * from the personal pool (shuffled, fresh videos first), skipping the playing video, duplicates, a
 * channel seen twice already, and, for the personal slots, the playing creator. A pool that runs
 * dry is covered by the other one. Returns { items, stats } where stats counts what each pool gave
 * and how many slots a pool had to cover for the other.
 */
export function mixFeed(sources, options) {
  const opts = options || {};
  const size = opts.size || FEED_SIZE;
  const rand = opts.rand || Math.random;
  const recentIds = opts.recent || recent;
  const currentId = sources.current.id;
  const currentChannel = sources.current.channel;

  const pPool = freshFirst(shuffle(sources.personal.slice(), rand), recentIds);
  const rPool = freshFirst(sources.related.slice(), recentIds);
  let pi = 0;
  let ri = 0;
  const seen = {};
  const perChannel = {};
  const items = [];
  const stats = { personal: 0, related: 0, covered: 0, total: 0, personalShare: 0 };
  seen[currentId] = true;

  /** The next usable item of a pool from its cursor on (or null), moving the cursor past it. */
  const take = (pool, cursor, isPersonal) => {
    let i = cursor;
    for (; i < pool.length; i++) {
      const it = pool[i];
      if (seen[it.id] === true) continue;
      if (it.channel) {
        if ((perChannel[it.channel] || 0) >= MAX_PER_CHANNEL) continue;
        if (isPersonal && currentChannel && it.channel === currentChannel) continue;
      }
      return { item: it, next: i + 1 };
    }
    return { item: null, next: i };
  };

  for (let slot = 0; slot < size; slot++) {
    const wantRelated = RELATED_SLOTS[slot % 10] === true;
    let got = wantRelated ? take(rPool, ri, false) : take(pPool, pi, true);
    let fromRelated = wantRelated;
    let covered = false;
    if (wantRelated) ri = got.next;
    else pi = got.next;
    if (!got.item) {
      got = wantRelated ? take(pPool, pi, true) : take(rPool, ri, false);
      fromRelated = !wantRelated;
      covered = true;
      if (wantRelated) pi = got.next;
      else ri = got.next;
    }
    if (!got.item) break;
    seen[got.item.id] = true;
    if (got.item.channel) perChannel[got.item.channel] = (perChannel[got.item.channel] || 0) + 1;
    items.push(got.item);
    if (fromRelated) stats.related++;
    else stats.personal++;
    if (covered) stats.covered++;
  }
  stats.total = items.length;
  stats.personalShare = items.length ? Math.round((stats.personal / items.length) * 100) : 0;
  return { items: items, stats: stats };
}

/** Header names the replay must not copy (the browser sets them). */
const SKIP_HEADERS = { 'content-length': true, host: true };

/** A plain object of a request's headers (a Headers object, a pair list or an object). */
function headersToObject(h) {
  const out = {};
  if (!h) return out;
  if (Array.isArray(h)) {
    for (let i = 0; i < h.length; i++) if (h[i] && h[i].length === 2) out[h[i][0]] = h[i][1];
  } else if (typeof h.forEach === 'function') {
    h.forEach((value, key) => {
      out[key] = value;
    });
  } else {
    for (const key in h) out[key] = h[key];
  }
  for (const name in SKIP_HEADERS) {
    for (const key in out) if (key.toLowerCase() === name) delete out[key];
  }
  return out;
}

/** Remembers a browse request of the app (its url, headers and client context). */
function noteRequest(resource, init) {
  const url = typeof resource === 'string' ? resource : resource && resource.url;
  if (typeof url !== 'string' || url.indexOf('/youtubei/v1/browse') < 0) return;
  const body = init && typeof init.body === 'string' ? init.body : '';
  if (!body) return; // a Request object with a stream body cannot be read here
  const context = JSON.parse(body).context;
  if (!context || typeof context !== 'object') return;
  template = {
    url: new URL(url, window.location.href).href,
    headers: headersToObject((init && init.headers) || (resource && resource.headers)),
    context: context
  };
}

/** Wraps window.fetch once, to see the app's browse requests; every request goes on unchanged. */
function installRequestCapture() {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  if (window.__ytafFeedCapture === true) return;
  window.__ytafFeedCapture = true;
  const orig = window.fetch;
  window.fetch = function (resource, init) {
    try {
      noteRequest(resource, init);
    } catch (e) {
      // a request that cannot be read is simply not remembered
    }
    return orig.apply(window, arguments);
  };
}
installRequestCapture();

/**
 * Asks YouTube for the next page of the home feed, the way the app does when you scroll it.
 * Resolves { added, reason }: reason is 'ok', or why nothing came ('busy', 'no-request' when the
 * app has not made a browse request yet, 'no-token' when the feed has no next page, 'http NNN',
 * 'error'). Never rejects.
 */
export function fetchMore() {
  if (fetchBusy) return Promise.resolve({ added: 0, reason: 'busy' });
  if (!template) return Promise.resolve({ added: 0, reason: 'no-request' });
  if (!homeToken) return Promise.resolve({ added: 0, reason: 'no-token' });
  fetchBusy = true;
  const token = homeToken;
  const start = personalAdds;
  let status = 'ok';
  return window
    .fetch(template.url, {
      method: 'POST',
      headers: template.headers,
      body: JSON.stringify({ context: template.context, continuation: token })
    })
    .then((res) => {
      if (!res.ok) {
        status = 'http ' + res.status;
        return null;
      }
      return res.text();
    })
    .then((text) => {
      if (text === null) return;
      // The parse hook (adblock/parse-hook.js) filters this answer and calls captureResponse.
      fetchingOwn = true;
      try {
        JSON.parse(text);
      } finally {
        fetchingOwn = false;
      }
    })
    .catch(() => {
      status = 'error';
    })
    .then(() => {
      fetchBusy = false;
      return { added: personalAdds - start, reason: status };
    });
}
