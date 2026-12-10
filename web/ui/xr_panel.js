// A panel inside the headset: HTML cannot be seen there, so the VR menu, chat and script dialogs are
// drawn on a canvas that scene/xr_mode.js puts on a plane. Layout and hit testing are pure functions.

export const PANEL_WIDTH = 1024;
export const PANEL_HEIGHT = 768;

const PAD = 36, TITLE_H = 70, LINE_H = 40, BUTTON_H = 84, GAP = 16, PER_ROW = 3;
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

// content: { title, lines: [string], buttons: [{label, press}], tail: show the last lines, not the first }
export function layoutPanel(content) {
  const buttons = content.buttons || [];
  const rows = Math.ceil(buttons.length / PER_ROW);
  const buttonsTop = PANEL_HEIGHT - PAD - rows * BUTTON_H - Math.max(0, rows - 1) * GAP;
  const width = (PANEL_WIDTH - 2 * PAD - (PER_ROW - 1) * GAP) / PER_ROW;
  const room = Math.max(0, Math.floor((buttonsTop - GAP - PAD - TITLE_H) / LINE_H));
  const wrapped = (content.lines || []).flatMap((l) => wrapText(l));
  const lines = content.tail ? wrapped.slice(Math.max(0, wrapped.length - room)) : wrapped.slice(0, room);
  return {
    title: String(content.title ?? '').slice(0, 44),
    lines: lines.map((text, i) => ({ text, x: PAD, y: PAD + TITLE_H + i * LINE_H })),
    buttons: buttons.map((b, i) => ({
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
