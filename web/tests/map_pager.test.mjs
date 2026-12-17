import assert from 'node:assert/strict';
import test from 'node:test';

function setupFakeDom(loginUri = 'http://mygrid.example:9000/') {
  const winListeners = {};
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      value: '',
      title: '',
      placeholder: '',
      disabled: false,
      scrollTop: 0,
      style: {},
      children: [],
      listeners: {},
      attributes: {},
      setAttribute(k, v) { el.attributes[k] = v; },
      appendChild(c) { el.children.push(c); c.parent = el; return c; },
      append(...cs) { for (const c of cs) el.appendChild(c); },
      addEventListener(t, f) { (el.listeners[t] ||= []).push(f); },
      remove() { if (el.parent) el.parent.children = el.parent.children.filter((x) => x !== el); },
      focus() { doc.activeElement = el; },
      blur() { if (doc.activeElement === el) doc.activeElement = null; },
      select() {},
      get innerHTML() { return ''; },
      set innerHTML(v) { if (v === '') el.children = []; },
    };
    return el;
  };
  const body = makeEl('body');
  const loginInput = makeEl('input');
  loginInput.id = 'login-uri';
  loginInput.value = loginUri;
  const doc = {
    readyState: 'complete',
    activeElement: null,
    body,
    createElement: makeEl,
    getElementById(id) {
      if (id === 'login-uri') return loginInput;
      return null;
    },
  };
  const sent = [];
  const win = {
    addEventListener(t, f) { (winListeners[t] ||= []).push(f); },
    dispatch(t, detail) { for (const f of winListeners[t] || []) f({ detail }); },
    craftSend(msg) { sent.push(msg); },
  };
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  return { doc, win, sent, body };
}

test('map defaults to current grid and paginates regions 10 per page with Prev/Next', async () => {
  const { win, sent, body } = setupFakeDom('http://craft.edu3d.it:9203/');
  await import('../ui/map.js');

  assert.ok(win.craftMap, 'craftMap API registered');
  const root = body.children.find((c) => c.id === 'worldmap');
  assert.ok(root, 'worldmap element created');

  // Open map -> defaults to current grid and triggers browse
  win.craftMap.open();
  assert.equal(root.style.display, 'flex');
  assert.deepEqual(sent, [{ type: 'map_browse' }]);

  const inputs = root.children.filter((c) => c.tagName === 'INPUT');
  const [gridBox, findBox] = inputs;
  assert.equal(gridBox.value, 'craft.edu3d.it:9203');

  const regions = Array.from({ length: 23 }, (_, i) => ({
    name: `Sim ${String(i + 1).padStart(2, '0')}`,
    x: 1000 + i,
    y: 1000,
    agents: i % 3,
  }));
  win.dispatch('craft-mapbrowse', regions);

  const list = root.children[root.children.length - 1];
  const pager = root.children[root.children.length - 2];
  const [prevBtn, pageInfo, nextBtn] = pager.children;

  // Page 1: 10 sims
  assert.equal(pager.style.display, 'flex');
  assert.equal(list.children.length, 10);
  assert.equal(prevBtn.disabled, true);
  assert.equal(nextBtn.disabled, false);
  assert.equal(pageInfo.textContent, 'Page 1 / 3 (1–10 of 23)');
  assert.ok(list.children[0].children[1].textContent.startsWith('Sim 01'));
  assert.ok(list.children[9].children[1].textContent.startsWith('Sim 10'));

  // Next -> Page 2: 10 sims
  nextBtn.listeners.click[0]();
  assert.equal(list.children.length, 10);
  assert.equal(prevBtn.disabled, false);
  assert.equal(nextBtn.disabled, false);
  assert.equal(pageInfo.textContent, 'Page 2 / 3 (11–20 of 23)');
  assert.ok(list.children[0].children[1].textContent.startsWith('Sim 11'));

  // Next -> Page 3: remaining 3 sims
  nextBtn.listeners.click[0]();
  assert.equal(list.children.length, 3);
  assert.equal(prevBtn.disabled, false);
  assert.equal(nextBtn.disabled, true);
  assert.equal(pageInfo.textContent, 'Page 3 / 3 (21–23 of 23)');
  assert.ok(list.children[2].children[1].textContent.startsWith('Sim 23'));

  // Prev -> back to Page 2
  prevBtn.listeners.click[0]();
  assert.equal(list.children.length, 10);
  assert.equal(pageInfo.textContent, 'Page 2 / 3 (11–20 of 23)');

  // Ctrl+M inside findBox closes the map
  let prevented = false;
  findBox.listeners.keydown[0]({
    ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
    code: 'KeyM', key: 'm',
    stopPropagation() {},
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.equal(root.style.display, 'none');
});
