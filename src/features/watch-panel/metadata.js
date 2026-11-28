// The desktop-style info block under the shrunk player: the title, the channel
// row (avatar, name, subscriber count), the view count and the like/dislike
// counts, then the description.
//
// Everything shown comes from data the page really has: the title, channel,
// views and description from the player response (feed.js), the likes and
// dislikes from the Return YouTube Dislike API (return-dislike/api.js), and the
// avatar and subscriber count from YouTube's own metadata in the page. A value
// that is not known is left out of the block; nothing here is made up.
import { getCachedVotes, fetchVotes, setCachedVotes } from '../return-dislike/api.js';
import { SELECTORS } from '../../core/selectors.js';
import { createLogger } from '../../core/log.js';

const log = createLogger('WatchMeta');

const ROOT_ID = 'ytaf-wd';
const HIDDEN_CLASS = 'ytaf-wd-off';
const DESC_OPEN_CLASS = 'ytaf-wd-open';
// YouTube's own metadata blocks an avatar and a subscriber count are read from.
const OWNER_SELECTOR = 'ytlr-video-owner-renderer, ytlr-watch-metadata';
const SUBSCRIBERS_RE = /(\d[\d.,]*[KMB]?\s+subscribers?)/i;
const VIEWS_RE = /(\d[\d.,]*[KMB]?)\s+views?/i;
// A whole line of the page that is exactly a count: "1.4M views", "1.2M subscribers".
const VIEW_LINE_RE = /^(\d[\d.,]*[KMB]?)\s+views?$/i;
const SUB_LINE_RE = /^\d[\d.,]*[KMB]?\s+subscribers?$/i;
// The description body of YouTube's own watch metadata, when the page renders it.
const DESC_SELECTOR =
  'ytlr-expandable-video-description-body-renderer, ytlr-video-description-renderer, [idomkey="description"]';
// The avatar and the subscriber count can land a moment after the panel opens.
const RELOOK_MS = 1500;

let root = null;
let els = null;
let descOpen = false;
let votesFor = '';
let relookTimer = 0;

/** A div with a class, added to `parent`. */
function add(parent, cls) {
  const div = document.createElement('div');
  div.className = cls;
  parent.appendChild(div);
  return div;
}

/** Shows `text` in `el`, or hides `el` when there is nothing to show. */
function setText(el, text) {
  el.textContent = text || '';
  el.style.display = text ? '' : 'none';
}

/** 1234567 as "1,234,567" (the grouping the TV's language uses). */
function grouped(n) {
  try {
    return Number(n).toLocaleString();
  } catch {
    return String(n);
  }
}

/** A view count as a number: 123456, "123456", or the page's "4,723,124 views". 0 when unknown. */
function countOf(value) {
  if (typeof value === 'number') return value;
  const m = /(\d[\d.,]*)\s*([KMB])?/i.exec(String(value || ''));
  if (!m) return 0;
  const n = Number(m[1].replace(/,/g, ''));
  if (!isFinite(n)) return 0;
  const mult = m[2] ? { k: 1000, m: 1000000, b: 1000000000 }[m[2].toLowerCase()] : 1;
  return Math.round(n * mult);
}

/** The id of the video the page is on, from the URL, or ''. */
function videoIdFromUrl() {
  const m = /[?&]v=([\w-]{11})/.exec(window.location.hash || window.location.search || '');
  return m ? m[1] : '';
}

/** 1234 as "1.2K", 1234567 as "1.2M": the short form YouTube uses on its buttons. */
function compact(n) {
  const value = Number(n);
  if (!isFinite(value) || value < 0) return '';
  if (value < 1000) return String(Math.round(value));
  const units = ['K', 'M', 'B'];
  let v = value;
  let u = -1;
  while (v >= 1000 && u < units.length - 1) {
    v = v / 1000;
    u++;
  }
  return (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10) + units[u];
}

