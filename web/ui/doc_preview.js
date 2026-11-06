// Document preview for the inventory window: Word, Excel, PowerPoint and OpenDocument files, read in the
// browser. (A PDF is shown by the browser's own viewer, not here.)
//
// The file is untrusted. It is only unzipped and its XML parts tokenised: nothing is executed, no DTD or
// entity beyond the five predefined ones and numeric references is expanded, and everything drawn goes in
// through textContent, never innerHTML. Sizes are bounded (parts, archive, rows, columns, slides).
//
//   const { kind, label, model } = await parseOffice(arrayBuffer);   // no DOM needed (tested in node)
//   renderModel(model, container);                                    // draws it
//
// The pictures, charts, styles and page layout are not reproduced: this is a reader, like the text osOcr
// returns to a script, laid out as headings, paragraphs, tables, sheets and slides.

export class DocumentError extends Error {}

const MAX_ENTRIES = 20000;
const MAX_PART_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_ROWS = 5000;
const MAX_COLS = 200;
const MAX_BLOCKS = 20000;
const MAX_SLIDES = 500;
const MAX_REPEAT = 50;

export const KIND_LABELS = {
  docx: 'Word document', xlsx: 'Excel workbook', pptx: 'PowerPoint presentation',
  odt: 'OpenDocument text', ods: 'OpenDocument spreadsheet', odp: 'OpenDocument presentation',
};

// ------------------------------------------------------------------ zip

const u16 = (d, o) => d[o] | (d[o + 1] << 8);
const u32 = (d, o) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;

export function readZipDirectory(bytes) {
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (u32(bytes, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new DocumentError('this is not a zip archive');
  const count = u16(bytes, eocd + 10);
  let off = u32(bytes, eocd + 16);
  if (count === 0xFFFF || off === 0xFFFFFFFF) throw new DocumentError('zip64 archives are not supported');
  if (count > MAX_ENTRIES) throw new DocumentError('the archive has too many parts');

  const entries = new Map();
  const names = new TextDecoder('utf-8');
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (off + 46 > bytes.length || u32(bytes, off) !== 0x02014b50) throw new DocumentError('the zip directory is damaged');
    const flags = u16(bytes, off + 8), method = u16(bytes, off + 10);
    const csize = u32(bytes, off + 20), usize = u32(bytes, off + 24);
    const nameLen = u16(bytes, off + 28), extraLen = u16(bytes, off + 30), commentLen = u16(bytes, off + 32);
    const local = u32(bytes, off + 42);
    if (off + 46 + nameLen > bytes.length) throw new DocumentError('the zip directory is damaged');
    const name = names.decode(bytes.subarray(off + 46, off + 46 + nameLen));
    total += usize;
    if (usize > MAX_PART_BYTES || total > MAX_TOTAL_BYTES) throw new DocumentError('the archive is too large once unpacked');
    entries.set(name, { flags, method, csize, usize, local });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function inflateRaw(data, limit) {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > limit) { await reader.cancel(); throw new DocumentError('a part of the document is too large once unpacked'); }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

export async function readPart(bytes, entries, name) {
  const e = entries.get(name);
  if (!e) return null;
  if (e.flags & 1) throw new DocumentError('the document is encrypted');
  const o = e.local;
  if (o + 30 > bytes.length || u32(bytes, o) !== 0x04034b50) throw new DocumentError('the zip directory is damaged');
  const start = o + 30 + u16(bytes, o + 26) + u16(bytes, o + 28);
  if (start + e.csize > bytes.length) throw new DocumentError('the archive is truncated');
  const raw = bytes.subarray(start, start + e.csize);
  if (e.method === 0) return raw;
  if (e.method === 8) return inflateRaw(raw, MAX_PART_BYTES);
  throw new DocumentError('unsupported compression method ' + e.method);
}

async function partText(bytes, entries, name) {
  const part = await readPart(bytes, entries, name);
  return part ? new TextDecoder('utf-8').decode(part) : null;
}

// ------------------------------------------------------------------ xml

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return ''; }
    }
    return ENTITIES[e] ?? '';
  });
}

