// Inventory window (Ctrl+I, or "Inventory" in the dock).
//
// Folders are listed lazily through the bridge (FetchInventoryDescendents2):
// the root on first open, each folder when it is expanded. Typing in the
// filter shows matching items from everything loaded so far and quietly loads
// the remaining folders in the background so the search becomes complete.
// Click selects, double-click views (textures/snapshots open in a viewer,
// everything else shows its properties). Rez drops an object two metres in
// front of the avatar; Wear attaches an object (clothing and body parts need
// an outfit rebake the web viewer does not do yet -- the bridge says so).

const INV = {
  folders: new Map(),   // id -> { id, name, type, parentId, loaded, loading, open, folders: [], items: [] }
  items: new Map(),     // id -> item from the bridge
  rootId: null,
  selected: null,
  filter: '',
  bgQueue: [],
  bgActive: 0,
};

// Inventory types (llinventorytype.h) -> icon and label.
const INV_TYPES = {
  0: ['🖼', 'Texture'], 1: ['🔊', 'Sound'], 2: ['👤', 'Calling card'], 3: ['📍', 'Landmark'],
  6: ['📦', 'Object'], 7: ['📝', 'Notecard'], 10: ['📜', 'Script'], 15: ['📷', 'Snapshot'],
  17: ['📦', 'Attachment'], 18: ['👕', 'Clothing / body part'], 19: ['🏃', 'Animation'],
  20: ['👋', 'Gesture'], 22: ['🧊', 'Mesh'], 24: ['⚙', 'Settings'], 25: ['🎨', 'Material'],
};
const LINK_TYPES = new Set([24, 25]);   // asset types: link, folder link

