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

// The video takes 60% of the screen width on the left (with a 2vw margin: 64% in all); the panel the
// right 34%. Sizes are vw/vh so the layout follows the screen, inside the overscan margin. The list
// is moved with a transform on an inner track (not scrollTop), so it moves the same on every webOS.
const CSS = `
html.${ANIM_CLASS} #${SELECTORS.PLAYER_CONTAINER} { transition: transform ${ANIM_MS}ms ease-out; }
html.${OPEN_CLASS} #${SELECTORS.PLAYER_CONTAINER} { transform-origin: 0 0; transform: translate(2vw, 5vh) scale(0.6); }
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
#ytaf-wd { position: fixed; left: 2vw; top: 66vh; width: 60vw; bottom: 4vh; display: none; z-index: 1198; color: #fff; overflow: hidden; }
html.${OPEN_CLASS} #ytaf-wd { display: block; }
#ytaf-wd.ytaf-wd-off { display: none !important; }
#ytaf-wd .ytaf-wd-title { font-size: 1.9vw; font-weight: bold; line-height: 1.25; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
#ytaf-wd .ytaf-wd-chan { margin-top: 0.8vh; font-size: 1.4vw; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#ytaf-wd .ytaf-wd-views { margin-top: 0.3vh; font-size: 1.15vw; opacity: 0.7; }
#ytaf-wd .ytaf-wd-desc { margin-top: 1.2vh; padding: 0.7vw 1vw; border-radius: 0.8vw; background: rgba(255, 255, 255, 0.1); font-size: 1.1vw; line-height: 1.4; white-space: pre-line; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
#ytaf-wd .ytaf-wd-desc.ytaf-wd-open { -webkit-line-clamp: 6; }
#ytaf-wd .ytaf-wd-hint { margin-top: 0.5vh; font-size: 1vw; opacity: 0.55; }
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
let detailsEl = null;
let descEl = null;
let hintEl = null;
let descOpen = false;
// Videos known to the queue (no duplicates), and the state of the fetch for more.
let queueIds = {};
let loadingMore = false;
let exhausted = false;
let moreNote = '';
let skelEl = null;
let countEl = null;
let animTimer = 0;
let goTimer = 0;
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

  // The details under the player: one element in <body> too.
  detailsEl = document.createElement('div');
  detailsEl.id = 'ytaf-wd';
  const names = ['title', 'chan', 'views', 'desc', 'hint'];
  const els = {};
  for (let i = 0; i < names.length; i++) {
    els[names[i]] = document.createElement('div');
    els[names[i]].className = 'ytaf-wd-' + names[i];
    detailsEl.appendChild(els[names[i]]);
  }
  descEl = els.desc;
  hintEl = els.hint;
  document.body.appendChild(detailsEl);
}

/**
 * Fills the details under the player from the video's own player response (title, channel, view
 * count, description). With no title (no player response seen) the block stays hidden.
 */
function fillDetails(cur) {
  descOpen = false;
  descEl.classList.remove('ytaf-wd-open');
  detailsEl.classList.toggle('ytaf-wd-off', !cur.title);
  const kids = detailsEl.children;
  kids[0].textContent = cur.title;
  kids[1].textContent = cur.channel;
  const n = Number(cur.views);
  kids[2].textContent = cur.views && isFinite(n) ? n.toLocaleString() + ' views' : '';
  descEl.textContent = cur.description;
  descEl.style.display = cur.description ? '' : 'none';
  hintEl.textContent = cur.description ? 'Press RIGHT to read more' : '';
}

/** RIGHT in the panel: shows more lines of the description, or fewer. */
function toggleDescription() {
  if (!descEl || !descEl.textContent) return;
  descOpen = !descOpen;
  descEl.classList.toggle('ytaf-wd-open', descOpen);
  hintEl.textContent = descOpen ? 'Press RIGHT to collapse' : 'Press RIGHT to read more';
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
  fillDetails(getFeedSources().current);
  const s = mixed.stats;
  updateCount();
  window.__ytafWatchPanelStats = s;
  log.info('Panel open:', JSON.stringify(s));
  open = true;
  animate();
  document.documentElement.classList.add(OPEN_CLASS);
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
    toggleDescription();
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
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('keyup', onKeyUp, true);
}