const TOKEN = '<!--[\\s\\S]*?-->|<\\?[\\s\\S]*?\\?>|<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|<\\/\\s*([^\\s>]+)\\s*>|' +
  '<([^\\s\\/>!?][^\\s\\/>]*)((?:\\s+[^\\s=\\/>]+\\s*=\\s*(?:"[^"]*"|\'[^\']*\'))*)\\s*(\\/?)>|([^<]+)';
const ATTR = /([^\s=\/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const localName = (n) => { const i = n.indexOf(':'); return i < 0 ? n : n.slice(i + 1); };

// Events: { t: 1, n, a } start, { t: 2, n } end, { t: 3, v } text. An empty element gives a start and an end.
// Names have their prefix cut off and attributes are keyed by local name: part names are fixed, so the
// namespaces cannot be confused.
export function* xmlEvents(text) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text.slice(0, 8192))) throw new DocumentError('DTDs are not allowed');
  const re = new RegExp(TOKEN, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1] !== undefined) { yield { t: 3, v: m[1] }; continue; }
    if (m[2] !== undefined) { yield { t: 2, n: localName(m[2]) }; continue; }
    if (m[3] !== undefined) {
      const attrs = {};
      if (m[4]) {
        ATTR.lastIndex = 0;
        let a;
        while ((a = ATTR.exec(m[4])) !== null) attrs[localName(a[1])] = decodeEntities(a[2] ?? a[3] ?? '');
      }
      const n = localName(m[3]);
      yield { t: 1, n, a: attrs };
      if (m[5]) yield { t: 2, n };
      continue;
    }
    if (m[6] !== undefined) yield { t: 3, v: decodeEntities(m[6]) };
  }
}

// ------------------------------------------------------------------ Word and OpenDocument text

function headingLevel(style) {
  const h = /^heading\s*(\d)/i.exec(style || '');
  if (h) return Math.min(6, Math.max(1, +h[1]));
  return /^title$/i.test(style || '') ? 1 : 0;
}

function addBlock(blocks, block) {
  if (blocks.length >= MAX_BLOCKS) return;
  if (block.type === 'p' && !block.text.trim()) {
    const last = blocks[blocks.length - 1];
    if (!last || (last.type === 'p' && !last.text.trim())) return;   // one empty line at most
  }
  blocks.push(block);
}

function parseDocx(xml) {
  const blocks = [];
  let para = null, style = '', numbered = false, inText = false, tabs = 0;
  let tbl = 0, rows = null, row = null, cell = null;
  for (const ev of xmlEvents(xml)) {
    if (ev.t === 1) {
      switch (ev.n) {
        case 'p': para = ''; style = ''; numbered = false; break;
        case 'pStyle': style = ev.a.val || ''; break;
        case 'numPr': numbered = true; break;
        case 't': inText = true; break;
        case 'tabs': tabs++; break;
        case 'tab': if (!tabs && para !== null) para += '\t'; break;
        case 'br': case 'cr': if (para !== null) para += '\n'; break;
        case 'tbl': if (tbl++ === 0) rows = []; break;
        case 'tr': if (tbl === 1) row = []; break;
        case 'tc': if (tbl === 1) cell = []; break;
        default: break;
      }
    } else if (ev.t === 2) {
      switch (ev.n) {
        case 't': inText = false; break;
        case 'tabs': if (tabs > 0) tabs--; break;
        case 'p': {
          if (para === null) break;
          const text = para;
          para = null;
          if (tbl > 0) { if (cell) cell.push(text); }
          else addBlock(blocks, { type: 'p', text, level: headingLevel(style), list: numbered });
          break;
        }
        case 'tc': if (tbl === 1 && cell && row) { row.push(cell.join('\n').trim()); cell = null; } break;
        case 'tr': if (tbl === 1 && row && rows) { rows.push(row); row = null; } break;
        case 'tbl': if (tbl > 0 && --tbl === 0) { addBlock(blocks, { type: 'table', rows }); rows = null; } break;
        default: break;
      }
    } else if (inText && para !== null) {
      para += ev.v;
    }
  }
  return { type: 'text', blocks };
}

const ODF_SKIP = new Set(['tracked-changes', 'annotation', 'automatic-styles', 'font-face-decls', 'styles', 'master-styles', 'notes']);