// Documents are notecard-typed items whose name ends in the file's extension (the grid adds it). Text
// files are real notecards and keep the notecard icon and viewer.
const DOCUMENT_KINDS = {
  pdf: ['📕', 'PDF'], docx: ['📘', 'Word document'], odt: ['📘', 'OpenDocument text'],
  xlsx: ['📗', 'Excel workbook'], ods: ['📗', 'OpenDocument spreadsheet'],
  pptx: ['📙', 'PowerPoint presentation'], odp: ['📙', 'OpenDocument presentation'],
};
function documentKind(it) {
  if (!it || it.invType !== 7) return null;
  const m = /\.([A-Za-z0-9]{3,4})$/.exec(it.name || '');
  return m ? (DOCUMENT_KINDS[m[1].toLowerCase()] || null) : null;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

let root, tree, filterBox, status, btnRez, btnWear, btnView, fileInput;

// Documents the grid stores as inventory items and scripts read with osOcr(name, ...). The sim checks
// the content, so the extension list only narrows the file picker.
const DOCUMENT_ACCEPT = '.pdf,.docx,.xlsx,.pptx,.odt,.ods,.odp,.txt,.md,.csv,.log,text/plain';
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
let pendingUpload = null;

function beginUpload(file) {
  if (!window.craftSend) { setStatus('Not connected'); return; }
  if (!file.size || file.size > MAX_DOCUMENT_BYTES) { setStatus('Pick a file between 1 byte and 10 MB'); return; }
  pendingUpload = file;
  setStatus(`Uploading ${file.name}…`);
  // The bridge answers with a one-time token; the file itself goes over plain HTTP (see bridge.py).
  window.craftSend({ type: 'upload_document_begin', name: file.name, size: file.size, folderId: null });
}

async function onUploadReady(msg) {
  const file = pendingUpload;
  pendingUpload = null;
  if (!msg.ok || !file) { setStatus(msg.message || 'Upload did not start'); return; }
  try {
    const url = `/upload_document?token=${encodeURIComponent(msg.token)}&agent_id=${encodeURIComponent(msg.agentId || '')}`;
    const resp = await fetch(url, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
    const out = await resp.json().catch(() => ({}));
    if (resp.ok && out.ok) { setStatus(`Uploaded ${file.name}`); reset(true); }
    else setStatus(`Not uploaded: ${out.message || 'HTTP ' + resp.status}`);
  } catch (e) {
    setStatus(`Not uploaded: ${e.message}`);
  }
}

// Open or download a document kept in inventory. The bridge fetches it and answers with a link; a tab
// is opened first, inside the click, so the browser does not take it for a pop-up.
const pendingDocuments = new Map();   // itemId -> { mode, win, statusLine }

function requestDocument(it, mode, statusLine) {
  if (!window.craftSend) { statusLine.textContent = 'Not connected'; return; }
  const win = mode === 'open' ? window.open('', '_blank') : null;
  pendingDocuments.set(it.id, { mode, win, statusLine });
  statusLine.textContent = 'Fetching…';
  statusLine.classList.remove('bad');
  window.craftSend({ type: 'inv_document', itemId: it.id });
}

// The viewer inside the item window: a PDF in the browser's own viewer, Word / Excel / PowerPoint /
// OpenDocument read and drawn by ui/doc_preview.js. Open (PDF only) and Download stay available.
function viewDocument(it, label, card) {
  const actions = el('div', 'inv-doc-actions');
  const statusLine = el('div', 'inv-doc-status');
  const content = el('div', 'dp-content');
  if (label === 'PDF') {
    const open = el('button', 'tbtn', 'Open in a tab');
    open.addEventListener('click', () => requestDocument(it, 'open', statusLine));
    actions.append(open);
  }
  const dl = el('button', 'tbtn', 'Download');
  dl.addEventListener('click', () => requestDocument(it, 'download', statusLine));
  actions.append(dl);
  card.append(actions, statusLine, content);
  if (!window.craftSend) { statusLine.textContent = 'Not connected'; return; }
  pendingDocuments.set(it.id, { mode: 'view', statusLine, content });
  statusLine.textContent = 'Loading…';
  window.craftSend({ type: 'inv_document', itemId: it.id });
}

async function showDocument(base, msg, statusLine, content) {
  if (msg.mime === 'application/pdf') {
    statusLine.textContent = '';
    const frame = el('iframe', 'dp-frame');
    frame.title = msg.name || 'PDF';
    frame.src = base;
    content.append(frame);
    return;
  }
  statusLine.textContent = `Reading ${msg.name}…`;
  try {
    const resp = await fetch(base);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const preview = await import('./doc_preview.js');
    const parsed = await preview.parseOffice(await resp.arrayBuffer());
    preview.renderModel(parsed.model, content);
    statusLine.textContent = `${parsed.label} — text, tables, sheets and slides; pictures and page layout are not shown.`;
  } catch (e) {
    statusLine.textContent = `Cannot show this file here (${e.message}). Use Download.`;
    statusLine.classList.add('bad');
  }
}

function onDocumentReady(msg) {
  const pending = pendingDocuments.get(msg.itemId);
  pendingDocuments.delete(msg.itemId);
  if (!pending) return;
  const { mode, win, statusLine, content } = pending;
  if (!msg.ok) {
    if (win) win.close();
    statusLine.textContent = `Cannot open: ${msg.message}`;
    statusLine.classList.add('bad');
    return;
  }
  const base = `/inv_document?token=${encodeURIComponent(msg.token)}&agent_id=${encodeURIComponent(msg.agentId || '')}`;
  if (mode === 'view') { showDocument(base, msg, statusLine, content); return; }
  if (mode === 'open') {
    if (win) { win.location.href = base; statusLine.textContent = ''; return; }
    statusLine.textContent = '';
    const a = el('a', null, 'Click to open the file');
    a.href = base; a.target = '_blank'; a.rel = 'noopener';
    statusLine.append(a);
    return;
  }
  const a = document.createElement('a');
  a.href = `${base}&download=1`;
  a.download = msg.name || 'document';
  document.body.append(a);
  a.click();
  a.remove();
  statusLine.textContent = `Downloading ${msg.name} (${(msg.size / 1024).toFixed(0)} KB)`;
}

function build() {
  root = document.getElementById('inventory');
  if (!root) return false;
  root.innerHTML = '';
  const bar = el('div', 'inv-toolbar');
  filterBox = el('input', 'inv-filter');
  filterBox.type = 'search';
  filterBox.placeholder = 'Filter by name…';
  filterBox.addEventListener('input', () => { INV.filter = filterBox.value.trim().toLowerCase(); if (INV.filter) loadEverything(); render(); });
  btnRez = el('button', 'tbtn', 'Rez');
  btnRez.title = 'Rez the selected object two metres in front of you';
  btnWear = el('button', 'tbtn', 'Wear');
  btnWear.title = 'Attach the selected object to your avatar (added to what you already wear)';
  btnView = el('button', 'tbtn', 'View');
  btnView.title = 'Open the selected item: textures and snapshots in a viewer, anything else as properties (double-click does the same)';
  const btnReload = el('button', 'tbtn', '⟳');
  btnReload.title = 'Reload the inventory from the grid';
  const btnUpload = el('button', 'tbtn', '📎');
  btnUpload.title = 'Upload a document (PDF, Word, Excel, PowerPoint, OpenDocument or a text file, up to 10 MB). It is kept in your Notecards folder as a notecard-type item; a script reads its text with osOcr.';
  fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = DOCUMENT_ACCEPT;
  fileInput.hidden = true;
  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (file) beginUpload(file);
  });
  btnUpload.addEventListener('click', () => fileInput.click());
  btnRez.addEventListener('click', () => act('rez'));
  btnWear.addEventListener('click', () => act('wear'));
  btnView.addEventListener('click', () => act('view'));
  btnReload.addEventListener('click', () => reset(true));
  bar.append(filterBox, btnRez, btnWear, btnView, btnUpload, btnReload, fileInput);
  tree = el('div', 'inv-tree');
  tree.setAttribute('role', 'tree');
  status = el('div', 'inv-status', 'Not loaded yet');
  root.append(bar, tree, status);
  // Keep keystrokes in the window from walking the avatar.
  root.addEventListener('keydown', (e) => e.stopPropagation());
  return true;
}

