// Object editor (Ctrl+E on the hovered object, or "Edit" in the dock).
//
// Selects the object on the sim the way the viewer's edit tool does; the sim
// answers with ObjectProperties, which carries the owner and permissions, so
// the window can say up front whether the object may be changed. Fields apply
// on Enter or when leaving the field (or with Apply): position and rotation of
// a root prim move the whole linkset, size only resizes that one prim.
// Coordinates are sim metres; rotation is shown as degrees about X, Y, Z
// like the viewer's build floater.

const ED = { lid: null, fullId: null, info: null, canModify: null };
let root, title, kindLine, permLine, status, fields = {};

const DEG = 180 / Math.PI;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function quatToEulerDeg(q) {
  // Sim-frame quaternion -> rotations about X, then Y, then Z (applied in that
  // order), the convention LLQuaternion::getEulerAngles uses.
  const [x, y, z, w] = q;
  const sinr = 2 * (w * x + y * z), cosr = 1 - 2 * (x * x + y * y);
  const sinp = Math.max(-1, Math.min(1, 2 * (w * y - z * x)));
  const siny = 2 * (w * z + x * y), cosy = 1 - 2 * (y * y + z * z);
  return [Math.atan2(sinr, cosr) * DEG, Math.asin(sinp) * DEG, Math.atan2(siny, cosy) * DEG];
}
function eulerDegToQuat(e) {
  const [r, p, yw] = e.map(v => (v / DEG) / 2);
  const cr = Math.cos(r), sr = Math.sin(r), cp = Math.cos(p), sp = Math.sin(p), cy = Math.cos(yw), sy = Math.sin(yw);
  return [sr * cp * cy - cr * sp * sy, cr * sp * cy + sr * cp * sy, cr * cp * sy - sr * sp * cy, cr * cp * cy + sr * sp * sy];
}

function vecRow(label, key, step, hint) {
  const row = el('div', 'ed-row');
  row.append(el('label', 'ed-label', label));
  const inputs = ['X', 'Y', 'Z'].map((axis) => {
    const inp = el('input', 'ed-num');
    inp.type = 'number'; inp.step = step; inp.title = `${label} ${axis}${hint ? ' — ' + hint : ''}`;
    inp.setAttribute('aria-label', `${label} ${axis}`);
    inp.addEventListener('change', () => apply(key));
    row.append(inp);
    return inp;
  });
  fields[key] = inputs;
  return row;
}

function textRow(label, key, max) {
  const row = el('div', 'ed-row');
  row.append(el('label', 'ed-label', label));
  const inp = el('input', 'ed-text');
  inp.type = 'text'; inp.maxLength = max;
  inp.setAttribute('aria-label', label);
  inp.addEventListener('change', () => apply(key));
  row.append(inp);
  fields[key] = [inp];
  return row;
}

function checkRow(label, key, hint, onChange) {
  const row = el('label', 'ed-check');
  const box = el('input');
  box.type = 'checkbox';
  box.addEventListener('change', onChange);
  row.title = hint;
  row.append(box, el('span', null, label));
  fields[key] = [box];
  return row;
}
function numField(label, key, min, max, step, onChange) {
  const wrap = el('label', 'ed-mini');
  wrap.append(el('span', null, label));
  const inp = el('input', 'ed-num');
  inp.type = 'number'; inp.min = min; inp.max = max; inp.step = step;
  inp.addEventListener('change', onChange);
  wrap.append(inp);
  fields[key] = [inp];
  return wrap;
}
const hex = (rgb) => '#' + rgb.map(v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
const unhex = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);

