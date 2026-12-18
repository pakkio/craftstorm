// Window manager for the HUD panels: every panel is a window you can drag by
// its header, close with the x, and reopen from the dock at the top of the
// screen. All start closed; position and open/closed are remembered.
//
// It never touches the panels' content or app.js's own show/hide logic. A
// closed window gets `display: none !important`, an open one is forced visible
// with `!important` (so a window opened from the dock appears even before app.js
// has anything to put in it). The header is a CSS pseudo-element (see index.html),
// so app.js can keep rebuilding a panel with innerHTML without wiping it; drags
// are recognised by hit-testing the pointer against the panel's top strip.

const STORE_KEY = 'craftstorm_windows';

// kind 'bar'  : full-width header strip with a close x (text panels)
// kind 'row'  : grip on the left of a horizontal toolbar
// kind 'col'  : grip on top of a vertical pad
const WINDOWS = [
  { id: 'chatlog',      title: 'Chat',      kind: 'bar', dock: false },
  { id: 'implog',       title: 'IMs',       kind: 'bar', dock: true },
  { id: 'voice-roster', title: 'Voice',     kind: 'bar', dock: false },
  { id: 'nearby-av',    title: 'People',    kind: 'bar', dock: false },
  { id: 'friends-panel', title: 'Friends',  kind: 'bar', dock: false },
  { id: 'history-win',  title: 'History',  kind: 'bar', dock: false },
  { id: 'toolbar',      title: 'Tools',     kind: 'row', dock: true },
  { id: 'campad',       title: 'Camera',    kind: 'col', dock: true },
  { id: 'inventory',    title: 'Inventory', kind: 'bar', dock: false },
  { id: 'editor',       title: 'Edit',      kind: 'bar', dock: false },
];
const BAR_H = 26;   // keep in step with .win-bar::before in index.html
const RESIZE = 16;  // bottom-right resize corner of 'bar' windows
const MIN_W = 180, MIN_H = 90;
const GRIP = 18;

function load() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch { return {}; }
}
function save(state) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch {}
}