function setStatus(text) { if (status) status.textContent = text; }

function request(folderId) {
  const f = folderId ? INV.folders.get(folderId) : null;
  if (f) { if (f.loading || f.loaded) return; f.loading = true; }
  if (!window.craftSend) { setStatus('Not connected'); return; }
  window.craftSend({ type: 'inv_fetch', folderId: folderId || null });
}

function reset(reload) {
  INV.folders.clear(); INV.items.clear(); INV.rootId = null; INV.selected = null; INV.bgQueue = [];
  render();
  if (reload) { setStatus('Loading…'); request(null); }
}

function onFolder(msg) {
  let f = INV.folders.get(msg.folderId);
  if (!f) {
    f = { id: msg.folderId, name: 'My Inventory', type: 8, parentId: null, folders: [], items: [] };
    INV.folders.set(f.id, f);
  }
  if (msg.isRoot || !INV.rootId && !f.parentId) { INV.rootId = f.id; f.open = true; f.name = 'My Inventory'; }
  f.loaded = true; f.loading = false;
  f.folders = [];
  for (const c of msg.folders) {
    const existing = INV.folders.get(c.id);
    const child = existing || { id: c.id, folders: [], items: [] };
    Object.assign(child, { name: c.name, type: c.type, parentId: f.id });
    INV.folders.set(c.id, child);
    f.folders.push(c.id);
  }
  f.folders.sort((a, b) => INV.folders.get(a).name.localeCompare(INV.folders.get(b).name));
  f.items = [];
  for (const it of msg.items) { it.folderId = f.id; INV.items.set(it.id, it); f.items.push(it.id); }
  f.items.sort((a, b) => INV.items.get(a).name.localeCompare(INV.items.get(b).name));
  setStatus(`${INV.items.size} items in ${[...INV.folders.values()].filter(x => x.loaded).length} loaded folders`);
  if (INV.filter) loadEverything();
  render();
}

// Background load of unvisited folders, two at a time, so filtering covers
// the whole inventory without blocking anything.
function loadEverything() {
  for (const f of INV.folders.values()) if (!f.loaded && !f.loading && !INV.bgQueue.includes(f.id)) INV.bgQueue.push(f.id);
  pumpBackground();
}
function pumpBackground() {
  while (INV.bgActive < 2 && INV.bgQueue.length) {
    const id = INV.bgQueue.shift();
    const f = INV.folders.get(id);
    if (!f || f.loaded || f.loading) continue;
    INV.bgActive++;
    request(id);
  }
}

function itemIcon(it) {
  if (LINK_TYPES.has(it.type)) return '🔗';
  const doc = documentKind(it);
  if (doc) return doc[0];
  return (INV_TYPES[it.invType] || ['•'])[0];
}

function rowFor(it, depth, path) {
  const row = el('div', 'inv-row inv-item' + (INV.selected === it.id ? ' sel' : ''));
  row.style.paddingLeft = `${8 + depth * 14}px`;
  row.setAttribute('role', 'treeitem');
  row.append(el('span', 'inv-ico', itemIcon(it)), el('span', 'inv-name', it.name));
  if (path) row.append(el('span', 'inv-path', path));
  const docKind = documentKind(it);
  row.title = `${docKind ? docKind[1] : (INV_TYPES[it.invType] || ['', 'Item'])[1]}${it.desc ? ' — ' + it.desc : ''}`;
  row.addEventListener('click', () => { INV.selected = it.id; render(); });
  row.addEventListener('dblclick', () => { INV.selected = it.id; render(); act('view'); });
  return row;
}

