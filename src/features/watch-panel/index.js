// The desktop-style watch layout. While a video plays full screen with
// YouTube's player UI hidden, DOWN shrinks the same player to the left and
// opens a list of recommendations on the right (feed.js builds the list).
//
// The player is never recreated or touched: the container around it gets a CSS
// transform (compositor only, no layout, so the player keeps its size, its
// playback and its position) and the panel is our own element in <body>, the
// way the clock is, since YouTube drops nodes it did not create.
//
// Keys, with the panel open (all taken in the capture phase, before YouTube):
//   DOWN / UP  move through the list; UP on the first item, and LEFT, give the
//              video its focus back: the layout closes and an UP press is sent
//              so YouTube shows its own controls
//   RIGHT      shows more or fewer lines of the video's description
// The video's info under it (title, channel, avatar, subscriber and view counts, likes and
// dislikes, description) is metadata.js, laid out like the desktop site.
//   OK         plays the focused video (the layout closes first)
//   BACK       closes the panel and keeps the video playing; the next BACK is
//              YouTube's own
// Nothing is intercepted unless the panel can open: the watch page, the player
// UI hidden, no side panel or settings open, and at least one recommendation.
import { SELECTORS } from '../../core/selectors.js';
import { isWatchPage } from '../../core/page-state.js';
import { REMOTE_KEYS, SYNTHETIC_KEY_FLAG, sendKey } from '../../core/remote.js';
import { isOptionsPanelVisible } from '../../ui/panel/panel.js';
import { createLogger } from '../../core/log.js';
import { fetchMore, getFeedSources, mixFeed, rememberShown, setWatching } from './feed.js';
import { showMetadata, toggleMetadataDescription } from './metadata.js';
import { ResolveCommandRegistry } from '../../hooks/resolve-command.ts';

const log = createLogger('WatchPanel');

const OPEN_CLASS = 'ytaf-wp-open';
const ANIM_CLASS = 'ytaf-wp-anim';
const FOCUS_CLASS = 'ytaf-wp-focus';
const FOCUS_ATTRIBUTE = 'hybridnavfocusable';
const ANIM_MS = 260;
// Rows drawn at first and per step; the next step is drawn when the focus is this close to the end.
const BATCH = 8;
const LOAD_AHEAD = 3;
// The most videos one panel can hold (the pools in feed.js are smaller than this anyway).
const QUEUE_MAX = 300;
// Keys the panel can take; anything else returns at the first check.
const KEYS = { 13: true, 27: true, 37: true, 38: true, 39: true, 40: true, 461: true };
const KEY_ENTER = 13;
const KEY_LEFT = 37;
const KEY_UP = 38;
const KEY_RIGHT = 39;
const KEY_DOWN = 40;