/** Builds the block once and returns its parts. */
function mount() {
  if (root) return els;
  root = document.createElement('div');
  root.id = ROOT_ID;
  const title = add(root, 'ytaf-wd-title');

  // The desktop site's line under the title: the view count on the left, the thumbs on the right.
  const statline = add(root, 'ytaf-wd-statline');
  const views = add(statline, 'ytaf-wd-views');
  const actions = add(statline, 'ytaf-wd-actions');
  const likePill = add(actions, 'ytaf-wd-pill');
  const likeIcon = document.createElement('span');
  likeIcon.className = 'ytaf-wd-icon';
  likeIcon.textContent = '\uD83D\uDC4D';
  likePill.appendChild(likeIcon);
  const like = add(likePill, 'ytaf-wd-count');
  const dislikePill = add(actions, 'ytaf-wd-pill');
  const dislikeIcon = document.createElement('span');
  dislikeIcon.className = 'ytaf-wd-icon';
  dislikeIcon.textContent = '\uD83D\uDC4E';
  dislikePill.appendChild(dislikeIcon);
  const dislike = add(dislikePill, 'ytaf-wd-count');

  const row = add(root, 'ytaf-wd-chrow');
  const avatar = add(row, 'ytaf-wd-avatar');
  const initial = document.createElement('span');
  initial.className = 'ytaf-wd-initial';
  avatar.appendChild(initial);
  const col = add(row, 'ytaf-wd-chcol');
  const chan = add(col, 'ytaf-wd-chan');
  const subs = add(col, 'ytaf-wd-subs');

  const desc = add(root, 'ytaf-wd-desc');
  const hint = add(root, 'ytaf-wd-hint');
  // Only filled when the channel could not be found: the page's own lines, for the next build.
  const probe = add(root, 'ytaf-wd-probe');
  document.body.appendChild(root);

  els = {
    title: title,
    views: views,
    likePill: likePill,
    like: like,
    dislikePill: dislikePill,
    dislike: dislike,
    avatar: avatar,
    initial: initial,
    chan: chan,
    subs: subs,
    desc: desc,
    hint: hint,
    probe: probe,
    avatarSrc: ''
  };
  return els;
}

/** The avatar image for `url` (created the first time), or the channel's first letter. */
function setAvatar(url, channel) {
  els.avatarSrc = url || '';
  els.initial.textContent = (channel || '?').trim().charAt(0).toUpperCase();
  els.initial.style.display = url ? 'none' : '';
  let img = els.avatar.querySelector('img');
  if (!url) {
    if (img) img.remove();
    return;
  }
  if (!img) {
    img = document.createElement('img');
    img.alt = '';
    els.avatar.appendChild(img);
  }
  if (img.getAttribute('src') !== url) img.src = url;
  img.style.display = '';
}

/**
 * The text lines of a subtree, shadow roots included, in reading order. The TV app builds its
 * components out of elements whose text sits inside their own shadow tree, where a plain
 * textContent sees nothing; runs that share a line are joined back into one line.
 */
function textLines(node) {
  const runs = [];
  const walk = (n, depth) => {
    if (!n || depth > 14) return;
    if (n.nodeType === 3) {
      const t = (n.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (!t) return;
      const parent = n.parentElement;
      const r = parent && parent.getBoundingClientRect ? parent.getBoundingClientRect() : null;
      const onScreen = r && (r.width || r.height);
      runs.push({ text: t, top: onScreen ? Math.round(r.top) : -1 });
      return;
    }
    if (n.nodeType !== 1 && n.nodeType !== 11) return;
    const kids = n.childNodes;
    if (kids) for (let i = 0; i < kids.length; i++) walk(kids[i], depth + 1);
    if (n.shadowRoot) walk(n.shadowRoot, depth + 1);
  };
  walk(node, 0);
  const lines = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    const last = lines[lines.length - 1];
    if (last && run.top >= 0 && Math.abs(last.top - run.top) <= 6) last.text += ' ' + run.text;
    else lines.push({ text: run.text, top: run.top });
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) out.push(lines[i].text);
  return out;
}

/** The first channel avatar image of an element's subtree, shadow roots included, or ''. */
function findAvatar(node) {
  let found = '';
  const walk = (n, depth) => {
    if (!n || found || depth > 14) return;
    if (n.nodeType === 1) {
      if (n.tagName === 'IMG') {
        const src = n.getAttribute('src') || n.src || '';
        if (src.indexOf('yt3.') >= 0) {
          found = src;
          return;
        }
      }
      const kids = n.children;
      for (let i = 0; i < kids.length; i++) {
        walk(kids[i], depth + 1);
        if (found) return;
      }
      if (n.shadowRoot) walk(n.shadowRoot, depth + 1);
      return;
    }
    if (!n.childNodes) return;
    const kids = n.childNodes;
    for (let i = 0; i < kids.length; i++) {
      walk(kids[i], depth + 1);
      if (found) return;
    }
  };
  walk(node, 0);
  return found;
}