function folderRows(f, depth, out) {
  const row = el('div', 'inv-row inv-folder');
  row.style.paddingLeft = `${8 + depth * 14}px`;
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-expanded', f.open ? 'true' : 'false');
  row.append(el('span', 'inv-caret', f.open ? '▾' : '▸'), el('span', 'inv-ico', '📁'),
             el('span', 'inv-name', f.name + (f.loading ? '  …' : '')));
  row.addEventListener('click', () => {
    f.open = !f.open;
    if (f.open && !f.loaded) request(f.id);
    render();
  });
  out.push(row);
  if (!f.open) return;
  for (const cid of f.folders) folderRows(INV.folders.get(cid), depth + 1, out);
  for (const iid of f.items) out.push(rowFor(INV.items.get(iid), depth + 1));
}

function folderPath(folderId) {
  const names = [];
  let f = INV.folders.get(folderId);
  while (f && f.id !== INV.rootId) { names.unshift(f.name); f = INV.folders.get(f.parentId); }
  return names.join(' / ');
}

function render() {
  if (!tree) return;
  const out = [];
  if (INV.filter) {
    const hits = [...INV.items.values()].filter(it => it.name.toLowerCase().includes(INV.filter))
      .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 500);
    for (const it of hits) out.push(rowFor(it, 0, folderPath(it.folderId)));
    const pending = INV.bgQueue.length + INV.bgActive;
    if (!hits.length) out.push(el('div', 'inv-empty', pending ? 'Searching…' : 'No matching items'));
    else if (pending) out.push(el('div', 'inv-empty', `Still loading ${pending} folders…`));
  } else if (INV.rootId) {
    folderRows(INV.folders.get(INV.rootId), 0, out);
  } else {
    out.push(el('div', 'inv-empty', 'Loading…'));
  }
  tree.replaceChildren(...out);
  const it = INV.selected && INV.items.get(INV.selected);
  const target = it && resolveLink(it);
  btnRez.disabled = !(target && target.invType === 6);
  btnWear.disabled = !(target && (target.invType === 6 || target.invType === 18));
  btnView.disabled = !it;
}

// A link points at the original item through its asset id.
function resolveLink(it) {
  if (!LINK_TYPES.has(it.type)) return it;
  return INV.items.get(it.assetId) || null;
}

function act(kind) {
  const it = INV.selected && INV.items.get(INV.selected);
  if (!it) return;
  const target = resolveLink(it);
  if (kind === 'view') return view(it, target);
  if (!target) { setStatus('This is a link; open the folder of the original item first'); return; }
  if (kind === 'rez') window.craftSend?.({ type: 'inv_rez', itemId: target.id, pos: window.craftRezPoint?.() });
  if (kind === 'wear') window.craftSend?.({ type: 'inv_wear', itemId: target.id });
  setStatus(kind === 'rez' ? `Rezzing ${target.name}…` : `Wearing ${target.name}…`);
}

function permText(mask) {
  // PERM_TRANSFER 0x2000, PERM_MODIFY 0x4000, PERM_COPY 0x8000
  const p = [];
  if (mask & 0x4000) p.push('modify');
  if (mask & 0x8000) p.push('copy');
  if (mask & 0x2000) p.push('transfer');
  return p.length ? p.join(', ') : 'none';
}