// One walk over content.xml that fills whichever of text blocks, sheets or slides applies.
function parseOdf(xml, kind) {
  const blocks = [], sheets = [], slides = [];
  let skip = 0;
  let para = null, level = 0, listDepth = 0;
  let tbl = 0, rows = null, row = null, cell = null, cellRepeat = 1, rowRepeat = 1;
  let sheet = null, slide = null, frameClass = '', frameDepth = 0;

  const endParagraph = () => {
    if (para === null) return;
    const text = para;
    para = null;
    if (kind === 'odp') {
      if (!slide) return;
      if (frameClass === 'title' && !slide.title) slide.title = text.trim();
      else if (text.trim()) slide.paras.push(text);
    } else if (cell) {
      cell.push(text);
    } else if (kind === 'odt') {
      addBlock(blocks, { type: 'p', text, level, list: listDepth > 0 });
    }
  };

  for (const ev of xmlEvents(xml)) {
    if (skip > 0) {
      if (ev.t === 1) skip++;
      else if (ev.t === 2) skip--;
      continue;
    }
    if (ev.t === 1) {
      if (ODF_SKIP.has(ev.n)) { skip = 1; continue; }
      switch (ev.n) {
        case 'p': para = ''; level = 0; break;
        case 'h': para = ''; level = Math.min(6, Math.max(1, parseInt(ev.a['outline-level'] || '1', 10) || 1)); break;
        case 'list-item': listDepth++; break;
        case 'tab': if (para !== null) para += '\t'; break;
        case 'line-break': if (para !== null) para += '\n'; break;
        case 's': if (para !== null) para += ' '.repeat(Math.min(200, Math.max(1, parseInt(ev.a.c || '1', 10) || 1))); break;
        case 'table':
          if (tbl++ === 0) {
            rows = [];
            if (kind === 'ods') { sheet = { name: ev.a.name || 'Sheet', rows, truncated: false }; sheets.push(sheet); }
          }
          break;
        case 'table-row':
          if (tbl === 1) { row = []; rowRepeat = Math.min(MAX_REPEAT, Math.max(1, parseInt(ev.a['number-rows-repeated'] || '1', 10) || 1)); }
          break;
        case 'table-cell':
        case 'covered-table-cell':
          if (tbl === 1 && !cell) {
            cell = [];
            cellRepeat = Math.min(MAX_REPEAT, Math.max(1, parseInt(ev.a['number-columns-repeated'] || '1', 10) || 1));
          }
          break;
        case 'page': if (kind === 'odp' && slides.length < MAX_SLIDES) { slide = { title: '', paras: [] }; slide.name = ev.a.name || ''; slides.push(slide); } break;
        case 'frame': if (kind === 'odp') { frameClass = ev.a.class || ''; frameDepth++; } break;
        default: break;
      }
    } else if (ev.t === 2) {
      switch (ev.n) {
        case 'p': case 'h': endParagraph(); break;
        case 'list-item': if (listDepth > 0) listDepth--; break;
        case 'frame': if (kind === 'odp' && frameDepth > 0 && --frameDepth === 0) frameClass = ''; break;
        case 'table-cell':
        case 'covered-table-cell':
          if (tbl === 1 && cell) {
            const text = cell.join('\n').trim();
            for (let i = 0; i < cellRepeat && row.length < MAX_COLS; i++) row.push(text);
            cell = null;
          }
          break;
        case 'table-row':
          if (tbl === 1 && row) {
            while (row.length && row[row.length - 1] === '') row.pop();
            const target = kind === 'ods' ? sheet : null;
            for (let i = 0; i < rowRepeat; i++) {
              if (row.length === 0 && rowRepeat > 1) break;       // a run of empty rows is padding
              if (rows.length >= MAX_ROWS) { if (target) target.truncated = true; break; }
              rows.push(row.slice());
            }
            row = null;
          }
          break;
        case 'table':
          if (tbl > 0 && --tbl === 0) {
            if (kind === 'ods' && sheet) {
              while (sheet.rows.length && sheet.rows[sheet.rows.length - 1].length === 0) sheet.rows.pop();
            } else if (kind === 'odt') {
              addBlock(blocks, { type: 'table', rows });
            }
            rows = null;
            sheet = null;
          }
          break;
        default: break;
      }
    } else if (para !== null) {
      para += ev.v;
    }
  }
  if (kind === 'ods') return { type: 'sheets', sheets };
  if (kind === 'odp') return { type: 'slides', slides };
  return { type: 'text', blocks };
}