// The video takes 62% of the screen width on the left (with a 2vw margin); the panel the right 34%.
// Its place is measured when the layout opens (layoutGeometry) and handed to the transform in
// --ytaf-wp-tx/--ytaf-wp-ty/--ytaf-wp-scale: the picture itself, letterboxing included, lands on the
// left and takes that width, and the info block under it starts where the picture ends. The list is
// moved with a transform on an inner track (not scrollTop), so it moves the same on every webOS.
const CSS = `
html.${ANIM_CLASS} #${SELECTORS.PLAYER_CONTAINER} { transition: transform ${ANIM_MS}ms ease-out; }
html.${OPEN_CLASS} #${SELECTORS.PLAYER_CONTAINER} { transform-origin: 0 0; transform: translate(var(--ytaf-wp-tx, 2vw), var(--ytaf-wp-ty, 5vh)) scale(var(--ytaf-wp-scale, 0.62)); }
#ytaf-wp { position: fixed; top: 4vh; right: 2vw; bottom: 4vh; width: 34vw; display: none; flex-direction: column; z-index: 1198; color: #fff; }
html.${OPEN_CLASS} #ytaf-wp { display: flex; }
#ytaf-wp .ytaf-wp-head { display: flex; justify-content: space-between; align-items: baseline; flex: none; margin: 0 0.8vw 1vh; font-size: 1.7vw; font-weight: bold; }
#ytaf-wp .ytaf-wp-count { font-size: 1.1vw; font-weight: normal; opacity: 0.7; }
#ytaf-wp .ytaf-wp-list { position: relative; flex: 1; min-height: 0; overflow: hidden; }
#ytaf-wp .ytaf-wp-track { position: absolute; top: 0; left: 0; right: 0; box-sizing: border-box; padding: 0.8vh 0.5vw; transition: transform 160ms ease-out; will-change: transform; }
#ytaf-wp .ytaf-wp-item { display: flex; box-sizing: border-box; margin: 0.5vh 0; padding: 0.8vw; border-radius: 0.7vw; }
#ytaf-wp .ytaf-wp-item.${FOCUS_CLASS} { background: rgba(255, 255, 255, 0.2); box-shadow: 0 0 0 0.25vw #fff; }
#ytaf-wp .ytaf-wp-thumb { position: relative; flex: none; width: 16vw; height: 9vw; border-radius: 0.5vw; overflow: hidden; background: #303030; }
#ytaf-wp .ytaf-wp-thumb img { display: block; width: 100%; height: 100%; object-fit: cover; }
#ytaf-wp .ytaf-wp-dur { position: absolute; right: 0.4vw; bottom: 0.4vw; padding: 0.1vw 0.4vw; border-radius: 0.3vw; background: rgba(0, 0, 0, 0.85); font-size: 1.05vw; font-weight: bold; }
#ytaf-wp .ytaf-wp-text { flex: 1; min-width: 0; margin-left: 0.9vw; }
#ytaf-wp .ytaf-wp-title { font-size: 1.35vw; font-weight: 500; line-height: 1.3; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
#ytaf-wp .ytaf-wp-chan { margin-top: 0.6vh; font-size: 1.15vw; opacity: 0.75; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#ytaf-wp .ytaf-wp-meta { font-size: 1.05vw; opacity: 0.65; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#ytaf-wp .ytaf-wp-skel { display: none; box-sizing: border-box; margin: 0.5vh 0; padding: 0.8vw; }
#ytaf-wp .ytaf-wp-skel i { flex: none; display: block; width: 16vw; height: 9vw; border-radius: 0.5vw; background: rgba(255, 255, 255, 0.12); }
#ytaf-wp .ytaf-wp-skel div { flex: 1; margin-left: 0.9vw; }
#ytaf-wp .ytaf-wp-skel b { display: block; height: 1.2vw; margin-bottom: 0.9vw; border-radius: 0.3vw; background: rgba(255, 255, 255, 0.12); }
/* The video's info under the shrunk player: the desktop site's order, title, channel row, counts,
   then the description. Laid out with margins rather than flex gap (Chrome 79 and older). */
#ytaf-wd { position: fixed; left: 2vw; top: 42vh; width: 62vw; display: none; z-index: 2147483000; color: #fff; overflow: hidden; }
html.${OPEN_CLASS} #ytaf-wd { display: block; }
#ytaf-wd.ytaf-wd-off { display: none !important; }
#ytaf-wd .ytaf-wd-title { font-size: 1.7vw; font-weight: bold; line-height: 1.25; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
#ytaf-wd .ytaf-wd-chrow { display: flex; align-items: center; margin-top: 1.1vh; }
#ytaf-wd .ytaf-wd-avatar { flex: none; display: flex; align-items: center; justify-content: center; width: 3.6vw; height: 3.6vw; border-radius: 50%; overflow: hidden; background: #3a3a3a; }
#ytaf-wd .ytaf-wd-avatar img { display: block; width: 100%; height: 100%; object-fit: cover; }
#ytaf-wd .ytaf-wd-initial { font-size: 1.5vw; font-weight: bold; }
#ytaf-wd .ytaf-wd-chcol { min-width: 0; margin-left: 0.9vw; }
#ytaf-wd .ytaf-wd-chan { font-size: 1.3vw; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#ytaf-wd .ytaf-wd-subs { margin-top: 0.15vh; font-size: 1.05vw; opacity: 0.65; }
#ytaf-wd .ytaf-wd-stats { display: flex; margin-top: 1vh; }
#ytaf-wd .ytaf-wd-chip { flex: none; margin-right: 0.7vw; padding: 0.5vh 0.9vw; border-radius: 999px; background: rgba(255, 255, 255, 0.15); font-size: 1.1vw; white-space: nowrap; }
#ytaf-wd .ytaf-wd-desc { margin-top: 1.1vh; padding: 0.7vw 1vw; border-radius: 0.8vw; background: rgba(255, 255, 255, 0.1); font-size: 1.05vw; line-height: 1.4; white-space: pre-line; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
#ytaf-wd .ytaf-wd-desc.ytaf-wd-open { -webkit-line-clamp: 6; }
#ytaf-wd .ytaf-wd-hint { margin-top: 0.4vh; font-size: 0.95vw; opacity: 0.55; }
`;

