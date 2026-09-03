// Minimal LLSD parser (binary + XML), Node port of the subset of the
// Python `llsd` package that bridge.py relies on: llsd.parse() (format
// auto-detect) and llsd.parse_binary_nohdr() (binary, no "<? LLSD/Binary ?>"
// header line -- used for LOD slices that are handed to us as a standalone
// zlib-decompressed buffer with no header).
//
// Wire format reference: indra/llcommon/llsdserialize.cpp (LLSDBinaryParser /
// LLSDBinaryFormatter) and llsdserialize.h. Binary type markers:
//   !            undefined
//   1 / 0        boolean true / false (value is the marker itself)
//   i <4B BE>    integer (signed, network byte order)
//   r <8B BE>    real (double, network byte order)
//   u <16B>      uuid (raw bytes)
//   s <4B BE len><bytes>   string (UTF-8)
//   l <4B BE len><bytes>   uri (UTF-8)
//   d <8B BE>    date (seconds since epoch, stored as a double)
//   b <4B BE len><bytes>   binary blob
//   { <4B BE count> ('k'<string>value)* }   map
//   [ <4B BE count> value* ]                 array
'use strict';

const BINARY_HEADER = '<? LLSD/Binary ?>\n';

class BinaryReader {
  constructor(buf, offset) {
    this.buf = buf;
    this.pos = offset || 0;
  }

  u8() {
    const v = this.buf[this.pos];
    if (v === undefined) throw new Error('LLSD binary: unexpected end of data');
    this.pos += 1;
    return v;
  }

  bytes(n) {
    if (this.pos + n > this.buf.length) throw new Error('LLSD binary: unexpected end of data');
    const b = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }

  i32() {
    const v = this.buf.readInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  f64() {
    const v = this.buf.readDoubleBE(this.pos);
    this.pos += 8;
    return v;
  }

  sizedString() {
    const n = this.i32();
    return this.bytes(n).toString('utf8');
  }

  sizedBinary() {
    const n = this.i32();
    return Buffer.from(this.bytes(n));
  }
}

function parseBinaryValue(r) {
  const tag = String.fromCharCode(r.u8());
  switch (tag) {
    case '!':
      return undefined;
    case '1':
      return true;
    case '0':
      return false;
    case 'i':
      return r.i32();
    case 'r':
      return r.f64();
    case 'u':
      return Buffer.from(r.bytes(16)).toString('hex');
    case 's':
      return r.sizedString();
    case 'l':
      return r.sizedString();
    case 'd':
      return r.f64();
    case 'b':
      return r.sizedBinary();
    case '{': {
      const count = r.i32();
      const out = {};
      for (let i = 0; i < count; i++) {
        const keyTag = String.fromCharCode(r.u8());
        if (keyTag !== 'k') throw new Error(`LLSD binary: expected map key marker, got '${keyTag}'`);
        const key = r.sizedString();
        out[key] = parseBinaryValue(r);
      }
      const close = String.fromCharCode(r.u8());
      if (close !== '}') throw new Error(`LLSD binary: expected map terminator, got '${close}'`);
      return out;
    }
    case '[': {
      const count = r.i32();
      const out = [];
      for (let i = 0; i < count; i++) out.push(parseBinaryValue(r));
      const close = String.fromCharCode(r.u8());
      if (close !== ']') throw new Error(`LLSD binary: expected array terminator, got '${close}'`);
      return out;
    }
    default:
      throw new Error(`LLSD binary: unknown type marker '${tag}' (0x${tag.charCodeAt(0).toString(16)})`);
  }
}

// Parses headerless binary LLSD starting at `offset`. Returns {value, pos}
// so callers that need to know how many bytes were consumed (bridge.py's
// `bio.tell()` after `llsd.parse()`) can do so.
function parseBinaryNohdr(buf, offset) {
  const r = new BinaryReader(buf, offset || 0);
  const value = parseBinaryValue(r);
  return { value, pos: r.pos };
}

// ---------------------------------------------------------------------
// Minimal LLSD+XML parser -- only used as a fallback if a grid ever hands
// back a mesh asset in XML form instead of binary (SL/OpenSim always use
// binary for mesh assets in practice, but bridge.py's Python `llsd.parse`
// tries XML first, so this mirrors that fallback chain).
// ---------------------------------------------------------------------
function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

class XmlTokenizer {
  constructor(text) {
    this.text = text;
    this.pos = 0;
  }

  skipProlog() {
    this.text = this.text.replace(/^﻿/, '');
    const m = /^\s*<\?xml[^>]*\?>/.exec(this.text.slice(this.pos));
    if (m) this.pos += m[0].length;
  }

