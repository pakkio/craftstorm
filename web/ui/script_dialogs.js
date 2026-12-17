// Script-driven prompts the sim sends the viewer: llDialog / llTextBox (button
// pop-ups, answered on a chat channel), llRequestPermissions (grant or deny),
// llLoadURL (offer a page), and plain alerts. Nothing here acts on its own: a
// page is only opened, a permission only granted, and a reply only sent when
// the user presses the matching button.

// llRequestPermissions bits (indra/llcommon/llscriptconstants / lscript_constants).
export const PERMISSION_NAMES = [
  [0x2, 'Take Linden dollars from you'],
  [0x4, 'Act on your control inputs'],
  [0x8, 'Remap your control inputs'],
  [0x10, 'Animate your avatar'],
  [0x20, 'Attach to your avatar'],
  [0x40, 'Release ownership and become public'],
  [0x80, 'Link and delink from other objects'],
  [0x100, 'Add and remove joints with other objects'],
  [0x200, 'Change its permissions'],
  [0x400, 'Track your camera'],
  [0x800, 'Control your camera'],
  [0x1000, 'Teleport you'],
  [0x4000, 'Manage estate access'],
  [0x8000, 'Override your animations'],
  [0x10000, 'Return objects on your land'],
];

export function describePermissions(mask) {
  return PERMISSION_NAMES.filter(([bit]) => (mask & bit) !== 0).map(([, label]) => label);
}