let open = false;
// queue: every video the panel may show; items/rows: the ones drawn so far.
let queue = [];
let items = [];
let rows = [];
let index = 0;
let scrollY = 0;
let panelEl = null;
let listEl = null;
let trackEl = null;
// Videos known to the queue (no duplicates), and the state of the fetch for more.
let queueIds = {};
let loadingMore = false;
let exhausted = false;
let moreNote = '';
let skelEl = null;
let countEl = null;
let animTimer = 0;
let goTimer = 0;
// Checks while open that the watch page is still the page, so the layout never outlives its video.
let guardTimer = 0;
// Key codes whose keyup is still to be swallowed (the keydown was ours).
const swallowUp = {};

// YouTube's own command resolver (hooks/resolve-command.ts), once it has found the app's
// resolveCommand. Null until then: the app creates it a moment after it starts.
let commandResolver = null;
ResolveCommandRegistry.getInstance()
  .then((registry) => {
    commandResolver = registry;
    log.info('Command resolver ready');
  })
  .catch((e) => log.warn('Command resolver unavailable:', e));

/** The id of the video the page is on, from the URL, or ''. */
function currentVideoId() {
  const m = /[?&]v=([\w-]{11})/.exec(window.location.hash || window.location.search || '');
  return m ? m[1] : '';
}

/** The watch page's player shell, or null. */
function playerShell() {
  return document.querySelector(SELECTORS.WATCH_PLAYER);
}

/**
 * Whether DOWN may open the panel now: the player UI is hidden (the video alone holds the focus),
 * no side panel or settings are open, and the player container exists.
 */
function canOpen() {
  if (isOptionsPanelVisible()) return false;
  const shell = playerShell();
  if (!shell || shell.getAttribute(FOCUS_ATTRIBUTE) !== 'true') return false;
  if (document.querySelector(SELECTORS.OVERLAY_PANEL)) return false;
  return !!document.getElementById(SELECTORS.PLAYER_CONTAINER);
}

/** The style element and the panel element, created on first use. */
function ensureDom() {
  if (panelEl) return;
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);

  panelEl = document.createElement('div');
  panelEl.id = 'ytaf-wp';
  const head = document.createElement('div');
  head.className = 'ytaf-wp-head';
  const title = document.createElement('span');
  title.textContent = 'Recommended';
  countEl = document.createElement('span');
  countEl.className = 'ytaf-wp-count';
  head.appendChild(title);
  head.appendChild(countEl);
  listEl = document.createElement('div');
  listEl.className = 'ytaf-wp-list';
  trackEl = document.createElement('div');
  trackEl.className = 'ytaf-wp-track';
  skelEl = document.createElement('div');
  skelEl.className = 'ytaf-wp-skel';
  const skelThumb = document.createElement('i');
  const skelBars = document.createElement('div');
  for (let i = 0; i < 3; i++) skelBars.appendChild(document.createElement('b'));
  skelEl.appendChild(skelThumb);
  skelEl.appendChild(skelBars);
  trackEl.appendChild(skelEl);
  listEl.appendChild(trackEl);
  panelEl.appendChild(head);
  panelEl.appendChild(listEl);
  document.body.appendChild(panelEl);
}