// ------------------------------------------------------------------ Excel

function columnIndex(ref) {
  let col = 0, i = 0;
  for (; i < ref.length; i++) {
    const c = ref.charCodeAt(i) & ~0x20;
    if (c < 65 || c > 90) break;
    col = col * 26 + (c - 64);
    if (col > MAX_COLS) return -1;
  }
  return i === 0 ? -1 : col - 1;
}

function parseSharedStrings(xml) {
  const list = [];
  let cur = null, inT = false, phonetic = 0;
  for (const ev of xmlEvents(xml)) {
    if (ev.t === 1) {
      if (ev.n === 'si') cur = '';
      else if (ev.n === 't') inT = true;
      else if (ev.n === 'rPh') phonetic++;
    } else if (ev.t === 2) {
      if (ev.n === 't') inT = false;
      else if (ev.n === 'rPh') { if (phonetic > 0) phonetic--; }
      else if (ev.n === 'si') { list.push(cur ?? ''); cur = null; }
    } else if (inT && cur !== null && phonetic === 0) {
      cur += ev.v;
    }
  }
  return list;
}

function parseSheet(xml, shared) {
  const rows = [];
  let truncated = false;
  let row = null, nextCol = 0, col = 0, type = null, v = '', inline = '', inV = false, inT = false, inCell = false;
  for (const ev of xmlEvents(xml)) {
    if (ev.t === 1) {
      switch (ev.n) {
        case 'row': row = []; nextCol = 0; break;
        case 'c':
          inCell = true;
          col = columnIndex(ev.a.r || '');
          if (col < 0) col = nextCol;
          nextCol = col + 1;
          type = ev.a.t || null; v = ''; inline = '';
          break;
        case 'v': inV = inCell; break;
        case 't': inT = inCell; break;
        default: break;
      }
    } else if (ev.t === 2) {
      switch (ev.n) {
        case 'v': inV = false; break;
        case 't': inT = false; break;
        case 'c': {
          if (inCell && row && col >= 0 && col < MAX_COLS) {
            let text;
            if (type === 's') text = shared[parseInt(v, 10)] ?? '';
            else if (type === 'inlineStr') text = inline;
            else if (type === 'b') text = v.trim() === '1' ? 'TRUE' : 'FALSE';
            else text = v.trim();
            if (text) { while (row.length <= col) row.push(''); row[col] = text; }
          }
          inCell = false;
          break;
        }
        case 'row':
          if (row) {
            while (row.length && row[row.length - 1] === '') row.pop();
            if (rows.length >= MAX_ROWS) truncated = true;
            else if (row.length || rows.length) rows.push(row);
          }
          row = null;
          break;
        default: break;
      }
    } else if (inV) {
      v += ev.v;
    } else if (inT) {
      inline += ev.v;
    }
  }
  while (rows.length && rows[rows.length - 1].length === 0) rows.pop();
  return { rows, truncated };
}

async function parseXlsx(bytes, entries) {
  const shared = parseSharedStrings((await partText(bytes, entries, 'xl/sharedStrings.xml')) || '');
  const workbook = await partText(bytes, entries, 'xl/workbook.xml');
  if (workbook === null) throw new DocumentError('xl/workbook.xml is missing');
  const sheetRefs = [];
  for (const ev of xmlEvents(workbook)) {
    if (ev.t === 1 && ev.n === 'sheet') sheetRefs.push({ name: ev.a.name || 'Sheet', id: ev.a.id });
  }
  const targets = new Map();
  const rels = await partText(bytes, entries, 'xl/_rels/workbook.xml.rels');
  if (rels) {
    for (const ev of xmlEvents(rels)) {
      if (ev.t === 1 && ev.n === 'Relationship' && ev.a.Id && ev.a.Target) {
        targets.set(ev.a.Id, ev.a.Target.startsWith('/') ? ev.a.Target.replace(/^\/+/, '') : 'xl/' + ev.a.Target);
      }
    }
  }
  const sheets = [];
  for (const ref of sheetRefs) {
    const path = targets.get(ref.id);
    const xml = path ? await partText(bytes, entries, path) : null;
    if (xml === null) continue;
    sheets.push({ name: ref.name, ...parseSheet(xml, shared) });
  }
  return { type: 'sheets', sheets };
}