export function createScriptDialogs({ send, notify = () => {}, doc = document, open = (u) => window.open(u, '_blank', 'noopener') }) {
  let host = null;
  const openUrlCards = new Map();   // url -> card: a repeated offer of the same page replaces the old card
  function container() {
    if (host && host.isConnected) return host;
    host = doc.createElement('div');
    host.id = 'script-dialogs';
    Object.assign(host.style, { position: 'fixed', top: '70px', right: '16px', zIndex: '100001', display: 'flex',
      flexDirection: 'column', gap: '10px', maxWidth: 'min(92vw, 380px)', pointerEvents: 'none' });
    doc.body.appendChild(host);
    return host;
  }

  function card(title, lines, timeoutMs) {
    const el = doc.createElement('div');
    Object.assign(el.style, { pointerEvents: 'auto', padding: '12px 14px', borderRadius: '10px', background: 'rgba(18,24,36,0.97)',
      border: '1px solid rgba(74,168,255,0.55)', color: '#e8eef8', font: '14px system-ui, sans-serif', boxShadow: '0 8px 28px rgba(0,0,0,0.65)' });
    const h = doc.createElement('div');
    h.textContent = title;
    Object.assign(h.style, { fontWeight: '600', marginBottom: '6px', wordBreak: 'break-word' });
    el.appendChild(h);
    for (const line of lines) {
      const p = doc.createElement('div');
      p.textContent = line;
      Object.assign(p.style, { margin: '3px 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word', opacity: '0.95' });
      el.appendChild(p);
    }
    const close = () => { el.remove(); };
    if (timeoutMs) setTimeout(close, timeoutMs);
    container().appendChild(el);
    return { el, close };
  }

  function button(label, onClick, primary = false) {
    const b = doc.createElement('button');
    b.textContent = label;
    Object.assign(b.style, { margin: '8px 8px 0 0', padding: '6px 12px', borderRadius: '6px', border: '0', cursor: 'pointer',
      background: primary ? '#2f6fed' : '#3a4150', color: '#fff', font: '13px system-ui, sans-serif' });
    b.addEventListener('click', onClick);
    return b;
  }

  // An exhibit sheet (/mostra/<name>.html on this viewer's own host) opens at once as a
  // side panel with its own vertical scroll. The frame loads the same-origin path with
  // scripts disabled; any other address still gets the "Open page" card below.
  let sheet = null;
  function sheetPath(url) {
    try {
      const u = new URL(url);
      if (u.hostname !== doc.location?.hostname) return null;
      return /^\/mostra\/[\w-]+\.html$/.test(u.pathname) ? u.pathname : null;
    } catch { return null; }
  }
  function showSheet(title, path) {
    sheet?.remove();
    const el = doc.createElement('div');
    sheet = el;
    Object.assign(el.style, { position: 'fixed', top: '70px', right: '16px', bottom: '70px', width: 'min(92vw, 420px)',
      zIndex: '100002', display: 'flex', flexDirection: 'column', borderRadius: '10px', overflow: 'hidden',
      background: '#141820', color: '#e8eef8', font: '14px system-ui, sans-serif', boxShadow: '0 6px 24px rgba(0,0,0,0.5)' });
    const bar = doc.createElement('div');
    Object.assign(bar.style, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 12px', background: '#232a38' });
    const h = doc.createElement('div');
    h.textContent = title;
    h.style.fontWeight = '600';
    const x = doc.createElement('button');
    x.textContent = 'Close';
    Object.assign(x.style, { padding: '4px 10px', borderRadius: '6px', border: '0', cursor: 'pointer', background: '#3a4150', color: '#fff' });
    x.addEventListener('click', () => el.remove());
    bar.appendChild(h);
    bar.appendChild(x);
    const frame = doc.createElement('iframe');
    frame.setAttribute('sandbox', '');
    frame.src = path;
    Object.assign(frame.style, { flex: '1', width: '100%', border: '0' });
    el.appendChild(bar);
    el.appendChild(frame);
    doc.body.appendChild(el);
  }

  return {
    // llDialog / llTextBox
    scriptDialog(msg) {
      const who = msg.owner ? `${msg.name} (owned by ${msg.owner})` : msg.name;
      const { el, close } = card(who || 'Object', [msg.message || ''], 0);
      const reply = (index, label) => {
        send({ type: 'script_dialog_reply', objectId: msg.objectId, channel: msg.channel, index, label });
        close();
      };
      if (msg.textbox) {
        const input = doc.createElement('input');
        input.type = 'text';
        Object.assign(input.style, { width: '100%', boxSizing: 'border-box', marginTop: '8px', padding: '6px', borderRadius: '6px', border: '1px solid #556' });
        el.appendChild(input);
        const submit = () => reply(0, input.value);
        input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') submit(); });
        el.appendChild(button('Submit', submit, true));
        el.appendChild(button('Ignore', close));
        setTimeout(() => input.focus(), 0);
      } else {
        // The sim lists buttons in rows of three, first to last; the index is the position in that list.
        (msg.buttons || []).forEach((label, i) => el.appendChild(button(label, () => reply(i, label), i === 0)));
        el.appendChild(button('Ignore', close));
      }
      return el;
    },

    // llRequestPermissions
    scriptQuestion(msg) {
      const wants = describePermissions(msg.questions);
      const who = msg.owner ? `${msg.name} (owned by ${msg.owner})` : msg.name;
      const { el, close } = card(`${who || 'An object'} would like to:`, wants.length ? wants.map((w) => '• ' + w) : ['(no specific permission)'], 0);
      el.appendChild(button('Allow', () => { send({ type: 'script_answer', taskId: msg.taskId, itemId: msg.itemId, questions: msg.questions }); close(); }, true));
      el.appendChild(button('Deny', () => { send({ type: 'script_answer', taskId: msg.taskId, itemId: msg.itemId, questions: 0 }); close(); }));
      return el;
    },

    // llLoadURL
    loadUrl(msg) {
      if (!msg.url || !/^https?:\/\//i.test(msg.url)) return null;
      const path = sheetPath(msg.url);
      if (path) { showSheet(msg.message || msg.name || 'Scheda', path); return null; }
      openUrlCards.get(msg.url)?.remove();
      const { el, close } = card(msg.name || 'Object', [msg.message || 'Open this page?', msg.url], 60000);
      openUrlCards.set(msg.url, el);
      el.lastChild.style.color = '#9fd0ff';
      el.lastChild.style.fontSize = '12px';
      el.appendChild(button('Open page', () => { open(msg.url); close(); }, true));
      el.appendChild(button('Not now', close));
      return el;
    },

    // Region / sim alerts
    alert(msg) {
      notify(msg.message);
      return card('Notice', [msg.message || ''], 15000).el;
    },
  };
}
