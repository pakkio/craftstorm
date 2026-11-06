import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import { DocumentError, parseOffice, readZipDirectory, renderModel, xmlEvents } from '../ui/doc_preview.js';

// ---- a small zip writer (central directory, stored or deflated parts)
function zip(parts, { stored = false } = {}) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const raw = Buffer.from(content, 'utf8');
    const data = stored ? raw : zlib.deflateRawSync(raw);
    const crc = zlib.crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(stored ? 0 : 8, 10); dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(raw.length, 24);
    dir.writeUInt16LE(nameBytes.length, 28); dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(parts).length, 8); end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, centralBytes, end]));
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const O = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"';

const docx = (body) => zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': `<w:document ${W}><w:body>${body}</w:body></w:document>` });
const odf = (mime, body) => zip({ mimetype: mime, 'content.xml': `<office:document-content ${O}><office:body>${body}</office:body></office:document-content>` }, { stored: false });

// ---- a fake DOM just big enough for renderModel
class El {
  constructor(tag) { this.tagName = tag; this.children = []; this.className = ''; this._text = ''; this.handlers = {}; this.classes = new Set(); this.classList = { toggle: (c, on) => (on ? this.classes.add(c) : this.classes.delete(c)) }; }
  set textContent(v) { this._text = String(v); if (v === '') this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  append(...kids) { this.children.push(...kids); }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  click() { this.handlers.click?.(); }
}
const fakeDoc = { createElement: (t) => new El(t) };
const find = (el, tag, out = []) => { if (el.tagName === tag) out.push(el); el.children.forEach((c) => find(c, tag, out)); return out; };

test('the zip reader handles deflated and stored parts', async () => {
  for (const stored of [false, true]) {
    const bytes = zip({ 'a.txt': 'hello', 'dir/b.xml': '<x>é</x>' }, { stored });
    const dir = readZipDirectory(bytes);
    assert.deepEqual([...dir.keys()], ['a.txt', 'dir/b.xml']);
  }
});

test('not a zip, damaged and oversized archives are refused', async () => {
  await assert.rejects(() => parseOffice(new Uint8Array([1, 2, 3, 4])), DocumentError);
  await assert.rejects(() => parseOffice(new TextEncoder().encode('just some text')), /not a zip/);
  const cut = docx('<w:p/>').slice(0, 40);
  await assert.rejects(() => parseOffice(cut), DocumentError);
  await assert.rejects(() => parseOffice(zip({ 'readme.txt': 'hi' })), /not a Word, Excel/);
});

test('xml: entities, cdata, attributes and DTD refusal', () => {
  const ev = [...xmlEvents('<a x="1&amp;2" y=\'q\'>A &lt;b&gt; &#65;&#x42; <![CDATA[<raw>]]><e/></a>')];
  assert.equal(ev[0].a.x, '1&2');
  assert.equal(ev[0].a.y, 'q');
  assert.equal(ev.filter((e) => e.t === 3).map((e) => e.v).join(''), 'A <b> AB <raw>');
  assert.deepEqual(ev.filter((e) => e.t === 2).map((e) => e.n), ['e', 'a'], 'an empty element still ends');
  assert.throws(() => [...xmlEvents('<!DOCTYPE d [<!ENTITY x SYSTEM "file:///etc/passwd">]><d>&x;</d>')], /DTD/);
  assert.equal([...xmlEvents('<d>&unknown;</d>')].filter((e) => e.t === 3).map((e) => e.v).join(''), '', 'unknown entities vanish');
});

test('docx: headings, lists, tabs, deleted text and tables', async () => {
  const { kind, model } = await parseOffice(docx(
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:tab/><w:t xml:space="preserve"> world</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>item</w:t></w:r></w:p>' +
    '<w:p><w:r><w:delText>gone</w:delText></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B1</w:t></w:r></w:p><w:p><w:r><w:t>B1b</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'));
  assert.equal(kind, 'docx');
  const [h, p, li, , tbl] = model.blocks;
  assert.deepEqual([h.text, h.level], ['Title', 1]);
  assert.equal(p.text, 'Hello\t world');
  assert.equal(li.list, true);
  assert.ok(!JSON.stringify(model).includes('gone'));
  assert.equal(tbl.type, 'table');
  assert.deepEqual(tbl.rows, [['A1', 'B1\nB1b']]);
});

test('xlsx: sheets in workbook order, shared and inline strings, gaps, booleans', async () => {
  const file = zip({
    '[Content_Types].xml': '<Types/>',
    'xl/workbook.xml': `<workbook ${S}><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': `<sst ${S}><si><t>Item</t></si><si><r><t>Qty</t></r><r><t> total</t></r></si><si><t>x</t><rPh><t>PHONETIC</t></rPh></si></sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet ${S}><sheetData>` +
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="inlineStr"><is><t>inline</t></is></c></row>' +
      '<row r="2"><c r="C2"><v>42</v></c><c r="D2" t="b"><v>1</v></c></row><row r="3"/>' +
      '<row r="4"><c r="A4" t="s"><v>2</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': `<worksheet ${S}><sheetData><row r="1"><c r="A1" t="str"><v>formula result</v></c></row></sheetData></worksheet>`,
  });
  const { kind, model } = await parseOffice(file);
  assert.equal(kind, 'xlsx');
  assert.deepEqual(model.sheets.map((s) => s.name), ['Sales', 'Notes']);
  assert.deepEqual(model.sheets[0].rows[0], ['Item', 'Qty total', '', 'inline']);
  assert.deepEqual(model.sheets[0].rows[1], ['', '', '42', 'TRUE']);
  assert.deepEqual(model.sheets[0].rows[3], ['x'], 'the phonetic reading is left out');
  assert.deepEqual(model.sheets[1].rows, [['formula result']]);
});

test('pptx: slides in numeric order, titles apart from body, footers dropped', async () => {
  const slide = (title, body) => `<p:sld ${A}><p:cSld><p:spTree>` +
    `<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>` +
    `<p:sp><p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p><a:p><a:r><a:t>second</a:t></a:r></a:p></p:txBody></p:sp>` +
    '<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:fld><a:t>‹#›</a:t></a:fld></a:p></p:txBody></p:sp>' +
    '</p:spTree></p:cSld></p:sld>';
  const { kind, model } = await parseOffice(zip({
    '[Content_Types].xml': '<Types/>', 'ppt/presentation.xml': '<p/>',
    'ppt/slides/slide10.xml': slide('Ten', 'ten body'), 'ppt/slides/slide2.xml': slide('Two', 'two body'),
    'ppt/slides/slide1.xml': slide('One', 'one body'),
  }));
  assert.equal(kind, 'pptx');
  assert.deepEqual(model.slides.map((s) => s.title), ['One', 'Two', 'Ten']);
  assert.deepEqual(model.slides[0].paras, ['one body', 'second']);
});

test('odt: headings, spaces, tabs, breaks, lists and skipped deletions', async () => {
  const { kind, model } = await parseOffice(odf('application/vnd.oasis.opendocument.text',
    '<office:text><text:h text:outline-level="2">Heading</text:h>' +
    '<text:p>Hello<text:s text:c="3"/>world<text:tab/>x<text:line-break/>y</text:p>' +
    '<text:tracked-changes><text:changed-region><text:deletion><text:p>deleted words</text:p></text:deletion></text:changed-region></text:tracked-changes>' +
    '<text:list><text:list-item><text:p>point</text:p></text:list-item></text:list>' +
    '<text:p><text:span>one</text:span> <text:span>two</text:span></text:p></office:text>'));
  assert.equal(kind, 'odt');
  assert.deepEqual([model.blocks[0].text, model.blocks[0].level], ['Heading', 2]);
  assert.equal(model.blocks[1].text, 'Hello   world\tx\ny');
  assert.ok(!JSON.stringify(model).includes('deleted words'));
  assert.equal(model.blocks.find((b) => b.text === 'point').list, true);
  assert.ok(model.blocks.some((b) => b.text === 'one two'));
});

test('ods: sheets, repeated empty cells and rows do not blow up', async () => {
  const { kind, model } = await parseOffice(odf('application/vnd.oasis.opendocument.spreadsheet',
    '<office:spreadsheet><table:table table:name="Budget">' +
    '<table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell table:number-columns-repeated="3"/><table:table-cell><text:p>End</text:p></table:table-cell></table:table-row>' +
    '<table:table-row table:number-rows-repeated="1048000"><table:table-cell table:number-columns-repeated="16000"/></table:table-row>' +
    '<table:table-row><table:table-cell><text:p>Row</text:p></table:table-cell><table:table-cell><text:p>Two</text:p></table:table-cell></table:table-row>' +
    '</table:table><table:table table:name="Second"><table:table-row><table:table-cell><text:p>only</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet>'));
  assert.equal(kind, 'ods');
  assert.deepEqual(model.sheets.map((s) => s.name), ['Budget', 'Second']);
  assert.deepEqual(model.sheets[0].rows[0], ['Item', '', '', '', 'End']);
  assert.deepEqual(model.sheets[0].rows.at(-1), ['Row', 'Two']);
  assert.ok(model.sheets[0].rows.length < 5, 'a huge run of empty rows is padding');
});

test('odp: slide names, a title frame and its text', async () => {
  const { kind, model } = await parseOffice(odf('application/vnd.oasis.opendocument.presentation',
    '<office:presentation>' +
    '<draw:page draw:name="Intro"><draw:frame presentation:class="title"><draw:text-box><text:p>Welcome</text:p></draw:text-box></draw:frame>' +
    '<draw:frame presentation:class="outline"><draw:text-box><text:p>first point</text:p><text:p>second point</text:p></draw:text-box></draw:frame></draw:page>' +
    '<draw:page draw:name="Plan"><draw:frame><draw:text-box><text:p>Next steps</text:p></draw:text-box></draw:frame></draw:page>' +
    '</office:presentation>'));
  assert.equal(kind, 'odp');
  assert.equal(model.slides[0].title, 'Welcome');
  assert.deepEqual(model.slides[0].paras, ['first point', 'second point']);
  assert.deepEqual(model.slides[1].paras, ['Next steps']);
});

test('a DTD inside a document is refused', async () => {
  const evil = zip({ '[Content_Types].xml': '<Types/>',
    'word/document.xml': `<!DOCTYPE d [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document ${W}><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>` });
  await assert.rejects(() => parseOffice(evil), /DTD/);
});

test('a part that unpacks to more than the limit is refused', async () => {
  const bomb = zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': `<w:document ${W}><w:body><w:p><w:r><w:t>${'a'.repeat(65 * 1024 * 1024)}</w:t></w:r></w:p></w:body></w:document>` });
  await assert.rejects(() => parseOffice(bomb), /too large/);
});

test('rendering: text, a table, sheet tabs and slide buttons, all through textContent', async () => {
  const container = new El('div');

  renderModel({ type: 'text', blocks: [
    { type: 'p', text: 'Title', level: 1, list: false }, { type: 'p', text: '<img src=x onerror=alert(1)>', level: 0, list: false },
    { type: 'p', text: 'point', level: 0, list: true }, { type: 'table', rows: [['a', 'b'], ['c']] }] }, container, fakeDoc);
  assert.equal(find(container, 'h2')[0].textContent, 'Title');
  assert.ok(container.textContent.includes('<img src=x onerror=alert(1)>'), 'markup is shown as text, not built');
  assert.equal(find(container, 'img').length, 0);
  assert.equal(find(container, 'td').length, 4, 'a short row is padded to the table width');

  renderModel({ type: 'sheets', sheets: [{ name: 'One', rows: [['1']], truncated: false }, { name: 'Two', rows: [['2']], truncated: false }] }, container, fakeDoc);
  const tabs = find(container, 'button');
  assert.deepEqual(tabs.map((b) => b.textContent), ['One', 'Two']);
  assert.ok(container.textContent.includes('1'));
  tabs[1].click();
  assert.ok(find(container, 'td').some((td) => td.textContent === '2'));

  renderModel({ type: 'slides', slides: [{ title: 'S1', paras: ['a'] }, { title: 'S2', paras: ['b'] }] }, container, fakeDoc);
  const [prev, next] = find(container, 'button');
  assert.ok(container.textContent.includes('Slide 1 / 2'));
  next.click();
  assert.ok(container.textContent.includes('Slide 2 / 2') && container.textContent.includes('S2'));
  next.click();
  assert.ok(container.textContent.includes('Slide 2 / 2'), 'it stops at the last slide');
  prev.click();
  assert.ok(container.textContent.includes('Slide 1 / 2'));
});