/**
 * Every text line of the app's page, in document order, leaving out our own blocks and the tags
 * that hold no visible text. The watch page on this TV keeps parts of its metadata in places that
 * differ between versions, so the counts are found by their shape ("1.4M views") rather than by
 * knowing which element holds them.
 */
function pageLines() {
  const out = [];
  const walk = (n, depth) => {
    if (!n || depth > 20 || out.length > 3000) return;
    if (n.nodeType === 3) {
      const t = (n.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (t) out.push(t);
      return;
    }
    if (n.nodeType !== 1 && n.nodeType !== 11) return;
    if (n.nodeType === 1) {
      const tag = n.tagName;
      if (
        n.id === ROOT_ID ||
        n.id === 'ytaf-wp' ||
        tag === 'SCRIPT' ||
        tag === 'STYLE' ||
        tag === 'NOSCRIPT'
      ) {
        return;
      }
    }
    const kids = n.childNodes;
    if (kids) for (let i = 0; i < kids.length; i++) walk(kids[i], depth + 1);
    if (n.shadowRoot) walk(n.shadowRoot, depth + 1);
  };
  walk(document.body, 0);
  return out;
}

/**
 * What YouTube's own watch metadata shows for this video: title, channel name, subscriber count,
 * view count, description and avatar. The player response can arrive after the layout was opened,
 * and on this TV app it carries little more than the video id, so this is where most of it comes
 * from. A value that is not on the page stays empty.
 */
function readDomMeta() {
  const out = { title: '', channel: '', subs: '', views: '', description: '', avatar: '' };
  const titleEl =
    document.querySelector(SELECTORS.TITLE_TEXT) ||
    document.querySelector(SELECTORS.TITLE_TEXT_TRAY);
  if (titleEl) out.title = (titleEl.textContent || '').replace(/\s+/g, ' ').trim();

  const meta = document.querySelector('ytlr-watch-metadata');
  const region = meta || document.querySelector(OWNER_SELECTOR);
  const lines = region ? textLines(region) : [];
  let subsAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const sub = SUBSCRIBERS_RE.exec(line);
    if (sub && subsAt < 0) {
      out.subs = sub[1].trim();
      subsAt = i;
      continue;
    }
    if (!out.views) {
      const view = VIEWS_RE.exec(line);
      if (view) out.views = view[1].trim();
    }
  }
  if (subsAt >= 0) {
    // The channel name sits on the subscriber line or right above it ("Name", then "1.2M
    // subscribers", or both on one line).
    const line = lines[subsAt];
    const m = SUBSCRIBERS_RE.exec(line);
    const before = m
      ? line
          .slice(0, m.index)
          .replace(/[\s\u00b7\u2022|,-]+$/, '')
          .trim()
      : '';
    out.channel = before || (subsAt > 0 ? lines[subsAt - 1].trim() : '');
  }
  if (region) out.avatar = findAvatar(region);

  if (!out.channel || !out.subs || !out.views) {
    const lines = pageLines();
    for (let i = 0; i < lines.length && !out.subs; i++) {
      if (SUB_LINE_RE.test(lines[i])) {
        out.subs = lines[i].trim();
        if (i > 0) out.channel = lines[i - 1].trim();
      }
    }
    if (!out.views) {
      for (let i = 0; i < lines.length; i++) {
        const m = VIEW_LINE_RE.exec(lines[i]);
        if (m) {
          out.views = m[1].trim();
          break;
        }
      }
    }
    // Nothing found means the page is not showing it where it can be read; the lines above are
    // printed under the block so the next build can read the right place.
    if (!out.channel) out.probe = lines.length + ': ' + lines.slice(0, 12).join(' | ');
  }

  const descEl = document.querySelector(DESC_SELECTOR);
  if (descEl) {
    const desc = textLines(descEl).join('\n').trim();
    if (desc) out.description = desc.slice(0, 2000);
  }
  return out;
}

/** The avatar URL and subscriber text of YouTube's own metadata for this video, when present. */
function readOwner() {
  const out = { avatar: '', subs: '' };
  const nodes = document.querySelectorAll(OWNER_SELECTOR);
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!out.avatar) {
      const img = node.querySelector('img');
      const src = img && (img.getAttribute('src') || img.src);
      if (typeof src === 'string' && src.indexOf('yt3.') >= 0) out.avatar = src;
    }
    if (!out.subs) {
      const m = SUBSCRIBERS_RE.exec(node.textContent || '');
      if (m) out.subs = m[1].trim();
    }
    if (out.avatar && out.subs) break;
  }
  return out;
}

