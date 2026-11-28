// TEMPORARY diagnostic: finds what YouTube's own watch-page panel is, so it can be moved right.
// Once per app launch on the watch page it sends a synthetic DOWN (features/watch-panel ignores
// synthetic keys, so the app opens its own panel), watches what appears, and prints the large new
// elements in a corner box: tag, class names, size, place. Delete this file and its import in
// userScript.js once the moving CSS exists.
import { isWatchPage } from '../../core/page-state.js';
import { REMOTE_KEYS, sendKey } from '../../core/remote.js';
import { createLogger } from '../../core/log.js';

const log = createLogger('NativeProbe');
const SETTLE_MS = 2500; // after a watch page appears, before the panel is opened
const WATCH_MS = 1800; // how long what appeared is looked at
const MIN_AREA = 0.12; // the share of the screen a candidate has to cover
const MAX_ROWS = 4;
const REPORT_MS = 25000;

let fired = false;
let box = null;
let hideTimer = 0;

/** { area, text } for an element worth reporting, or null (one of ours, or a leaf). */
function candidateOf(el) {
  if ((el.id || '').indexOf('ytaf-') === 0) return null;
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).join('.') : '';
  if (cls.indexOf('ytaf-') >= 0) return null;
  const r = el.getBoundingClientRect();
  const size = Math.round(r.width) + 'x' + Math.round(r.height);
  const at = '@' + Math.round(r.left) + ',' + Math.round(r.top);
  const text = el.tagName.toLowerCase() + (cls ? '.' + cls : '') + '  ' + size + ' ' + at;
  return { area: r.width * r.height, text: text.slice(0, 110) };
}

/** Watches the DOM for WATCH_MS and hands the large elements added meanwhile to done. */
function watchForPanel(done) {
  const found = [];
  const minArea = window.innerWidth * window.innerHeight * MIN_AREA;
  const observer = new MutationObserver((records) => {
    for (let i = 0; i < records.length; i++) {
      const added = records[i].addedNodes;
      for (let j = 0; j < added.length; j++) {
        const el = added[j];
        if (!el || el.nodeType !== 1) continue;
        const hit = candidateOf(el);
        if (hit && hit.area >= minArea) found.push(hit);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => {
    observer.disconnect();
    done(found);
  }, WATCH_MS);
}

/** Draws lines in the corner box (created on first use); it removes itself after a while. */
function showReport(lines) {
  if (!box) {
    box = document.createElement('div');
    box.id = 'ytaf-native-probe';
    box.style.cssText =
      'position:fixed;top:2vh;left:2vw;z-index:99999;max-width:72vw;padding:1vw;' +
      'background:rgba(0,0,0,0.9);color:#9f9;white-space:pre-wrap;word-break:break-all;' +
      'font:1.15vw/1.45 monospace;border:0.2vw solid #9f9;border-radius:0.6vw;';
    document.body.appendChild(box);
  }
  box.textContent = lines.join('\n');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (box) box.remove();
  }, REPORT_MS);
}

/** Opens the app's own panel and reports what came with it. Runs once per launch. */
function run() {
  if (fired) return;
  fired = true;
  const body = typeof document.body.className === 'string' ? document.body.className : '';
  log.info('Probe: opening the app panel');
  watchForPanel((found) => {
    found.sort((a, b) => b.area - a.area);
    const lines = ['NATIVE PANEL PROBE', 'body: ' + body.slice(0, 110)];
    for (let i = 0; i < found.length && i < MAX_ROWS; i++) lines.push(found[i].text);
    if (!found.length) lines.push('nothing large appeared');
    showReport(lines);
    log.info('Probe report:', lines.join(' | '));
  });
  sendKey(REMOTE_KEYS.DOWN);
}

function arm() {
  setTimeout(() => {
    if (isWatchPage()) run();
  }, SETTLE_MS);
}

window.addEventListener('ytaf-page-update', (e) => {
  if (e.detail.isWatch) arm();
});
if (isWatchPage()) arm();