function init() {
  const state = load();
  const wins = [];

  const dock = document.createElement('div');
  dock.id = 'win-dock';
  dock.setAttribute('role', 'toolbar');
  dock.setAttribute('aria-label', 'Windows');
  document.body.appendChild(dock);

  for (const def of WINDOWS) {
    const el = document.getElementById(def.id);
    if (!el) continue;
    const w = { def, el, open: false, btn: null };
    wins.push(w);

    el.classList.add('win', def.kind === 'bar' ? 'win-bar' : def.kind === 'row' ? 'win-grip-row' : 'win-grip-col');
    el.setAttribute('data-win-title', def.title);

    const saved = state[def.id] || {};
    if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) place(el, saved.x, saved.y);
    if (def.kind === 'bar' && Number.isFinite(saved.w) && Number.isFinite(saved.h)) size(el, saved.w, saved.h);
    setOpen(w, !!saved.open, false);

    if (def.dock !== false) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dock-btn';
      btn.textContent = def.title;
      btn.title = `Show or hide the ${def.title} window`;
      btn.setAttribute('aria-pressed', 'false');
      btn.addEventListener('click', () => { setOpen(w, !w.open, true); if (w.open) raise(el); });
      dock.appendChild(btn);
      w.btn = btn;
    }

    el.addEventListener('pointerdown', (e) => onDown(e, w));
  }

  // Global text size: A- / A+ at the end of the dock scale the content of
  // every window, the map and the chat bar together (CSS var --ui-fs,
  // index.html). Remembered in localStorage.
  const FS_KEY = 'craftstorm.uiFontScale', FS_MIN = 0.7, FS_MAX = 2;
  const applyFs = (v) => {
    document.documentElement.style.setProperty('--ui-fs', String(v));
    window.craftUiFs = v;   // read by app.js updateLabelScale (name tags, llSetText)
    fsLabel.textContent = `${Math.round(v * 100)}%`;
  };
  let fs = Math.min(FS_MAX, Math.max(FS_MIN, parseFloat(localStorage.getItem(FS_KEY)) || 1));
  const stepFs = (dir) => {
    fs = dir ? Math.round(Math.min(FS_MAX, Math.max(FS_MIN, fs + dir * 0.1)) * 10) / 10 : 1;
    localStorage.setItem(FS_KEY, String(fs));
    applyFs(fs);
  };
  const fsBtn = (text, title, dir) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'dock-btn dock-fs'; b.textContent = text; b.title = title;
    b.addEventListener('click', () => stepFs(dir));
    return b;
  };
  // The + and - keys do the same anywhere, except while typing in a field.
  // Ctrl/Cmd +/- is left to the browser's own page zoom.
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const dir = (e.key === '+' || e.code === 'NumpadAdd') ? 1
      : (e.key === '-' || e.code === 'NumpadSubtract') ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    stepFs(dir);
  }, true);
  const fsLabel = fsBtn('100%', 'Text size: click to reset to 100%', 0);
  dock.append(fsBtn('A\u2212', 'Smaller text: windows, name tags, object text (key -)', -1), fsLabel, fsBtn('A+', 'Larger text: windows, name tags, object text (key +)', 1));
  applyFs(fs);

  function persist() {
    const out = {};
    for (const w of wins) {
      const r = w.el.style;
      out[w.def.id] = {
        open: w.def.kind === 'self' ? undefined : w.open,
        x: r.left ? parseFloat(r.left) : undefined,
        y: r.top ? parseFloat(r.top) : undefined,
        w: r.width ? parseFloat(r.width) : undefined,
        h: r.height ? parseFloat(r.height) : undefined,
      };
    }
    save(out);
  }

  function setOpen(w, open, doSave) {
    w.open = open;
    w.el.classList.toggle('win-closed', !open);
    w.el.classList.toggle('win-open', open);
    if (w.btn) {
      w.btn.classList.toggle('on', open);
      w.btn.setAttribute('aria-pressed', open ? 'true' : 'false');
    }
    if (open) clampIntoView(w.el);
    if (open && doSave) raise(w.el);
    if (doSave) persist();
  }

  function place(el, x, y) {
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.right = 'auto';
    el.style.bottom = 'auto';
    if (el.classList.contains('win-self')) el.style.transform = 'none';
  }

  // Stacking: one list, last = front. Every raise renumbers the windows from
  // Z_BASE, so a clicked window always lands above all the others (the CSS
  // z-indexes 45-47 used to beat a freshly raised 41) and never climbs over
  // the dock (90) or script dialogs.
  const Z_BASE = 50;
  const stack = [];
  function raise(el) {
    const i = stack.indexOf(el);
    if (i >= 0) stack.splice(i, 1);
    stack.push(el);
    stack.forEach((x, k) => { x.style.zIndex = String(Z_BASE + k); });
  }
  for (const w of wins) raise(w.el);   // initial order: as listed

  // A user-sized window drops its CSS max sizes and scrolls its own content.
  function size(el, wpx, hpx) {
    el.style.width = `${Math.round(wpx)}px`;
    el.style.height = `${Math.round(hpx)}px`;
    el.style.maxWidth = 'none';
    el.style.maxHeight = 'none';
    el.style.boxSizing = 'border-box';
    if (getComputedStyle(el).overflowY === 'visible') el.style.overflowY = 'auto';
  }

  // Keyboard focus: the window last clicked owns the keys (app.js asks
  // craftWindows.hasFocus() and leaves movement/shortcut keys alone), as a
  // Firestorm floater does. Clicking anywhere outside a window gives the keys
  // back to the world.
  let focused = null;
  function setFocus(w) {
    if (focused === w) return;
    if (focused) focused.el.classList.remove('win-focused');
    focused = w;
    if (w) w.el.classList.add('win-focused');
  }
  document.addEventListener('pointerdown', (e) => {
    const hit = wins.find((x) => x.open && x.el.contains(e.target));
    setFocus(hit || null);
  }, true);

  function clampIntoView(el) {
    if (!el.style.left) return;           // never moved: leave it where CSS put it
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    const x = Math.min(Math.max(0, r.left), Math.max(0, window.innerWidth - Math.min(r.width, 120)));
    const y = Math.min(Math.max(0, r.top), Math.max(0, window.innerHeight - 30));
    place(el, x, y);
  }

  // Which part of the panel did the pointer land on?
  function zone(e, w) {
    if (!w.el.contains(e.target)) return null;
    const r = w.el.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    // The resize corner wins even over a child sitting under it.
    if ((w.def.kind === 'bar' || w.def.kind === 'self') && dx >= r.width - RESIZE && dy >= r.height - RESIZE) return 'resize';
    if (w.def.kind === 'self') {
      if (!w.handle || !w.handle.contains(e.target)) return null;
      return e.target.closest('button, input, select, textarea, a') ? null : 'drag';
    }
    if (e.target !== w.el) return null;   // a child (button, input, text) got it
    if (w.def.kind === 'bar') {
      if (dy > BAR_H) return null;
      return dx > r.width - 34 ? 'close' : 'drag';
    }
    if (w.def.kind === 'row') return dx <= GRIP ? 'drag' : null;
    return dy <= GRIP ? 'drag' : null;
  }

  function onDown(e, w) {
    if (e.button !== 0) return;
    raise(w.el);
    const z = zone(e, w);
    if (!z) return;
    e.preventDefault();
    e.stopPropagation();
    if (z === 'close') { setOpen(w, false, true); setFocus(null); return; }

    const r = w.el.getBoundingClientRect();
    if (z === 'resize') {
      place(w.el, r.left, r.top);
      const sx = e.clientX, sy = e.clientY;
      w.el.classList.add('win-resizing');
      try { w.el.setPointerCapture(e.pointerId); } catch {}
      const move = (ev) => {
        const nw = Math.min(Math.max(MIN_W, r.width + ev.clientX - sx), window.innerWidth - r.left);
        const nh = Math.min(Math.max(MIN_H, r.height + ev.clientY - sy), window.innerHeight - r.top);
        size(w.el, nw, nh);
      };
      const up = () => {
        w.el.classList.remove('win-resizing');
        w.el.removeEventListener('pointermove', move);
        w.el.removeEventListener('pointerup', up);
        w.el.removeEventListener('pointercancel', up);
        persist();
      };
      w.el.addEventListener('pointermove', move);
      w.el.addEventListener('pointerup', up);
      w.el.addEventListener('pointercancel', up);
      return;
    }
    const offX = e.clientX - r.left, offY = e.clientY - r.top;
    place(w.el, r.left, r.top);
    w.el.classList.add('win-dragging');
    try { w.el.setPointerCapture(e.pointerId); } catch {}
    const move = (ev) => {
      const x = Math.min(Math.max(0, ev.clientX - offX), window.innerWidth - 40);
      const y = Math.min(Math.max(0, ev.clientY - offY), window.innerHeight - 24);
      place(w.el, x, y);
    };
    const up = () => {
      w.el.classList.remove('win-dragging');
      w.el.removeEventListener('pointermove', move);
      w.el.removeEventListener('pointerup', up);
      w.el.removeEventListener('pointercancel', up);
      persist();
    };
    w.el.addEventListener('pointermove', move);
    w.el.addEventListener('pointerup', up);
    w.el.addEventListener('pointercancel', up);
  }

  // Show the cursor hint only over the draggable strip.
  document.addEventListener('pointermove', (e) => {
    if (e.buttons) return;
    for (const w of wins) {
      if (!w.open) continue;
      const z = zone(e, w);
      w.el.classList.toggle('win-over-handle', z === 'drag' || z === 'close');
      w.el.classList.toggle('win-over-resize', z === 'resize');
    }
  }, { passive: true });

  window.addEventListener('resize', () => { for (const w of wins) if (w.open) clampIntoView(w.el); });

  // Programmatic open/close (Ctrl+I toggles the inventory, see app.js).
  // An 'open' event lets a window load its content lazily on first show.
  window.craftWindows = {
    toggle(id) {
      const w = wins.find((x) => x.def.id === id);
      if (!w) return;
      setOpen(w, !w.open, true);
      if (w.open) { raise(w.el); w.el.dispatchEvent(new CustomEvent('win-open')); }
    },
    isOpen(id) { return !!wins.find((x) => x.def.id === id && x.open); },
    // True while a window owns the keyboard (see setFocus).
    hasFocus() { if (focused && !focused.open) setFocus(null); return !!focused; },
    blur() { setFocus(null); },
    raise(el) { if (wins.some((x) => x.el === el)) raise(el); },
    // A panel that shows/hides itself (the map): it gets dragging by `handle`,
    // the resize corner, focus and z-order, and its position/size are kept.
    adopt(el, { title = el.id, handle = null } = {}) {
      if (!el || wins.some((x) => x.el === el)) return;
      const w = { def: { id: el.id, title, kind: 'self', dock: false }, el, btn: null, handle };
      Object.defineProperty(w, 'open', { get: () => el.isConnected && getComputedStyle(el).display !== 'none' });
      wins.push(w);
      el.classList.add('win', 'win-self');
      const saved = load()[el.id] || {};
      if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) place(el, saved.x, saved.y);
      if (Number.isFinite(saved.w) && Number.isFinite(saved.h)) size(el, saved.w, saved.h);
      el.addEventListener('pointerdown', (e) => onDown(e, w));
      raise(el);
    },
  };
  // Opening from the dock fires the same event.
  for (const w of wins) w.btn?.addEventListener('click', () => { if (w.open) w.el.dispatchEvent(new CustomEvent('win-open')); });

  // The dock stays out of the way of the login card.
  const login = document.getElementById('login');
  const syncDock = () => {
    const loggedIn = !login || getComputedStyle(login).display === 'none';
    document.body.classList.toggle('logged-in', loggedIn);
    dock.classList.toggle('show', loggedIn);
  };
  syncDock();
  if (login) new MutationObserver(syncDock).observe(login, { attributes: true, attributeFilter: ['style', 'class'] });
}

// Always-on frame-rate chip, independent of the Info window (which starts
// closed). Counts real animation frames of this page, so it reports what the
// user actually sees, including time lost to GPU waits.
function initFps() {
  const chip = document.createElement('div');
  chip.id = 'fps-chip';
  chip.title = 'Frames per second (real, measured in the browser)';
  chip.textContent = 'FPS --';
  document.body.appendChild(chip);
  let frames = 0, last = performance.now();
  const tick = (now) => {
    frames++;
    const dt = now - last;
    if (dt >= 500) {
      const fps = frames * 1000 / dt;
      chip.textContent = `FPS ${Math.round(fps)}`;
      chip.dataset.level = fps >= 30 ? 'good' : fps >= 15 ? 'ok' : 'bad';
      frames = 0; last = now;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { init(); initFps(); });
else { init(); initFps(); }
