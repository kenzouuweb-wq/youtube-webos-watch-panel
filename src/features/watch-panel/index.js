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
//   RIGHT      nothing (stays in the list)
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
import { getFeedSources, mixFeed, rememberShown, setWatching } from './feed.js';

const log = createLogger('WatchPanel');

const OPEN_CLASS = 'ytaf-wp-open';
const ANIM_CLASS = 'ytaf-wp-anim';
const FOCUS_CLASS = 'ytaf-wp-focus';
const FOCUS_ATTRIBUTE = 'hybridnavfocusable';
const ANIM_MS = 260;
// Keys the panel can take; anything else returns at the first check.
const KEYS = { 13: true, 27: true, 37: true, 38: true, 39: true, 40: true, 461: true };
const KEY_ENTER = 13;
const KEY_LEFT = 37;
const KEY_UP = 38;
const KEY_RIGHT = 39;
const KEY_DOWN = 40;

// The video takes 66% of the screen, on the left; the panel the right 28%.
// Sizes are vw/vh so the layout follows the screen, inside the overscan margin.
const CSS = `
html.${ANIM_CLASS} #${SELECTORS.PLAYER_CONTAINER} { transition: transform ${ANIM_MS}ms ease-out; }
html.${OPEN_CLASS} #${SELECTORS.PLAYER_CONTAINER} { transform-origin: 0 0; transform: translate(2vw, 17vh) scale(0.66); }
#ytaf-wp { position: fixed; top: 4vh; right: 2vw; bottom: 4vh; width: 28vw; display: none; flex-direction: column; z-index: 1198; color: #fff; }
html.${OPEN_CLASS} #ytaf-wp { display: flex; }
#ytaf-wp .ytaf-wp-head { display: flex; justify-content: space-between; align-items: baseline; margin: 0 0.6vw 1vh; font-size: 1.5vw; font-weight: bold; }
#ytaf-wp .ytaf-wp-count { font-size: 1vw; font-weight: normal; opacity: 0.7; }
#ytaf-wp .ytaf-wp-list { position: relative; flex: 1; overflow: hidden; }
#ytaf-wp .ytaf-wp-item { display: flex; box-sizing: border-box; margin: 0.4vh 0.3vw; padding: 0.7vh 0.5vw; border-radius: 0.6vw; }
#ytaf-wp .ytaf-wp-item.${FOCUS_CLASS} { background: rgba(255, 255, 255, 0.2); box-shadow: 0 0 0 0.25vw #fff; }
#ytaf-wp .ytaf-wp-thumb { position: relative; flex: none; width: 11vw; height: 6.2vw; border-radius: 0.4vw; overflow: hidden; background: #303030; }
#ytaf-wp .ytaf-wp-thumb img { display: block; width: 100%; height: 100%; }
#ytaf-wp .ytaf-wp-dur { position: absolute; right: 0.3vw; bottom: 0.3vw; padding: 0 0.3vw; border-radius: 0.2vw; background: rgba(0, 0, 0, 0.8); font-size: 0.9vw; }
#ytaf-wp .ytaf-wp-text { flex: 1; min-width: 0; margin-left: 0.7vw; }
#ytaf-wp .ytaf-wp-title { font-size: 1.25vw; line-height: 1.3; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
#ytaf-wp .ytaf-wp-chan { margin-top: 0.4vh; font-size: 1.05vw; opacity: 0.8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#ytaf-wp .ytaf-wp-meta { font-size: 0.95vw; opacity: 0.65; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;

let open = false;
let items = [];
let rows = [];
let index = 0;
let panelEl = null;
let listEl = null;
let countEl = null;
let animTimer = 0;
let goTimer = 0;
// Key codes whose keyup is still to be swallowed (the keydown was ours).
const swallowUp = {};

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
  panelEl.appendChild(head);
  panelEl.appendChild(listEl);
  document.body.appendChild(panelEl);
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

/** Focuses row `i` of the list and scrolls it into view. */
function focusRow(i) {
  if (rows[index]) rows[index].classList.remove(FOCUS_CLASS);
  index = i;
  const row = rows[index];
  row.classList.add(FOCUS_CLASS);
  const pad = 8;
  const top = row.offsetTop;
  const bottom = top + row.offsetHeight;
  if (top < listEl.scrollTop + pad) listEl.scrollTop = Math.max(0, top - pad);
  else if (bottom > listEl.scrollTop + listEl.clientHeight - pad) {
    listEl.scrollTop = bottom - listEl.clientHeight + pad;
  }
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
  items = mixed.items;
  rows = [];
  listEl.textContent = '';
  for (let i = 0; i < items.length; i++) {
    const row = buildRow(items[i]);
    rows.push(row);
    listEl.appendChild(row);
  }
  listEl.scrollTop = 0;
  index = 0;
  rows[0].classList.add(FOCUS_CLASS);
  const s = mixed.stats;
  countEl.textContent = 'For you ' + s.personal + ' \u00B7 Related ' + s.related;
  window.__ytafWatchPanelStats = s;
  log.info('Panel open:', JSON.stringify(s));
  rememberShown(items);
  open = true;
  animate();
  document.documentElement.classList.add(OPEN_CLASS);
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
 * Plays a feed item through the same hash route YouTube's own tiles use. There is no page-load
 * fallback: a reload sends the app back through the account picker, so if YouTube ever ignores
 * the route the current video simply keeps playing.
 */
function playItem(item) {
  closePanel(false, true);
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
    const mixed = mixFeed(getFeedSources());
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
  } else if (code !== KEY_RIGHT) {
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