function buildFeatures() {
  const box = el('div', 'ed-features');
  box.append(el('div', 'ed-section', 'Features'));
  const flags = el('div', 'ed-flags');
  const sendFlags = () => applyFlags();
  flags.append(
    checkRow('Physical', 'physical', 'Falls and collides under the physics engine', sendFlags),
    checkRow('Temporary', 'temporary', 'Deleted automatically about a minute after rezzing', sendFlags),
    checkRow('Phantom', 'phantom', 'Avatars and objects pass through it', sendFlags),
  );
  box.append(flags);

  const sendFlex = () => applyFlex();
  const flex = el('div', 'ed-group');
  flex.append(checkRow('Flexible', 'flexOn', 'Sways like cloth or grass (prims only, not physical)', sendFlex));
  const flexGrid = el('div', 'ed-grid');
  flexGrid.append(numField('Softness', 'flexSoft', 0, 3, 1, sendFlex), numField('Gravity', 'flexGrav', -10, 10, 0.1, sendFlex),
                  numField('Drag', 'flexDrag', 0, 10, 0.1, sendFlex), numField('Wind', 'flexWind', 0, 10, 0.1, sendFlex),
                  numField('Tension', 'flexTens', 0, 10, 0.1, sendFlex));
  flex.append(flexGrid);

  const sendLight = () => applyLight();
  const light = el('div', 'ed-group');
  light.append(checkRow('Light', 'lightOn', 'Lights up its surroundings', sendLight));
  const lightGrid = el('div', 'ed-grid');
  const colWrap = el('label', 'ed-mini');
  colWrap.append(el('span', null, 'Colour'));
  const col = el('input', 'ed-color');
  col.type = 'color';
  col.addEventListener('change', sendLight);
  colWrap.append(col);
  fields.lightColor = [col];
  lightGrid.append(colWrap, numField('Intensity', 'lightInt', 0, 1, 0.05, sendLight),
                   numField('Radius m', 'lightRad', 0, 20, 0.5, sendLight), numField('Falloff', 'lightFall', 0, 2, 0.05, sendLight));
  light.append(lightGrid);
  box.append(flex, light);
  return box;
}

function applyFlags() {
  if (!ED.info || ED.canModify === false) return;
  window.craftSend?.({ type: 'obj_flags', localId: ED.lid, physical: fields.physical[0].checked,
                       temporary: fields.temporary[0].checked, phantom: fields.phantom[0].checked });
  setStatus('Sent flags');
  refreshSoon();
}
function num(key, dflt) { const v = parseFloat(fields[key][0].value); return Number.isFinite(v) ? v : dflt; }
function applyFlex() {
  if (!ED.info || ED.canModify === false) return;
  const on = fields.flexOn[0].checked;
  window.craftSend?.({ type: 'obj_extra', localId: ED.lid, flexible: on ? {
    softness: num('flexSoft', 2), tension: num('flexTens', 1), drag: num('flexDrag', 2),
    gravity: num('flexGrav', 0.3), wind: num('flexWind', 0) } : false });
  setStatus(on ? 'Sent flexible settings' : 'Turned flexible off');
  refreshSoon();
}
function applyLight() {
  if (!ED.info || ED.canModify === false) return;
  const on = fields.lightOn[0].checked;
  window.craftSend?.({ type: 'obj_extra', localId: ED.lid, light: on ? {
    color: unhex(fields.lightColor[0].value), intensity: num('lightInt', 1),
    radius: num('lightRad', 10), falloff: num('lightFall', 0.75), cutoff: 0 } : false });
  setStatus(on ? 'Sent light settings' : 'Turned light off');
  refreshSoon();
}
function refreshSoon() {
  clearTimeout(refreshSoon._t);
  refreshSoon._t = setTimeout(() => { if (document.activeElement?.closest?.('#editor')) return; fill(); }, 1500);
}

// Task-inventory types come as names; the shared viewer uses inventory numbers.
const TASK_INV_TYPES = { texture: 0, sound: 1, callcard: 2, landmark: 3, object: 6, notecard: 7, script: 10,
  snapshot: 15, attach: 17, wearable: 18, animation: 19, gesture: 20, mesh: 22, settings: 24, material: 25 };
const TASK_ICONS = { 0: '🖼', 1: '🔊', 3: '📍', 6: '📦', 7: '📝', 10: '📜', 15: '📷', 18: '👕', 19: '🏃', 20: '👋' };
let contentsList, contentsNote;