/**
 * Where the video goes, and where the info block under it starts, measured from what the page
 * really shows: the video's own picture (its element's rect, or its videoWidth/videoHeight inside a
 * letterboxed element) fixes the scale and the translate, so the picture lands at 2vw/5vh with 62%
 * of the screen's width and the info block begins right under it. The container is transformed,
 * never resized, so the player keeps its size and its playback.
 */
function layoutGeometry() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const left = Math.round(w * 0.02);
  const top = Math.round(h * 0.05);
  const width = Math.round(w * 0.62);
  const geo = {
    left: left,
    top: top,
    width: width,
    scale: 0.62,
    tx: left,
    ty: top,
    videoHeight: Math.round(width * 0.5625),
    containerBottom: top + Math.round(width * 0.5625)
  };
  const container = document.getElementById(SELECTORS.PLAYER_CONTAINER);
  if (!container) return geo;
  const cr = container.getBoundingClientRect();
  if (!cr.width || !cr.height) return geo;
  // The picture inside the element: an element that is not its shape letterboxes it.
  let picW = cr.width;
  let picH = cr.height;
  let picX = cr.left;
  let picY = cr.top;
  const video = container.querySelector('video');
  if (video && video.videoWidth > 0 && video.videoHeight > 0) {
    const er = video.getBoundingClientRect();
    if (er.width && er.height) {
      const fit = Math.min(er.width / video.videoWidth, er.height / video.videoHeight);
      picW = video.videoWidth * fit;
      picH = video.videoHeight * fit;
      picX = er.left + (er.width - picW) / 2;
      picY = er.top + (er.height - picH) / 2;
    }
  }
  geo.scale = width / picW;
  geo.tx = Math.round(left - cr.left - (picX - cr.left) * geo.scale);
  geo.ty = Math.round(top - cr.top - (picY - cr.top) * geo.scale);
  geo.videoHeight = Math.round(picH * geo.scale);
  geo.containerBottom = Math.round(cr.top + geo.ty + cr.height * geo.scale);
  return geo;
}

// TEMPORARY, one build: prints what the info block got and where it landed, in a strip at the bottom
// of the screen that neither the video nor the list covers. Removed as soon as the block is confirmed.
let dbgEl = null;

