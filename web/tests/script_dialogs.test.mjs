import assert from 'node:assert/strict';
import test from 'node:test';
import { createScriptDialogs, describePermissions } from '../ui/script_dialogs.js';

function fakeDoc() {
  const mk = () => { const el = { style: {}, children: [], listeners: {}, isConnected: true,
    appendChild(c) { el.children.push(c); c.parent = el; return c; },
    addEventListener(t, f) { el.listeners[t] = f; },
    remove() { el.removed = true; if (el.parent) el.parent.children = el.parent.children.filter((x) => x !== el); },
    get lastChild() { return el.children[el.children.length - 1]; }, focus() {} }; return el; };
  const body = mk();
  return { createElement: () => mk(), body };
}
const buttons = (el) => el.children.filter((c) => c.textContent && c.listeners && c.listeners.click);

test('permission bits are described', () => {
  assert.deepEqual(describePermissions(0x10 | 0x4), ['Act on your control inputs', 'Animate your avatar']);
  assert.deepEqual(describePermissions(0), []);
});

test('llDialog: pressing a button replies with its index and label, then closes', () => {
  const sent = []; const doc = fakeDoc();
  const d = createScriptDialogs({ send: (m) => sent.push(m), doc });
  const el = d.scriptDialog({ objectId: 'o1', name: 'Vendor', owner: 'Ann', message: 'Pick', channel: -77, buttons: ['Yes', 'No'], textbox: false });
  const [yes, no] = buttons(el);
  no.listeners.click();
  assert.deepEqual(sent, [{ type: 'script_dialog_reply', objectId: 'o1', channel: -77, index: 1, label: 'No' }]);
  assert.equal(el.removed, true);
  void yes;
});

test('llTextBox: submit sends the typed text as button 0', () => {
  const sent = []; const doc = fakeDoc();
  const d = createScriptDialogs({ send: (m) => sent.push(m), doc });
  const el = d.scriptDialog({ objectId: 'o2', name: 'Box', owner: '', message: 'Name?', channel: 5, buttons: ['!!llTextBox!!'], textbox: true });
  const input = el.children.find((c) => c.type === 'text');
  input.value = 'hello';
  buttons(el).find((b) => b.textContent === 'Submit').listeners.click();
  assert.deepEqual(sent, [{ type: 'script_dialog_reply', objectId: 'o2', channel: 5, index: 0, label: 'hello' }]);
});

test('permission request: Allow grants the mask, Deny grants none', () => {
  const sent = []; const doc = fakeDoc();
  const d = createScriptDialogs({ send: (m) => sent.push(m), doc });
  const q = { taskId: 't', itemId: 'i', name: 'Dancer', owner: 'Bo', questions: 0x10 };
  buttons(d.scriptQuestion(q)).find((b) => b.textContent === 'Allow').listeners.click();
  buttons(d.scriptQuestion(q)).find((b) => b.textContent === 'Deny').listeners.click();
  assert.deepEqual(sent.map((m) => m.questions), [0x10, 0]);
  assert.ok(sent.every((m) => m.type === 'script_answer' && m.taskId === 't' && m.itemId === 'i'));
});

test('llLoadURL only offers http(s) pages and opens nothing until asked', () => {
  const opened = []; const doc = fakeDoc();
  const d = createScriptDialogs({ send() {}, doc, open: (u) => opened.push(u) });
  assert.equal(d.loadUrl({ name: 'x', message: 'm', url: 'javascript:alert(1)' }), null);
  const el = d.loadUrl({ name: 'Panel', message: 'Open?', url: 'https://example.org/p' });
  assert.deepEqual(opened, []);
  buttons(el).find((b) => b.textContent === 'Open page').listeners.click();
  assert.deepEqual(opened, ['https://example.org/p']);
});

test('a repeated offer of the same page replaces the card instead of stacking', () => {
  const doc = fakeDoc();
  const d = createScriptDialogs({ send() {}, doc });
  const first = d.loadUrl({ name: 'Panel', message: 'Open?', url: 'https://example.org/p' });
  const second = d.loadUrl({ name: 'Panel', message: 'Open?', url: 'https://example.org/p' });
  assert.equal(first.removed, true);
  assert.notEqual(second.removed, true);
  const other = d.loadUrl({ name: 'Panel', message: 'Open?', url: 'https://example.org/q' });
  assert.notEqual(second.removed, true, 'a different page keeps its own card');
  assert.notEqual(other.removed, true);
});