function buildContents() {
  const box = el('div', 'ed-features');
  const head = el('div', 'ed-section ed-section-row');
  head.append(el('span', null, 'Contents'));
  const reload = el('button', 'tbtn ed-tiny', '⟳');
  reload.title = 'Reload the contents of this object';
  reload.addEventListener('click', () => requestContents());
  head.append(reload);
  contentsNote = el('div', 'ed-sub', '');
  contentsList = el('div', 'ed-contents');
  box.append(head, contentsNote, contentsList);
  return box;
}

function requestContents() {
  if (ED.lid == null || !ED.info) return;
  contentsList.replaceChildren();
  contentsNote.textContent = 'Loading contents…';
  window.craftSend?.({ type: 'obj_contents', localId: ED.lid });
}

function showContents(items) {
  contentsNote.textContent = items.length ? `${items.length} item${items.length === 1 ? '' : 's'} — double-click to open` : 'Empty (or you may not see inside it)';
  contentsList.replaceChildren(...items.map((raw) => {
    const invType = TASK_INV_TYPES[raw.invType] ?? -1;
    const item = { ...raw, invType, folderId: null };
    const row = el('div', 'inv-row');
    row.append(el('span', 'inv-ico', TASK_ICONS[invType] || '•'), el('span', 'inv-name', raw.name));
    row.title = `${raw.invType}${raw.desc && raw.desc !== '(No Description)' ? ' — ' + raw.desc : ''}`;
    row.addEventListener('dblclick', () => window.craftOpenItem?.(item, { localId: ED.lid, objectName: ED.info?.name }));
    return row;
  }));
}

window.addEventListener('craft-inv', (e) => {
  const m = e.detail;
  if (m.type === 'obj_contents' && m.localId === ED.lid) showContents(m.items || []);
});

function build() {
  root = document.getElementById('editor');
  if (!root) return false;
  root.innerHTML = '';
  title = el('div', 'ed-title', 'Nothing selected');
  kindLine = el('div', 'ed-sub', 'Hover an object and press Ctrl+E');
  permLine = el('div', 'ed-perm', '');
  const form = el('div', 'ed-form');
  form.append(
    textRow('Name', 'name', 62),
    textRow('Description', 'desc', 126),
    vecRow('Position', 'pos', '0.1', 'metres in the region (a linked part: relative to its root)'),
    vecRow('Rotation', 'rot', '5', 'degrees'),
    vecRow('Size', 'scale', '0.05', 'metres, this prim only'),
  );
  const features = buildFeatures();
  const bar = el('div', 'ed-actions');
  const btnPick = el('button', 'tbtn', 'Edit hovered');
  btnPick.title = 'Switch to the object under the mouse (same as Ctrl+E)';
  btnPick.addEventListener('click', () => window.craftEditor.open(window.craftHoveredId?.()));
  const btnRevert = el('button', 'tbtn', 'Revert');
  btnRevert.title = 'Discard what you typed and show the object as it is now';
  btnRevert.addEventListener('click', () => fill());
  const btnApply = el('button', 'tbtn ed-primary', 'Apply all');
  btnApply.title = 'Send every field to the grid';
  btnApply.addEventListener('click', () => apply('all'));
  bar.append(btnPick, btnRevert, btnApply);
  status = el('div', 'ed-status', '');
  const contents = buildContents();
  root.append(title, kindLine, permLine, form, features, contents, bar, status);
  root.addEventListener('keydown', (e) => {
    e.stopPropagation();   // typing numbers must not walk the avatar
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.target.blur();
  });
  return true;
}

function setStatus(t) { if (status) status.textContent = t; }