// ------------------------------------------------------------------ PowerPoint

function parseSlide(xml) {
  const slide = { title: '', paras: [] };
  let shape = null, para = null, inText = false, row = null, cells = null, skipShape = false;
  for (const ev of xmlEvents(xml)) {
    if (ev.t === 1) {
      switch (ev.n) {
        case 'sp': shape = { title: false, paras: [] }; skipShape = false; break;
        case 'ph':
          if (shape) {
            if (ev.a.type === 'title' || ev.a.type === 'ctrTitle') shape.title = true;
            else if (['sldNum', 'ftr', 'dt', 'hdr'].includes(ev.a.type)) skipShape = true;
          }
          break;
        case 'p': para = ''; break;
        case 't': inText = true; break;
        case 'br': if (para !== null) para += '\n'; break;
        case 'tr': row = []; break;
        case 'tc': cells = []; break;
        default: break;
      }
    } else if (ev.t === 2) {
      switch (ev.n) {
        case 't': inText = false; break;
        case 'p': {
          if (para === null) break;
          const text = para;
          para = null;
          if (cells) cells.push(text);
          else if (shape) shape.paras.push(text);
          else if (text.trim()) slide.paras.push(text);
          break;
        }
        case 'tc': if (cells && row) { row.push(cells.join(' ').trim()); cells = null; } break;
        case 'tr': {
          if (row) {
            const line = row.join('\t');
            if (shape) shape.paras.push(line); else slide.paras.push(line);
          }
          row = null;
          break;
        }
        case 'sp': {
          if (shape && !skipShape) {
            const texts = shape.paras.filter((p) => p.trim());
            if (shape.title && !slide.title) slide.title = texts.join(' ');
            else slide.paras.push(...texts);
          }
          shape = null;
          break;
        }
        default: break;
      }
    } else if (inText && para !== null) {
      para += ev.v;
    }
  }
  return slide;
}

async function parsePptx(bytes, entries) {
  const found = [];
  for (const name of entries.keys()) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name);
    if (m) found.push({ n: +m[1], name });
  }
  if (!found.length) throw new DocumentError('the presentation has no slides');
  found.sort((a, b) => a.n - b.n);
  const slides = [];
  for (const f of found.slice(0, MAX_SLIDES)) {
    const xml = await partText(bytes, entries, f.name);
    if (xml !== null) { const s = parseSlide(xml); s.name = 'Slide ' + f.n; slides.push(s); }
  }
  return { type: 'slides', slides };
}

// ------------------------------------------------------------------ entry point

function detectKind(entries, mimetype) {
  if (entries.has('[Content_Types].xml')) {
    if (entries.has('word/document.xml')) return 'docx';
    if (entries.has('xl/workbook.xml')) return 'xlsx';
    if (entries.has('ppt/presentation.xml')) return 'pptx';
  }
  if (mimetype) {
    if (mimetype.startsWith('application/vnd.oasis.opendocument.text')) return 'odt';
    if (mimetype.startsWith('application/vnd.oasis.opendocument.spreadsheet')) return 'ods';
    if (mimetype.startsWith('application/vnd.oasis.opendocument.presentation')) return 'odp';
  }
  return null;
}

// Reads a docx, xlsx, pptx, odt, ods or odp file into a model:
//   { type: 'text',   blocks: [{ type: 'p', text, level, list } | { type: 'table', rows }] }
//   { type: 'sheets', sheets: [{ name, rows, truncated }] }
//   { type: 'slides', slides: [{ title, paras, name }] }
export async function parseOffice(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const entries = readZipDirectory(bytes);
  const mimetype = entries.has('mimetype') ? ((await partText(bytes, entries, 'mimetype')) || '').trim() : '';
  const kind = detectKind(entries, mimetype);
  if (!kind) throw new DocumentError('this is not a Word, Excel, PowerPoint or OpenDocument file');

  let model;
  if (kind === 'docx') {
    const xml = await partText(bytes, entries, 'word/document.xml');
    model = parseDocx(xml);
  } else if (kind === 'xlsx') {
    model = await parseXlsx(bytes, entries);
  } else if (kind === 'pptx') {
    model = await parsePptx(bytes, entries);
  } else {
    const xml = await partText(bytes, entries, 'content.xml');
    if (xml === null) throw new DocumentError('content.xml is missing');
    model = parseOdf(xml, kind);
  }
  return { kind, label: KIND_LABELS[kind], model };
}

