export function parseChatCommand(text) {
  const value = text.trim();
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