/** Shortens a value for the diagnostic line. */
function brief(v, n) {
  const t = String(v || '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? t.slice(0, n) + '\u2026' : t;
}

/** Writes the diagnostic strip (created the first time). */
function updateDebug(geo, blockTop) {
  if (!dbgEl) {
    dbgEl = document.createElement('div');
    const s = dbgEl.style;
    s.position = 'fixed';
    s.left = '1vw';
    s.right = '1vw';
    s.bottom = '0.5vh';
    s.zIndex = '2147483000';
    s.background = '#000';
    s.color = '#7f7';
    s.font = '0.95vw monospace';
    s.lineHeight = '1.3';
    s.whiteSpace = 'pre';
    s.overflow = 'hidden';
    document.body.appendChild(dbgEl);
  }
  dbgEl.style.display = '';
  const c = getFeedSources().current;
  const titleEl =
    document.querySelector(SELECTORS.TITLE_TEXT) ||
    document.querySelector(SELECTORS.TITLE_TEXT_TRAY);
  const owner = document.querySelector('ytlr-video-owner-renderer');
  const block = document.getElementById('ytaf-wd');
  const br = block ? block.getBoundingClientRect() : null;
  const container = document.getElementById(SELECTORS.PLAYER_CONTAINER);
  const cz = container ? getComputedStyle(container).zIndex : 'no-container';
  dbgEl.textContent =
    'cur id=' +
    (c.id || '-') +
    ' t="' +
    brief(c.title, 30) +
    '" ch="' +
    brief(c.channel, 16) +
    '" v=' +
    (c.views || '-') +
    '\ndom ' +
    (titleEl ? 't="' + brief(titleEl.textContent, 28) + '"' : 'NO-TITLE-EL') +
    ' owner=' +
    (owner ? 'y' : 'n') +
    '\nblk ' +
    (block
      ? (block.classList.contains('ytaf-wd-off') ? 'OFF' : 'on') +
        ' y=' +
        Math.round(br.top) +
        ' h=' +
        Math.round(br.height) +
        ' z=' +
        getComputedStyle(block).zIndex
      : 'none') +
    '\ngeo vh=' +
    window.innerHeight +
    ' vw=' +
    window.innerWidth +
    ' picH=' +
    geo.videoHeight +
    ' cb=' +
    geo.containerBottom +
    ' top=' +
    Math.round(blockTop) +
    ' pz=' +
    cz;
}

/** Hands the measured place to the transform (the CSS reads these three). */
function applyLayout(geo) {
  const st = document.documentElement.style;
  st.setProperty('--ytaf-wp-tx', geo.tx + 'px');
  st.setProperty('--ytaf-wp-ty', geo.ty + 'px');
  st.setProperty('--ytaf-wp-scale', String(geo.scale));
}

/** One row of the list for a feed item. */
function buildRow(item) {
  const row = document.createElement('div');
  row.className = 'ytaf-wp-item';
  const thumb = document.createElement('div');
  thumb.className = 'ytaf-wp-thumb';
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  img.src = item.thumb;
  thumb.appendChild(img);
  if (item.duration) {
    const dur = document.createElement('span');
    dur.className = 'ytaf-wp-dur';
    dur.textContent = item.duration;
    thumb.appendChild(dur);
  }
  const text = document.createElement('div');
  text.className = 'ytaf-wp-text';
  const parts = [
    ['ytaf-wp-title', item.title],
    ['ytaf-wp-chan', item.channel],
    ['ytaf-wp-meta', item.meta]
  ];
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i][1]) continue;
    const div = document.createElement('div');
    div.className = parts[i][0];
    div.textContent = parts[i][1];
    text.appendChild(div);
  }
  row.appendChild(thumb);
  row.appendChild(text);
  return row;
}

/** Draws the next batch of rows from the queue (nothing when all are drawn). */
function renderMore() {
  if (items.length >= queue.length) return;
  const batch = queue.slice(items.length, items.length + BATCH);
  for (let i = 0; i < batch.length; i++) {
    const row = buildRow(batch[i]);
    rows.push(row);
    items.push(batch[i]);
    trackEl.insertBefore(row, skelEl);
  }
  rememberShown(batch);
}

/** The header's right side: how many videos are known, and what the fetch for more is doing. */
function updateCount() {
  countEl.textContent = queue.length + ' videos' + (moreNote ? ' \u00B7 ' + moreNote : '');
}

/**
 * Asks feed.js for another page of the home feed when the queue is nearly drawn; the new videos
 * join the end of the queue (no duplicates), and the list keeps its place.
 */
function requestMore() {
  if (loadingMore || exhausted) return;
  loadingMore = true;
  moreNote = 'loading more';
  skelEl.style.display = 'flex';
  updateCount();
  fetchMore().then((r) => {
    loadingMore = false;
    skelEl.style.display = 'none';
    const fresh = mixFeed(getFeedSources(), { size: QUEUE_MAX }).items;
    let added = 0;
    for (let i = 0; i < fresh.length; i++) {
      if (queueIds[fresh[i].id] === true) continue;
      queueIds[fresh[i].id] = true;
      queue.push(fresh[i]);
      added++;
    }
    if (added === 0) {
      exhausted = true;
      moreNote = r.reason === 'ok' ? 'no more videos' : 'more unavailable: ' + r.reason;
    } else {
      moreNote = '';
    }
    if (open) {
      updateCount();
      if (index >= rows.length - LOAD_AHEAD) renderMore();
    }
  });
}

