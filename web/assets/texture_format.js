// Texture wire-format negotiation (stepping stone to KTX2/Basis).
//
// Today the bridge serves PNG/JPEG/WebP bytes decoded to ImageBitmaps (full
// RGBA upload). True GPU-compressed delivery still needs: BasisU transcoder
// wasm + ETC1S/UASTC encode on the bridge + compressed-texture upload here.
// This module owns the negotiation path that KTX2 will reuse (format query
// param, per-format cache keys, Content-Type sniffing) with WebP as the
// zero-dependency first encoding: ~25-35% smaller than JPEG, alpha stays PNG.

// PBR maps ask for the same asset in another form, under an id with a suffix so
// that every cache keeps it apart from the plain one: '#rgb' is a colour texture
// with its alpha dropped, '#lin' a data map (normal, roughness...). Both are sent
// as '?format=data'; the colour space is the caller's business. There are up to
// four per face, so they are capped at 1024 even where the bridge serves 2048.
const PBR_MAX_EDGE = 1024;

export function buildTextureUrl(textureId, edge, format) {
  const hash = textureId.indexOf('#');
  if (hash >= 0) {
    return `/texture/${textureId.slice(0, hash)}?edge=${edge < 512 ? edge : PBR_MAX_EDGE}&format=data&cb=${Date.now()}`;
  }
  let url = `/texture/${textureId}`;
  const q = [];
  if (edge < 512) q.push(`edge=${edge}`);
  if (format === 'webp') q.push('format=webp');
  q.push(`cb=${Date.now()}`); // bypass sticky 404s
  if (q.length) url += `?${q.join('&')}`;
  return url;
}

let _webpSupport = null;

export function detectWebPSupport() {
  if (_webpSupport !== null) return _webpSupport;
  try {
    const c = document.createElement('canvas');
    _webpSupport = c.toDataURL('image/webp').indexOf('data:image/webp') === 0;
  } catch {
    _webpSupport = false;
  }
  return _webpSupport;
}

export function resetWebPSupportCache() {
  _webpSupport = null;
}
