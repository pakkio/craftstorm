// Minimal generic XML tree parser -- just enough to read the two flavors of
// XML this bridge receives from the grid: XML-RPC login responses and
// LLSD+XML CAPS negotiation replies. Not a general/conformant XML parser
// (no DTD, namespaces, CDATA, comments); both response shapes are simple,
// machine-generated, and well-formed in practice.
'use strict';

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseXmlDocument(text) {
  let pos = 0;
  text = text.replace(/^﻿/, '');
  const prologMatch = /^\s*<\?xml[^>]*\?>/.exec(text);
  if (prologMatch) pos = prologMatch[0].length;

  function parseElement() {
    const ltIdx = text.indexOf('<', pos);
    if (ltIdx < 0) return null;
    const gtIdx = text.indexOf('>', ltIdx);
    if (gtIdx < 0) return null;
    const raw = text.slice(ltIdx + 1, gtIdx);
    pos = gtIdx + 1;
    const selfClosing = raw.endsWith('/');
    const head = raw.replace(/\/$/, '').trim();
    const spaceIdx = head.search(/\s/);
    const tag = spaceIdx >= 0 ? head.slice(0, spaceIdx) : head;
    const attrStr = spaceIdx >= 0 ? head.slice(spaceIdx + 1) : '';
    const attrs = {};
    const attrRe = /([\w:-]+)\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = attrRe.exec(attrStr))) attrs[m[1]] = decodeXmlEntities(m[2]);

    const el = { tag, attrs, children: [], text: '' };
    if (selfClosing) return el;

    for (;;) {
      const nextLt = text.indexOf('<', pos);
      if (nextLt < 0) throw new Error(`xml: unterminated element <${tag}>`);
      if (nextLt > pos) el.text += decodeXmlEntities(text.slice(pos, nextLt));
      if (text[nextLt + 1] === '/') {
        const closeGt = text.indexOf('>', nextLt);
        pos = closeGt + 1;
        break;
      }
      pos = nextLt;
      const child = parseElement();
      if (child) el.children.push(child);
    }
    return el;
  }

  return parseElement();
}

function findFirst(el, tag) {
  if (!el) return null;
  if (el.tag === tag) return el;
  for (const c of el.children) {
    const found = findFirst(c, tag);
    if (found) return found;
  }
  return null;
}

module.exports = { parseXmlDocument, findFirst, decodeXmlEntities, escapeXml };
