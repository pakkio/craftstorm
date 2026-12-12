// A panel inside the headset: HTML cannot be seen there, so the VR menu, chat and script dialogs are
// drawn on a canvas that scene/xr_mode.js puts on a plane. Layout and hit testing are pure functions.

export const PANEL_WIDTH = 1024;
export const PANEL_HEIGHT = 768;

const PAD = 36, TITLE_H = 70, LINE_H = 40, BUTTON_H = 84, GAP = 16, PER_ROW = 3;
const KEY_H = 74, KEY_GAP = 8, INPUT_H = 56;
const CHARS = 52;   // a line of 28px text on this canvas

export function wrapText(text, max = CHARS) {
  const out = [];
  for (const paragraph of String(text ?? '').split('\n')) {
    let line = '';
    for (let word of paragraph.split(/\s+/).filter(Boolean)) {
      while (word.length > max) {          // a URL or a very long word
        if (line) { out.push(line); line = ''; }
        out.push(word.slice(0, max));
        word = word.slice(max);
      }
      if (!line) line = word;
      else if (line.length + 1 + word.length <= max) line += ' ' + word;
      else { out.push(line); line = word; }
    }
    out.push(line);
  }
  return out;
}

// A chat keyboard. Keys are buttons; `units` is how many ordinary keys wide one is.
const KEY_ROWS = ['1234567890', 'qwertyuiop', "asdfghjkl'", 'zxcvbnm,.?'];
const SHIFTED = { 1: '!', 2: '@', 3: '#', 4: '$', 5: '%', 6: '&', 7: '*', 8: '(', 9: ')', 0: '=',
  "'": '"', ',': ';', '.': ':', '?': '/' };

// on: { type(char), erase(), shift(), send(), close() }
export function keyboardRows(shifted, on) {
  const rows = KEY_ROWS.map((row) => [...row].map((c) => {
    const ch = shifted ? (SHIFTED[c] ?? c.toUpperCase()) : c;
    return { label: ch, press: () => on.type(ch) };
  }));
  rows[0].push({ label: 'Del', press: on.erase });
  rows.push([
    { label: 'Close', units: 2, press: on.close },
    { label: shifted ? 'SHIFT' : 'Shift', units: 2, press: on.shift },
    { label: 'Space', units: 4, press: () => on.type(' ') },
    { label: '-', press: () => on.type('-') },
    { label: 'Send', units: 2, press: on.send },
  ]);
  return rows;
}

// content: { title, lines: [string], buttons: [{label, press}], tail: show the last lines, not the first,
//            keys: rows from keyboardRows (instead of buttons), input: the text being typed }
export function layoutPanel(content) {
  const buttons = content.buttons || [];
  const rows = Math.ceil(buttons.length / PER_ROW);
  const keys = content.keys;
  const buttonsTop = keys ? PANEL_HEIGHT - PAD - keys.length * (KEY_H + KEY_GAP) + KEY_GAP
    : PANEL_HEIGHT - PAD - rows * BUTTON_H - Math.max(0, rows - 1) * GAP;
  const linesBottom = keys ? buttonsTop - INPUT_H - GAP : buttonsTop;
  const width = (PANEL_WIDTH - 2 * PAD - (PER_ROW - 1) * GAP) / PER_ROW;
  const room = Math.max(0, Math.floor((linesBottom - GAP - PAD - TITLE_H) / LINE_H));
  const wrapped = (content.lines || []).flatMap((l) => wrapText(l));
  const lines = content.tail ? wrapped.slice(Math.max(0, wrapped.length - room)) : wrapped.slice(0, room);
  const keyButtons = (keys || []).flatMap((row, r) => {
    const units = row.reduce((n, k) => n + (k.units || 1), 0);
    const unit = (PANEL_WIDTH - 2 * PAD - (row.length - 1) * KEY_GAP) / units;
    let x = PAD;
    return row.map((k) => {
      const w = unit * (k.units || 1);
      const key = { label: k.label, press: k.press, x, y: buttonsTop + r * (KEY_H + KEY_GAP), w, h: KEY_H };
      x += w + KEY_GAP;
      return key;
    });
  });
  // A long message scrolls: the end being typed stays in view.
  const typed = String(content.input ?? '');
  const input = keys ? { text: (typed.length > CHARS - 2 ? '…' + typed.slice(3 - CHARS) : typed) + '_',
    x: PAD, y: linesBottom, w: PANEL_WIDTH - 2 * PAD, h: INPUT_H } : null;
  return {
    input,
    title: String(content.title ?? '').slice(0, 44),
    lines: lines.map((text, i) => ({ text, x: PAD, y: PAD + TITLE_H + i * LINE_H })),
    buttons: keys ? keyButtons : buttons.map((b, i) => ({
      label: String(b.label ?? '').slice(0, 20), press: b.press,
      x: PAD + (i % PER_ROW) * (width + GAP), y: buttonsTop + Math.floor(i / PER_ROW) * (BUTTON_H + GAP),
      w: width, h: BUTTON_H,
    })),
  };
}

// u, v as three.js gives them for a plane: 0,0 is the bottom left. Returns the button index or -1.
export function hitButton(layout, u, v) {
  const x = u * PANEL_WIDTH, y = (1 - v) * PANEL_HEIGHT;
  return layout.buttons.findIndex((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
}

export function drawPanel(ctx, layout, hover = -1) {
  ctx.clearRect(0, 0, PANEL_WIDTH, PANEL_HEIGHT);
  ctx.fillStyle = 'rgba(14, 18, 26, 0.94)';
  ctx.fillRect(0, 0, PANEL_WIDTH, PANEL_HEIGHT);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffd479';
  ctx.font = 'bold 40px system-ui, sans-serif';
  ctx.fillText(layout.title, PAD, PAD);
  ctx.fillStyle = '#e8eef8';
  ctx.font = '28px system-ui, sans-serif';
  for (const line of layout.lines) ctx.fillText(line.text, line.x, line.y);
  if (layout.input) {
    const f = layout.input;
    ctx.fillStyle = '#060a12';
    ctx.fillRect(f.x, f.y, f.w, f.h);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(f.text, f.x + 14, f.y + 14);
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 30px system-ui, sans-serif';
  layout.buttons.forEach((b, i) => {
    ctx.fillStyle = i === hover ? '#2f6fed' : '#3a4150';
    ctx.fillRect(b.x, b.y, b.w, b.h);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h / 2);
  });
}