/** Focuses row `i`, moves the track so the row is fully in view, and draws more rows near the end. */
function focusRow(i) {
  if (rows[index]) rows[index].classList.remove(FOCUS_CLASS);
  index = i;
  if (index >= rows.length - LOAD_AHEAD) renderMore();
  if (queue.length - items.length < BATCH) requestMore();
  const row = rows[index];
  row.classList.add(FOCUS_CLASS);
  const pad = 12;
  const top = row.offsetTop;
  const bottom = top + row.offsetHeight;
  const view = listEl.clientHeight;
  if (top - pad < scrollY) scrollY = Math.max(0, top - pad);
  else if (bottom + pad > scrollY + view) scrollY = bottom + pad - view;
  trackEl.style.transform = 'translateY(' + -scrollY + 'px)';
}

/**
 * While the layout is open, checks that the watch page is still showing. The app can leave a video
 * without a hash change (its own back key, the end of a video, a route push), and the transform
 * would then land on whatever page came next (a browse grid, shrunk into the left column).
 */
function startGuard() {
  stopGuard();
  guardTimer = setInterval(() => {
    if (!isWatchPage() || !playerShell()) closePanel(false, true);
  }, 700);
}

/** Stops the guard (nothing to check while the layout is closed). */
function stopGuard() {
  if (!guardTimer) return;
  clearInterval(guardTimer);
  guardTimer = 0;
}

/** Switches the transition on for the time a layout change takes, then off again. */
function animate() {
  const cl = document.documentElement.classList;
  cl.add(ANIM_CLASS);
  clearTimeout(animTimer);
  animTimer = setTimeout(() => cl.remove(ANIM_CLASS), ANIM_MS + 60);
}

/** Opens the layout with the mixed feed (the caller checked there is something to show). */
function openPanel(mixed) {
  ensureDom();
  queue = mixed.items;
  queueIds = {};
  for (let i = 0; i < queue.length; i++) queueIds[queue[i].id] = true;
  exhausted = false;
  moreNote = '';
  items = [];
  rows = [];
  while (trackEl.firstChild !== skelEl) trackEl.removeChild(trackEl.firstChild);
  trackEl.style.transform = '';
  scrollY = 0;
  index = 0;
  renderMore();
  rows[0].classList.add(FOCUS_CLASS);
  const geo = layoutGeometry();
  applyLayout(geo);
  showMetadata(getFeedSources().current, {
    left: geo.left,
    top: geo.top + geo.videoHeight + Math.round(window.innerHeight * 0.025),
    width: geo.width
  });
  updateDebug(geo, geo.top + geo.videoHeight + Math.round(window.innerHeight * 0.025));
  setTimeout(
    () => updateDebug(geo, geo.top + geo.videoHeight + Math.round(window.innerHeight * 0.025)),
    1800
  );
  const s = mixed.stats;
  updateCount();
  window.__ytafWatchPanelStats = s;
  log.info('Panel open:', JSON.stringify(s));
  open = true;
  animate();
  document.documentElement.classList.add(OPEN_CLASS);
  startGuard();
  if (queue.length - items.length < BATCH) requestMore();
}

/**
 * Closes the layout and puts the video back full screen. `toControls`: also press UP for YouTube,
 * so its own controls show once the video is big again. `instant`: no animation (used right before
 * a new video loads, so the player is never caught half-way between two sizes).
 */
function closePanel(toControls, instant) {
  if (!open) return;
  open = false;
  stopGuard();
  if (dbgEl) dbgEl.style.display = 'none';
  if (rows[index]) rows[index].classList.remove(FOCUS_CLASS);
  if (instant === true) {
    clearTimeout(animTimer);
    document.documentElement.classList.remove(ANIM_CLASS);
  } else {
    animate();
  }
  document.documentElement.classList.remove(OPEN_CLASS);
  if (toControls) {
    setTimeout(() => {
      if (isWatchPage()) sendKey(REMOTE_KEYS.UP);
    }, ANIM_MS);
  }
}

