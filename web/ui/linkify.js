// Turn URLs in chat / IM text into links. Web links open in a new tab;
// SLURLs (secondlife://Region/x/y/z, hop://grid/Region/x/y/z) fire a
// "craft-slurl" event that app.js turns into a teleport. Everything stays
// plain selectable text, so lines can be copied with the mouse + Ctrl+C.
const URL_RE = /\b((?:https?:\/\/|secondlife:\/\/|hop:\/\/)[^\s<>"']+)/gi;

export function parseSlurl(url) {
  const m = /^(secondlife|hop):\/\/(.*)$/i.exec(url);
  if (!m) return null;
  let parts = m[2].split('/');
  if (m[1].toLowerCase() === 'hop') parts = parts.slice(1);   // drop grid host:port
  const region = decodeURIComponent((parts[0] || '').replace(/\+/g, ' ')).trim();
  if (!region || region.startsWith('/') || parts[0] === '') return null;   // secondlife:///app/...
  const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  return { region, x: num(parts[1]), y: num(parts[2]), z: num(parts[3]) };
}

export function linkify(text, doc = document) {
  const frag = doc.createDocumentFragment();
  const s = String(text ?? '');
  let last = 0;
  URL_RE.lastIndex = 0;
  let m;
  while ((m = URL_RE.exec(s))) {
    let url = m[1];
    // Trailing punctuation belongs to the sentence, not the link.
    const trail = /[.,;:!?)\]}]+$/.exec(url);
    if (trail) url = url.slice(0, -trail[0].length);
    if (!url) continue;
    if (m.index > last) frag.append(s.slice(last, m.index));
    const a = doc.createElement('a');
    a.className = 'chat-link';
    a.textContent = url;
    const slurl = parseSlurl(url);
    if (slurl) {
      a.href = '#';
      a.title = `Teleport to ${slurl.region}`;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        doc.defaultView?.dispatchEvent(new CustomEvent('craft-slurl', { detail: slurl }));
      });
    } else if (/^https?:/i.test(url)) {
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.title = url;
    }
    frag.append(a);
    last = m.index + url.length;
    URL_RE.lastIndex = last;
  }
  if (last < s.length) frag.append(s.slice(last));
  return frag;
}
