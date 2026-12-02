// Liquid glass: real edge refraction for buttons and bars.
// Each element gets an SVG displacement filter whose map is generated for its exact size and corner
// radius, so the backdrop bends inward near the rim like a thick glass lens (used via backdrop-filter).
const NS = 'http://www.w3.org/2000/svg';
let defs = null;
let seq = 0;

function ensureDefs() {
  if (defs) return defs;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  defs = document.createElementNS(NS, 'defs');
  svg.appendChild(defs);
  document.body.appendChild(svg);
  return defs;
}

// Signed distance to a rounded rectangle centered in w x h (negative inside).
function sdf(x, y, w, h, r) {
  const qx = Math.abs(x - w / 2) - (w / 2 - r);
  const qy = Math.abs(y - h / 2) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Displacement map: R/G encode a vector pointing inward, strongest at the rim and fading over the bezel.
function makeMap(w, h, r, bezel) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  const img = g.createImageData(w, h);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = x + 0.5, py = y + 0.5;
      const s = sdf(px, py, w, h, r);
      let R = 128, G = 128;
      const inside = -s;
      if (inside > 0 && inside < bezel) {
        const nx = sdf(px + 0.5, py, w, h, r) - sdf(px - 0.5, py, w, h, r);
        const ny = sdf(px, py + 0.5, w, h, r) - sdf(px, py - 0.5, w, h, r);
        const len = Math.hypot(nx, ny) || 1;
        const t = 1 - inside / bezel;
        const k = t * t * (3 - 2 * t); // smoothstep: lens-like falloff
        R = 128 - (nx / len) * k * 127;
        G = 128 - (ny / len) * k * 127;
      }
      const i = (y * w + x) * 4;
      d[i] = R; d[i + 1] = G; d[i + 2] = 128; d[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  // The map is softened here, once, the same amount the filter used to soften it (feGaussianBlur 1.2) on every
  // frame the glass was drawn: whenever anything moved behind a button (a song change, a panel sliding), every
  // button blurred its own unchanging map again.
  const s = document.createElement('canvas');
  s.width = w; s.height = h;
  const sg = s.getContext('2d');
  sg.filter = 'blur(1.2px)';
  sg.drawImage(c, 0, 0);
  return s.toDataURL();
}

// The filters, shared by every element of the same size and shape, and counted: when no element uses one
// any more (a bar that changed size, a dialog that closed) it is taken out of the page. Before, every size an
// element had ever had (every step of a window resize) left a filter with a full-size picture in it behind.
const filters = new Map(); // key -> { id, node, users }
const byId = new Map(); // id -> the same entry

function filterFor(w, h, r, opts) {
  const bezel = Math.max(4, Math.min(opts.bezel ?? Math.min(w, h) * 0.28, Math.min(w, h) / 2));
  const scale = Math.round(Math.min(opts.scale ?? Math.min(w, h) * 0.42, 70));
  const key = `${w}x${h}r${r}b${bezel | 0}s${scale}`;
  const had = filters.get(key);
  if (had) return had.id;
  const id = `lg${++seq}`;
  const f = document.createElementNS(NS, 'filter');
  f.setAttribute('id', id);
  f.setAttribute('x', '0'); f.setAttribute('y', '0');
  f.setAttribute('width', String(w)); f.setAttribute('height', String(h));
  f.setAttribute('filterUnits', 'userSpaceOnUse');
  f.setAttribute('primitiveUnits', 'userSpaceOnUse');
  f.setAttribute('color-interpolation-filters', 'sRGB');
  f.innerHTML = `
    <feImage href="${makeMap(w, h, r, bezel)}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>
    <feDisplacementMap in="SourceGraphic" in2="map" scale="${scale}" xChannelSelector="R" yChannelSelector="G"/>`;
  ensureDefs().appendChild(f);
  const entry = { id, key, node: f, users: 0 };
  filters.set(key, entry);
  byId.set(id, entry);
  return id;
}

const applied = new WeakMap(); // el -> its options
const using = new WeakMap(); // el -> the id of the filter it has
const setTo = new WeakMap(); // el -> the backdrop-filter value last given to it
const live = new Set();

function release(el) {
  const id = using.get(el);
  if (!id) return;
  using.delete(el);
  const e = byId.get(id);
  if (e && --e.users <= 0) { e.node.remove(); filters.delete(e.key); byId.delete(id); }
}

// An element's size and corner, read without writing anything (several are read in a row, then written:
// reading after a write would make the page work its styles out again for each one). A ResizeObserver entry's
// size is used when there is one, so nothing has to be laid out to read it.
function measure(el, box) {
  const w = box ? Math.round(box.inlineSize) : el.offsetWidth;
  const h = box ? Math.round(box.blockSize) : el.offsetHeight;
  const r = w && h ? parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0 : 0;
  return { w, h, r };
}

function apply(el, m) {
  // solid themes (cyberpunk, last of us) have no glass: no refraction filter at all (and no GPU cost)
  if (document.documentElement.classList.contains('theme-solid')) { release(el); setTo.delete(el); el.style.backdropFilter = ''; return; }
  const { w, h } = m;
  if (!w || !h) {
    // gone from the page for good: its filter can go too
    if (!el.isConnected) { release(el); live.delete(el); ro.unobserve(el); }
    return;
  }
  const r = Math.min(m.r, Math.min(w, h) / 2);
  let opts = applied.get(el) || {};
  // bubble buttons are solid lenses: the whole face magnifies, not just the rim
  const html = document.documentElement.classList;
  if (el.classList.contains('aq-btn') && html.contains('btn-bubble')) {
    opts = { ...opts, bezel: Math.min(w, h) / 2, scale: Math.min(w, h) * 0.55 };
  } else if (html.contains('btn-ios')) {
    // iOS glass: a wide, strong lens band around the rim and a flat clear centre
    opts = { ...opts, bezel: Math.min(w, h) * 0.32, scale: Math.min(w, h) * 0.6 };
  }
  const id = filterFor(w, h, r, opts);
  if (using.get(el) !== id) {
    byId.get(id).users++;
    release(el);
    using.set(el, id);
  }
  const blur = opts.blur ?? 0.8;
  const v = `blur(${blur}px) url(#${id}) saturate(1.5) brightness(1.1)`;
  // (the style reads back reworded, url("#…"), so what was set is remembered here instead)
  if (setTo.get(el) !== v || !el.style.backdropFilter) { el.style.backdropFilter = v; setTo.set(el, v); }
}

function update(el) { apply(el, measure(el)); }

// Elements that change size (a bar while the window is resized, a panel sliding) keep the filter they have until
// their size has held still for a moment, then get one for their new size. A new map is a full-size picture
// worked out pixel by pixel and encoded on the main thread: doing that for every frame of a resize was a
// stutter of its own, for a change in the bend of the rim nobody can see mid-motion.
const SETTLE_MS = 140;
const pending = new Set();
let settleT = 0;
const settle = () => {
  settleT = 0;
  const els = [...pending].filter((el) => live.has(el));
  pending.clear();
  const ms = els.map((el) => measure(el)); // all the reads, then all the writes
  els.forEach((el, i) => apply(el, ms[i]));
};
const ro = new ResizeObserver((entries) => {
  const now = [];
  for (const e of entries) {
    const el = e.target;
    if (using.has(el) && el.isConnected) { pending.add(el); continue; }
    now.push([el, e.borderBoxSize?.[0]]);
  }
  if (pending.size) { clearTimeout(settleT); settleT = setTimeout(settle, SETTLE_MS); }
  const ms = now.map(([el, box]) => measure(el, box));
  now.forEach(([el], i) => apply(el, ms[i]));
});

// Aero fill: buttons get a pool of liquid (two drifting wave layers, rising bubbles) under the icon
// and a glossy cap over it; bars and cards only get the gloss.
const BUTTONS = 'button, .btn, .chip, .fchip';
function fill(el, position) {
  if (el.querySelector(':scope > .aq-gloss')) return;
  const isBtn = el.matches(BUTTONS) && !el.matches('.tile');
  if ((position ?? getComputedStyle(el).position) === 'static') el.style.position = 'relative';
  el.classList.add('aq-host');
  if (isBtn) {
    el.classList.add('aq-btn');
    const bubbles = el.matches('.ctl-play, .nb-play, .btn:not(.ghost)') ? '<b></b><b></b><b></b><b></b>' : '';
    el.insertAdjacentHTML('afterbegin', `<span class="aq" aria-hidden="true"><span class="aq-pool"><i class="aq-w1"></i><i class="aq-w2"></i></span>${bubbles ? `<span class="aq-bub">${bubbles}</span>` : ''}</span>`);
  }
  el.insertAdjacentHTML('beforeend', '<span class="aq-gloss" aria-hidden="true"></span>');
}

// Several elements at once: every position read before any of them is changed (one style pass for all,
// instead of one per element as the library's tiles come into view while it scrolls), then every size read
// before any filter is set.
function liquidMany(items) {
  const filled = (el) => !!el.querySelector(':scope > .aq-gloss');
  const todo = items.filter(([el]) => !filled(el) || (!applied.has(el) && el.dataset.lg !== 'static'));
  if (!todo.length) return;
  const pos = todo.map(([el]) => (filled(el) ? null : getComputedStyle(el).position));
  todo.forEach(([el], i) => fill(el, pos[i]));
  const glass = todo.filter(([el]) => !applied.has(el) && el.dataset.lg !== 'static');
  for (const [el, opts] of glass) { applied.set(el, opts || {}); live.add(el); ro.observe(el); }
  const ms = glass.map(([el]) => measure(el));
  glass.forEach(([el], i) => apply(el, ms[i]));
}

export function liquid(el, opts = {}) { liquidMany([[el, opts]]); }

// Rebuild every filter (after the button style changes).
export function refreshLiquid() {
  const els = [];
  for (const el of live) {
    if (!el.isConnected) { live.delete(el); ro.unobserve(el); release(el); continue; }
    els.push(el);
  }
  const ms = els.map((el) => measure(el));
  els.forEach((el, i) => apply(el, ms[i]));
}

export function liquidAll(root = document) {
  liquidMany([...root.querySelectorAll('.lg')].map((el) => [el, {
    blur: el.dataset.lgBlur ? +el.dataset.lgBlur : undefined,
    scale: el.dataset.lgScale ? +el.dataset.lgScale : undefined,
  }]));
}

// Elements added later (library tiles, dialogs) pick up the effect automatically.
export function watchLiquid() {
  new MutationObserver((muts) => {
    const add = new Set();
    for (const m of muts) {
      // a button whose content was replaced (innerHTML/textContent) gets its liquid back
      if (m.target.classList?.contains('lg') && m.removedNodes.length) fill(m.target);
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.classList.contains('lg')) add.add(n);
        if (n.firstElementChild) n.querySelectorAll('.lg').forEach((el) => add.add(el));
      }
    }
    if (add.size) liquidMany([...add].map((el) => [el, {}]));
  }).observe(document.body, { childList: true, subtree: true });
}