/**
 * Plays a feed item with the command YouTube put on its own tile (feed.js keeps it), through the
 * app's own resolveCommand: the app swaps the video inside the running session, so the player, its
 * account and its playback stay as they are — the way a press on one of YouTube's own tiles works.
 * The hash route is a deep link, which sends this app back through the account picker, so it is
 * only the fallback: an item with no command, or a resolver that never became available.
 */
function playItem(item) {
  if (!item) return;
  closePanel(false, true);
  const command = item.command;
  if (command && commandResolver) {
    try {
      commandResolver.resolve(command);
      return;
    } catch (e) {
      log.warn('The tile command failed, using the hash route:', e);
    }
  }
  log.info('No tile command for', item.id, '- using the hash route');
  window.location.hash = '#/watch?v=' + item.id;
  clearTimeout(goTimer);
  goTimer = setTimeout(() => {
    if (isWatchPage() && getFeedSources().current.id !== item.id && currentVideoId() !== item.id) {
      log.warn('Hash route not taken up by YouTube for', item.id);
    }
  }, 3000);
}

/** Takes the event away from YouTube and every other listener. */
function consume(evt) {
  evt.preventDefault();
  evt.stopPropagation();
  evt.stopImmediatePropagation();
  swallowUp[evt.keyCode] = true;
}

/**
 * The keydown handler (capture phase, one for the page's life). A key that is not one of ours, or
 * a synthetic one, returns at once; with the panel closed only DOWN counts, and only when the
 * panel can open and has something to show.
 */
function onKeyDown(evt) {
  const code = evt.keyCode;
  if (KEYS[code] !== true || evt[SYNTHETIC_KEY_FLAG] === true) return;
  if (!open) {
    if (code !== KEY_DOWN || evt.repeat === true || !isWatchPage() || !canOpen()) return;
    const mixed = mixFeed(getFeedSources(), { size: QUEUE_MAX });
    if (!mixed.items.length) return;
    consume(evt);
    openPanel(mixed);
    return;
  }
  consume(evt);
  if (code === KEY_DOWN) {
    if (index < rows.length - 1) focusRow(index + 1);
  } else if (code === KEY_UP) {
    if (index > 0) focusRow(index - 1);
    else closePanel(true);
  } else if (code === KEY_LEFT) {
    closePanel(true);
  } else if (code === KEY_ENTER) {
    playItem(items[index]);
  } else if (code === KEY_RIGHT) {
    toggleMetadataDescription();
  } else {
    // BACK (and Escape on a simulator): the panel only; the video plays on.
    closePanel(false);
  }
}

/** Swallows the keyup of a key whose keydown the panel took (YouTube acts on keyups too). */
function onKeyUp(evt) {
  const code = evt.keyCode;
  if (swallowUp[code] !== true || evt[SYNTHETIC_KEY_FLAG] === true) return;
  swallowUp[code] = false;
  evt.preventDefault();
  evt.stopPropagation();
  evt.stopImmediatePropagation();
}

// One set of listeners for the life of the page (the module is imported once).
if (!window.__ytafWatchPanelInstalled) {
  window.__ytafWatchPanelInstalled = true;
  setWatching(isWatchPage());
  window.addEventListener('ytaf-page-update', (e) => {
    setWatching(!!e.detail.isWatch);
    if (!e.detail.isWatch) closePanel(false);
  });
  // A new video (hash change) leaves the layout, so it never survives onto a video it was not opened for.
  window.addEventListener('hashchange', () => closePanel(false));
  // A route the app pushed itself (back to the home page) fires no hashchange.
  window.addEventListener('popstate', () => closePanel(false, true));
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('keyup', onKeyUp, true);
}