/** Writes the like and dislike counts the API gave for this video. */
function showVotes(votes) {
  if (!votes) return;
  const likes = typeof votes.likes === 'number' ? votes.likes : null;
  const dislikes = typeof votes.dislikes === 'number' ? votes.dislikes : null;
  setText(els.like, likes === null ? '' : compact(likes));
  setText(els.dislike, dislikes === null ? '' : compact(dislikes));
  els.likePill.style.display = likes === null ? 'none' : '';
  els.dislikePill.style.display = dislikes === null ? 'none' : '';
  // The view count from the player response is exact; this one is the fallback.
  if (!els.views.textContent && typeof votes.viewCount === 'number') {
    setText(els.views, grouped(votes.viewCount) + ' views');
  }
}

/** Asks the API once per video for its like and dislike counts; a failure just leaves them out. */
function loadVotes(id) {
  if (!id || votesFor === id) return;
  votesFor = id;
  const cached = getCachedVotes(id);
  if (cached) {
    showVotes(cached);
    return;
  }
  const request = fetchVotes(id);
  request.promise
    .then((votes) => {
      if (votesFor !== id) return;
      setCachedVotes(id, votes);
      showVotes(votes);
    })
    .catch((e) => log.debug('Likes/dislikes unavailable:', e && e.message));
}

/**
 * Fills the block for the video `current` (feed.js) and places it at `place` ({ left, top, width }
 * in px, under the shrunk player).
 */
export function showMetadata(current, place) {
  mount();
  const dom = readDomMeta();
  const title = current.title || dom.title;
  const channel = current.channel || dom.channel;
  const hasInfo = !!(title || channel);
  root.classList.remove(HIDDEN_CLASS);
  if (!hasInfo) root.classList.add(HIDDEN_CLASS);
  root.style.left = place.left + 'px';
  root.style.top = place.top + 'px';
  root.style.width = place.width + 'px';

  descOpen = false;
  els.desc.classList.remove(DESC_OPEN_CLASS);
  els.title.textContent = title;

  const views = countOf(current.views || dom.views);
  setText(els.views, views > 0 ? grouped(views) + ' views' : '');

  els.chan.textContent = channel;
  const owner = readOwner();
  setAvatar(owner.avatar || dom.avatar, channel);
  setText(els.subs, owner.subs || dom.subs);

  const desc = current.description || dom.description;
  els.desc.textContent = desc;
  els.desc.style.display = desc ? '' : 'none';
  els.hint.textContent = current.description ? 'Press RIGHT to read more' : '';

  setText(els.like, '');
  setText(els.dislike, '');
  els.likePill.style.display = 'none';
  els.dislikePill.style.display = 'none';
  setText(els.probe, channel ? '' : dom.probe || 'no channel, no lines');
  loadVotes(current.id || videoIdFromUrl());

  clearTimeout(relookTimer);
  relookTimer = setTimeout(() => {
    const late = readOwner();
    const again = readDomMeta();
    if (late.avatar || again.avatar) setAvatar(late.avatar || again.avatar, channel);
    if (late.subs || again.subs) setText(els.subs, late.subs || again.subs);
    // The player response and the watch metadata can both land after the first fill.
    if (!els.title.textContent) els.title.textContent = again.title;
    if (!els.chan.textContent) els.chan.textContent = again.channel;
    setText(els.probe, els.chan.textContent ? '' : again.probe || 'no channel, no lines');
    if (!els.views.textContent && again.views) {
      setText(els.views, grouped(countOf(again.views)) + ' views');
    }
    if (els.desc.style.display === 'none' && again.description) {
      els.desc.textContent = again.description;
      els.desc.style.display = '';
    }
  }, RELOOK_MS);
}

/** RIGHT with the layout open: more lines of the description, or fewer. */
export function toggleMetadataDescription() {
  if (!els || !els.desc.textContent) return;
  descOpen = !descOpen;
  els.desc.classList.toggle(DESC_OPEN_CLASS, descOpen);
  els.hint.textContent = descOpen ? 'Press RIGHT to collapse' : 'Press RIGHT to read more';
}
