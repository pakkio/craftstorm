const NUM = String.raw`(-?\d+(?:\.\d+)?)`;
const TRAILING_COORDS = new RegExp(String.raw`^(.*?)[\s/]+${NUM}[\s,/]+${NUM}(?:[\s,/]+${NUM})?$`);

// "Medieval Castle", "Medieval Castle 128 128 40", "Medieval Castle/128/128/40"
// or "Medieval Castle[128,128,40]" -> { region, x, y, z } (x/y/z null when omitted).
export function parseRegionSpec(spec) {
  const text = spec.trim();
  let region = text;
  let nums = [];
  const bracket = text.match(/^(.*?)\s*\[([^\]]*)\]\s*$/);
  if (bracket) {
    region = bracket[1].trim();
    nums = bracket[2].split(/[\s,/]+/).filter(Boolean).map(Number);
  } else {
    const m = text.match(TRAILING_COORDS);
    if (m) {
      region = m[1].trim();
      nums = [m[2], m[3], m[4]].filter(v => v !== undefined).map(Number);
    }
  }
  if (nums.some(n => !Number.isFinite(n)) || nums.length === 1) return { region: text, x: null, y: null, z: null };
  return { region, x: nums[0] ?? null, y: nums[1] ?? null, z: nums[2] ?? null };
}

export function parseChatCommand(text) {
  const value = text.trim();
  if (value === '/att' || value === '/attachments') return { type: 'attachments' };
  if (value === '/flex') return { type: 'flex' };
  const nm = value.match(/^\/near(?:\s+(\d+(?:\.\d+)?))?$/i);
  if (nm) return { type: 'near', radius: nm[1] ? Number(nm[1]) : 6 };
  const hm = value.match(/^\/hide\s+(\d+)$/);
  if (hm) return { type: 'hide-part', localId: Number(hm[1]) };
  const ck = value.match(/^\/click(?:\s+(on|off))?$/i);
  if (ck) return { type: 'click-tp', on: ck[1] ? ck[1].toLowerCase() === 'on' : null };
  const th = value.match(/^\/tphint(?:\s+(on|off))?$/i);
  if (th) return { type: 'tp-hint', on: th[1] ? th[1].toLowerCase() === 'on' : null };
  if (value === '/r' || value === '/regions') return { type: 'region-list', query: '' };
  const rm = value.match(/^\/(?:r|regions)\s+(.+)$/i);
  if (rm) return { type: 'region-list', query: rm[1].trim() };
  const tm = value.match(/^\/t\s+(.+)$/i);
  if (tm) return { type: 'region-teleport', ...parseRegionSpec(tm[1]) };
  if (value === '/tp' || value === '/goto') return { type: 'teleport-list' };
  const match = value.match(/^\/(tp|goto)\s+(.+)$/i);
  if (match) {
    const args = match[2].trim().split(/\s+/);
    const numeric = args.map(Number);
    if (args.length >= 2 && numeric.slice(0, 2).every(Number.isFinite)) {
      return { type: 'teleport-coordinates', x: numeric[0], y: numeric[1], z: Number.isFinite(numeric[2]) ? numeric[2] : null };
    }
    return { type: 'teleport-name', query: match[2].trim().toLowerCase() };
  }
  if (value.startsWith('/im ')) return { type: 'im', args: value.slice(4).trim().split(/\s+/) };
  return { type: 'chat', message: value };
}