function fill() {
  const info = ED.lid != null ? window.craftObjectInfo?.(ED.lid) : null;
  ED.info = info;
  const has = !!info;
  for (const inputs of Object.values(fields)) for (const i of inputs) i.disabled = !has || ED.canModify === false || info?.attached;
  if (!has) { title.textContent = 'Nothing selected'; kindLine.textContent = 'Hover an object and press Ctrl+E'; permLine.textContent = ''; return; }
  title.textContent = info.name || `Object ${info.localId}`;
  kindLine.textContent = info.attached ? 'Worn attachment — edit it from your avatar in the desktop viewer for now'
    : info.isChild ? 'Linked part: position and rotation are relative to its root' : 'Root prim: moving it moves the whole object';
  fields.name[0].value = info.name; fields.desc[0].value = info.desc;
  info.pos.forEach((v, i) => { fields.pos[i].value = v.toFixed(3); });
  quatToEulerDeg(info.rot).forEach((v, i) => { fields.rot[i].value = v.toFixed(1); });
  info.scale.forEach((v, i) => { fields.scale[i].value = v.toFixed(3); });
  fields.physical[0].checked = info.physical;
  fields.temporary[0].checked = info.temporary;
  fields.phantom[0].checked = info.phantom;
  const f = info.flexible;
  fields.flexOn[0].checked = !!f;
  fields.flexSoft[0].value = 2; fields.flexTens[0].value = f ? f.tension : 1; fields.flexDrag[0].value = f ? f.drag : 2;
  fields.flexGrav[0].value = f ? (+f.gravity).toFixed(1) : 0.3; fields.flexWind[0].value = f ? f.wind : 0;
  const L = info.light;
  fields.lightOn[0].checked = !!L;
  fields.lightColor[0].value = hex(L ? L.color : [1, 1, 1]);
  fields.lightInt[0].value = L && L.intensity != null ? (+L.intensity).toFixed(2) : 1;
  fields.lightRad[0].value = L ? (+L.radius).toFixed(1) : 10;
  fields.lightFall[0].value = L ? (+L.falloff).toFixed(2) : 0.75;
}

function readVec(key) {
  const v = fields[key].map(i => parseFloat(i.value));
  return v.every(Number.isFinite) ? v : null;
}

function apply(key) {
  if (!ED.info || ED.canModify === false) return;
  const msg = { type: 'obj_edit', localId: ED.lid, linked: !ED.info.isChild };
  const want = (k) => key === 'all' || key === k;
  if (want('pos')) { const v = readVec('pos'); if (v) msg.pos = v; }
  if (want('rot')) { const v = readVec('rot'); if (v) msg.rot = eulerDegToQuat(v); }
  if (want('scale')) { const v = readVec('scale'); if (v) msg.scale = v.map(x => Math.max(0.01, Math.min(256, x))); }
  if (want('name')) msg.name = fields.name[0].value;
  if (want('desc')) msg.desc = fields.desc[0].value;
  window.craftSend?.(msg);
  setStatus('Sent — the object updates when the grid accepts the change');
  // The sim echoes accepted changes as normal object updates; refresh the
  // fields from what the scene then shows.
  refreshSoon();
}

window.addEventListener('craft-objprops', (e) => {
  const m = e.detail;
  if (!ED.fullId || m.fullId !== ED.fullId || m.canModify === undefined) return;
  ED.canModify = m.canModify;
  permLine.textContent = m.canModify ? 'You can modify this object' : 'You cannot modify this object (not yours, or no modify permission)';
  permLine.className = 'ed-perm ' + (m.canModify ? 'ok' : 'no');
  fill();
});

window.craftEditor = {
  open(lid) {
    if (lid == null) { setStatus('Hover an object first, then press Ctrl+E'); if (!window.craftWindows?.isOpen('editor')) window.craftWindows?.toggle('editor'); return; }
    if (ED.lid != null && ED.lid !== lid) window.craftSend?.({ type: 'obj_deselect', localId: ED.lid });
    ED.lid = lid; ED.canModify = null;
    const info = window.craftObjectInfo?.(lid);
    ED.fullId = info?.fullId || null;
    permLine.textContent = 'Checking permissions…'; permLine.className = 'ed-perm';
    setStatus('');
    fill();
    if (info) window.craftSend?.({ type: 'obj_select', localId: lid });
    requestContents();
    if (!window.craftWindows?.isOpen('editor')) window.craftWindows?.toggle('editor');
  },
};

function init() {
  if (!build()) return;
  fill();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