function view(it, target, ctx = {}) {
  const t = target || it;
  const overlay = el('div', 'inv-overlay');
  const card = el('div', 'inv-card');
  const close = el('button', 'tbtn inv-close', '✕');
  close.title = 'Close (Esc)';
  const done = () => overlay.remove();
  close.addEventListener('click', done);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) done(); });
  overlay.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') done(); });
  overlay.tabIndex = -1;
  card.append(close, el('h3', 'inv-title', t.name));
  const docKind = ctx.localId == null ? documentKind(t) : null;
  if (docKind) {
    // The grid keeps the file as is inside a notecard-typed item; a notecard viewer would show noise.
    // The bridge fetches it; a PDF goes to the browser's own viewer, the other formats are read here.
    card.classList.add('inv-card-wide');
    viewDocument(t, docKind[1], card);
  } else if (t.invType === 7 || t.invType === 10) {
    // Notecard / script text, fetched through the bridge. Script code needs
    // modify permission, as in the viewer; the grid applies its own rules too.
    const pre = el('pre', 'inv-text', 'Loading…');
    pre.dataset.itemId = t.id;
    card.append(pre);
    if (t.invType === 10 && !(t.ownerMask & 0x4000)) {
      pre.textContent = "You need modify permission to see this script's code.";
      pre.classList.add('inv-text-note');
    } else {
      // An item inside an object is read through its object (task inventory).
      window.craftSend?.(ctx.localId != null ? { type: 'obj_item_text', localId: ctx.localId, itemId: t.id }
                                             : { type: 'inv_asset', itemId: t.id });
      // Notecards you can modify become editable once their text arrives.
      if (t.invType === 7 && (t.ownerMask & 0x4000)) { pre.dataset.editable = '1'; if (ctx.localId != null) pre.dataset.localId = ctx.localId; }
    }
  }
  if ((t.invType === 0 || t.invType === 15) && t.assetId) {
    const img = el('img', 'inv-image');
    img.alt = t.name;
    img.src = `/texture/${t.assetId}`;
    card.append(img);
  }
  const dl = el('dl', 'inv-props');
  const add = (k, v) => { dl.append(el('dt', null, k), el('dd', null, v)); };
  add('Type', (INV_TYPES[t.invType] || ['', String(t.invType)])[1]);
  if (t.desc) add('Description', t.desc);
  add('Location', ctx.localId != null ? `Inside object ${ctx.objectName || ctx.localId}` : (folderPath(t.folderId) || 'My Inventory'));
  add('Your permissions', permText(t.ownerMask));
  if (t.assetId) add('Asset id', t.assetId);
  add('Item id', t.id);
  card.append(dl);
  overlay.append(card);
  document.body.append(overlay);
  overlay.focus();
}

// A notecard you may modify: swap the read-only text for an editor with Save.
function makeNotecardEditor(pre, text) {
  const area = el('textarea', 'inv-text inv-edit');
  area.value = text;
  area.spellcheck = false;
  const bar = el('div', 'inv-save-bar');
  const saveStatus = el('span', 'inv-save-status', '');
  saveStatus.dataset.itemId = pre.dataset.itemId;
  const save = el('button', 'tbtn ed-primary', 'Save');
  save.title = 'Save the notecard to the grid (Ctrl+S)';
  const doSave = () => {
    saveStatus.textContent = 'Saving…'; saveStatus.classList.remove('bad');
    const msg = { type: 'save_notecard', itemId: pre.dataset.itemId, text: area.value };
    if (pre.dataset.localId) msg.localId = Number(pre.dataset.localId);
    window.craftSend?.(msg);
  };
  save.addEventListener('click', doSave);
  area.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); doSave(); }
  });
  bar.append(saveStatus, save);
  pre.replaceWith(area);
  area.after(bar);
}

// Lets the object editor open items from an object's contents in this viewer.
window.craftOpenItem = (item, ctx) => view(item, item, ctx);

window.addEventListener('craft-inv', (e) => {
  const msg = e.detail;
  if (msg.type === 'inv_folder') {
    if (INV.bgActive && msg.folderId !== INV.rootId) INV.bgActive = Math.max(0, INV.bgActive - 1);
    onFolder(msg);
    pumpBackground();
  } else if (msg.type === 'inv_error') {
    const f = msg.folderId && INV.folders.get(msg.folderId);
    if (f) f.loading = false;
    if (INV.bgActive) INV.bgActive = Math.max(0, INV.bgActive - 1);
    setStatus(`Could not load: ${msg.message}`);
    render();
    pumpBackground();
  } else if (msg.type === 'notecard_saved') {
    for (const st of document.querySelectorAll('.inv-save-status')) {
      if (st.dataset.itemId !== msg.itemId) continue;
      st.textContent = msg.ok ? 'Saved' : `Not saved: ${msg.message}`;
      st.classList.toggle('bad', !msg.ok);
    }
  } else if (msg.type === 'upload_document_ready') {
    onUploadReady(msg);
  } else if (msg.type === 'inv_document_ready') {
    onDocumentReady(msg);
  } else if (msg.type === 'inv_result') {
    setStatus(msg.message);
  } else if (msg.type === 'inv_asset') {
    for (const pre of document.querySelectorAll('.inv-text')) {
      if (pre.dataset.itemId !== msg.itemId) continue;
      pre.textContent = msg.ok ? (msg.text || '(empty)') : `Cannot show this ${msg.kind || 'item'}: ${msg.message}`;
      pre.classList.toggle('inv-text-note', !msg.ok);
      if (msg.ok && pre.dataset.editable) makeNotecardEditor(pre, msg.text || '');
    }
  }
});

function init() {
  if (!build()) return;
  // First show loads the root; later shows keep what is loaded.
  root.addEventListener('win-open', () => { if (!INV.rootId) { setStatus('Loading…'); request(null); } });
  render();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