  // Returns {name, selfClosing, closing} for the next tag, and advances
  // past it. Text content between tags is skipped by callers via nextText().
  nextTag() {
    const lt = this.text.indexOf('<', this.pos);
    if (lt < 0) return null;
    const gt = this.text.indexOf('>', lt);
    if (gt < 0) return null;
    const raw = this.text.slice(lt + 1, gt);
    this.pos = gt + 1;
    const closing = raw.startsWith('/');
    const selfClosing = raw.endsWith('/');
    let name = raw.replace(/^\//, '').replace(/\/$/, '').trim();
    const spaceIdx = name.search(/\s/);
    let attrs = '';
    if (spaceIdx >= 0) {
      attrs = name.slice(spaceIdx + 1);
      name = name.slice(0, spaceIdx);
    }
    return { name, closing, selfClosing, attrs, raw };
  }

  textUntilNextTag() {
    const lt = this.text.indexOf('<', this.pos);
    const end = lt < 0 ? this.text.length : lt;
    const t = this.text.slice(this.pos, end);
    return t;
  }
}

function parseXmlValue(tk) {
  const tag = tk.nextTag();
  if (!tag) throw new Error('LLSD xml: unexpected end of document');
  if (tag.closing) throw new Error(`LLSD xml: unexpected closing tag </${tag.name}>`);
  const text = tag.selfClosing ? '' : decodeXmlEntities(tk.textUntilNextTag());

  switch (tag.name) {
    case 'undef':
      if (!tag.selfClosing) tk.nextTag();
      return undefined;
    case 'boolean': {
      if (!tag.selfClosing) tk.nextTag();
      const t = text.trim();
      return t === '1' || t.toLowerCase() === 'true';
    }
    case 'integer': {
      if (!tag.selfClosing) tk.nextTag();
      return text.trim() ? parseInt(text.trim(), 10) : 0;
    }
    case 'real': {
      if (!tag.selfClosing) tk.nextTag();
      return text.trim() ? parseFloat(text.trim()) : 0.0;
    }
    case 'uuid': {
      if (!tag.selfClosing) tk.nextTag();
      return text.trim();
    }
    case 'string': {
      if (!tag.selfClosing) tk.nextTag();
      return text;
    }
    case 'uri': {
      if (!tag.selfClosing) tk.nextTag();
      return text;
    }
    case 'date': {
      if (!tag.selfClosing) tk.nextTag();
      return text.trim();
    }
    case 'binary': {
      if (!tag.selfClosing) tk.nextTag();
      const enc = /encoding="([^"]*)"/.exec(tag.attrs);
      const encoding = enc ? enc[1] : 'base64';
      const clean = text.replace(/\s+/g, '');
      if (encoding === 'base64') return Buffer.from(clean, 'base64');
      if (encoding === 'base16' || encoding === 'hex') return Buffer.from(clean, 'hex');
      return Buffer.from(clean, 'base64');
    }
    case 'map': {
      const out = {};
      if (tag.selfClosing) return out;
      for (;;) {
        const keyTag = tk.nextTag();
        if (!keyTag) throw new Error('LLSD xml: truncated map');
        if (keyTag.closing && keyTag.name === 'map') break;
        if (keyTag.name !== 'key') throw new Error(`LLSD xml: expected <key>, got <${keyTag.name}>`);
        const keyText = decodeXmlEntities(tk.textUntilNextTag());
        if (!keyTag.selfClosing) tk.nextTag(); // consume </key>
        out[keyText] = parseXmlValue(tk);
      }
      return out;
    }
    case 'array': {
      const out = [];
      if (tag.selfClosing) return out;
      for (;;) {
        const save = tk.pos;
        const peek = tk.nextTag();
        if (!peek) throw new Error('LLSD xml: truncated array');
        if (peek.closing && peek.name === 'array') break;
        tk.pos = save;
        out.push(parseXmlValue(tk));
      }
      return out;
    }
    default:
      throw new Error(`LLSD xml: unknown element <${tag.name}>`);
  }
}

function parseXml(text) {
  const tk = new XmlTokenizer(text);
  tk.skipProlog();
  const root = tk.nextTag();
  if (!root || root.name !== 'llsd') throw new Error('LLSD xml: missing <llsd> root');
  const value = parseXmlValue(tk);
  const close = tk.nextTag();
  if (!close || !close.closing || close.name !== 'llsd') throw new Error('LLSD xml: missing </llsd>');
  return value;
}

// Format-detecting parse, mirroring Python llsd.parse(): sniffs the header
// and returns just the decoded value (bridge.py separately re-derives the
// consumed-byte count from `bio.tell()`, which we expose via parseWithLen).
function parseWithLen(buf, offset) {
  const start = offset || 0;
  const head = buf.subarray(start, start + 32).toString('latin1');
  if (head.startsWith(BINARY_HEADER)) {
    return parseBinaryNohdr(buf, start + BINARY_HEADER.length);
  }
  const trimmedHead = head.replace(/^\s+/, '');
  if (trimmedHead.startsWith('<?xml') || trimmedHead.startsWith('<llsd')) {
    const text = buf.subarray(start).toString('utf8');
    const value = parseXml(text);
    // Byte length after an XML document isn't meaningful for our callers
    // (mesh headers are always binary in practice); report full length.
    return { value, pos: buf.length };
  }
  // No recognized header -- try headerless binary, matching Python's
  // parse_binary_nohdr() fallback path.
  return parseBinaryNohdr(buf, start);
}

function parse(buf, offset) {
  return parseWithLen(buf, offset).value;
}

module.exports = { parse, parseWithLen, parseBinaryNohdr };