// ------------------------------------------------------------------ drawing

function make(doc, tag, cls, text) {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function drawTable(doc, rows) {
  const table = make(doc, 'table', 'dp-table');
  const body = make(doc, 'tbody');
  const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
  for (const r of rows) {
    const tr = make(doc, 'tr');
    for (let i = 0; i < Math.max(width, 1); i++) tr.append(make(doc, 'td', null, r[i] ?? ''));
    body.append(tr);
  }
  table.append(body);
  return table;
}

function drawText(doc, container, model) {
  const page = make(doc, 'div', 'dp-page');
  for (const b of model.blocks) {
    if (b.type === 'table') { page.append(drawTable(doc, b.rows)); continue; }
    if (b.level > 0) { page.append(make(doc, 'h' + Math.min(6, b.level + 1), 'dp-h', b.text)); continue; }
    page.append(make(doc, 'p', b.list ? 'dp-p dp-li' : 'dp-p', b.list ? '• ' + b.text : b.text));
  }
  if (!model.blocks.length) page.append(make(doc, 'p', 'dp-p', '(no text)'));
  container.append(page);
}

function drawSheets(doc, container, model) {
  if (!model.sheets.length) { container.append(make(doc, 'p', 'dp-p', '(no sheets)')); return; }
  const tabs = make(doc, 'div', 'dp-tabs');
  const body = make(doc, 'div', 'dp-sheet');
  const show = (i) => {
    body.textContent = '';
    const s = model.sheets[i];
    body.append(s.rows.length ? drawTable(doc, s.rows) : make(doc, 'p', 'dp-p', '(empty sheet)'));
    if (s.truncated) body.append(make(doc, 'p', 'dp-note', `Only the first ${MAX_ROWS} rows are shown.`));
    body.append(make(doc, 'p', 'dp-note', 'Values as stored in the file (a date is its serial number).'));
    Array.from(tabs.children).forEach((b, k) => b.classList.toggle('on', k === i));
  };
  model.sheets.forEach((s, i) => {
    const b = make(doc, 'button', 'dp-tab', s.name);
    b.addEventListener('click', () => show(i));
    tabs.append(b);
  });
  container.append(tabs, body);
  show(0);
}

function drawSlides(doc, container, model) {
  if (!model.slides.length) { container.append(make(doc, 'p', 'dp-p', '(no slides)')); return; }
  const bar = make(doc, 'div', 'dp-tabs');
  const prev = make(doc, 'button', 'dp-tab', '◀');
  const next = make(doc, 'button', 'dp-tab', '▶');
  const where = make(doc, 'span', 'dp-where');
  const card = make(doc, 'div', 'dp-slide');
  let at = 0;
  const show = (i) => {
    at = Math.min(model.slides.length - 1, Math.max(0, i));
    const s = model.slides[at];
    card.textContent = '';
    card.append(make(doc, 'h2', 'dp-slide-title', s.title || s.name || `Slide ${at + 1}`));
    for (const p of s.paras) card.append(make(doc, 'p', 'dp-p', p));
    where.textContent = `Slide ${at + 1} / ${model.slides.length}`;
  };
  prev.addEventListener('click', () => show(at - 1));
  next.addEventListener('click', () => show(at + 1));
  bar.append(prev, where, next);
  container.append(bar, card);
  show(0);
}

export function renderModel(model, container, doc = globalThis.document) {
  container.textContent = '';
  if (model.type === 'sheets') drawSheets(doc, container, model);
  else if (model.type === 'slides') drawSlides(doc, container, model);
  else drawText(doc, container, model);
}
