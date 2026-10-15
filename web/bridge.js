#!/usr/bin/env node
// Minimal OpenSim/CraftSim <-> browser bridge (Node.js port of bridge.py).
//
// Browsers can't speak raw UDP, and the real OpenSim/SecondLife protocol
// (movement, chat, object updates, touch, sit) is UDP (LLUDP), not HTTP.
// This process is the missing piece: it logs in via the grid's XML-RPC
// login service, opens a UDP circuit to the simulator using the exact
// wire format from indra/llmessage + scripts/messages/message_template.msg
// in this repo, and re-exposes a tiny JSON protocol to the browser over
// a hand-rolled WebSocket frame layer (RFC 6455) riding on Node's built-in
// http server (no 'ws' package).
//
// Textures are fetched via the sim's "GetTexture" HTTP capability and
// decoded from JPEG2000 to PNG. JPEG2000 decode uses a WASM build of the
// real OpenJPEG C library (@cornerstonejs/codec-openjpeg) -- the one
// unavoidable dependency, since Node has no built-in JP2 codec and this
// grid's baked avatar textures can carry a 5th color component beyond
// RGBA that most JP2 decoders reject outright. PNG encoding is hand-rolled
// (png.js) since Node has no built-in image encoder either.
//
// Run: node web/bridge.js
// Then open http://localhost:8088/ in a browser.
'use strict';

const dgram = require('dgram');
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { httpRequest, resolveRequestTarget } = require('./httpClient');
const { parseXmlDocument, findFirst, escapeXml } = require('./xml');
const llsd = require('./llsd');
const { encodePng } = require('./png');
const { decodeJ2kToRgba } = require('./openjpeg');

function _log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').replace(/\..+/, '');
  const line = `[${ts}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(os.tmpdir(), 'bridge.log'), line + '\n');
  } catch (e) {
    /* best effort, matches Python's try/except pass */
  }
}

const WEB_DIR = __dirname;
const PORT = 8088;

let lastLoggedInSession = null;
const texturePngCache = new Map(); // texture uuid -> PNG Buffer
const meshJsonCache = new Map(); // mesh uuid -> JSON Buffer
const inFlightMeshes = new Map(); // mesh uuid -> Promise
const inFlightTextures = new Map(); // texture uuid -> Promise
const TEXTURE_FETCH_TIMEOUT_MS = 25000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --------------------------------------------------------------------------
// LLUDP wire format constants (verified against this repo's own viewer
// source: indra/llmessage/message.cpp, lltemplatemessagebuilder.cpp,
// lltemplatemessagereader.cpp, lldatapacker.cpp, llcommon/indra_constants.h,
// and scripts/messages/message_template.msg)
// --------------------------------------------------------------------------
const FLAG_ZEROCODE = 0x80;
const FLAG_RELIABLE = 0x40;
const FLAG_ACK = 0x10;

const FREQ_HIGH = 1, FREQ_MEDIUM = 2, FREQ_LOW = 4;

// (frequency, number) for every message we send or parse
const MSG = {
  UseCircuitCode: [FREQ_LOW, 3],
  CompleteAgentMovement: [FREQ_LOW, 249],
  AgentUpdate: [FREQ_HIGH, 4],
  ChatFromViewer: [FREQ_LOW, 80],
  ChatFromSimulator: [FREQ_LOW, 139],
  PacketAck: [FREQ_LOW, 0xFFFB],
  StartPingCheck: [FREQ_HIGH, 1],
  CompletePingCheck: [FREQ_HIGH, 2],
  ObjectUpdate: [FREQ_HIGH, 12],
  ObjectUpdateCompressed: [FREQ_HIGH, 13],
  ImprovedTerseObjectUpdate: [FREQ_HIGH, 15],
  KillObject: [FREQ_HIGH, 16],
  ObjectGrab: [FREQ_LOW, 117],
  ObjectDeGrab: [FREQ_LOW, 119],
  AgentRequestSit: [FREQ_HIGH, 6],
  AgentSit: [FREQ_HIGH, 7],
  LogoutRequest: [FREQ_LOW, 252],
  AgentMovementComplete: [FREQ_LOW, 250],
  RegionHandshake: [FREQ_LOW, 148],
  RegionHandshakeReply: [FREQ_LOW, 149],
  AgentThrottle: [FREQ_LOW, 81],
  AvatarAppearance: [FREQ_LOW, 158],
  LayerData: [FREQ_HIGH, 11],
  RequestObjectPropertiesFamily: [FREQ_MEDIUM, 5],
  ObjectPropertiesFamily: [FREQ_MEDIUM, 10],
  ObjectProperties: [FREQ_MEDIUM, 9],
};
const NUM_TO_NAME = new Map();
for (const [name, [freq, num]] of Object.entries(MSG)) NUM_TO_NAME.set(`${freq}:${num}`, name);

const PCODE_AVATAR = 0x2F; // LL_PCODE_LEGACY_AVATAR = 0x20 | LL_PCODE_LEGACY(15)

// ETextureIndex face slots for pre-composited ("baked") avatar textures,
// from llappearance/llavatarappearancedefines.h.
const TEX_HEAD_BAKED = 8, TEX_UPPER_BAKED = 9, TEX_LOWER_BAKED = 10;
const TEX_FACE_COUNT = 64;

const CTRL_STAND_UP = 0x10000;

const CHAT_TYPE_NORMAL = 1;
const ZERO_UUID_STR = '00000000-0000-0000-0000-000000000000';

// The four grid-standard terrain detail textures (indra/llcommon/
// indra_constants.cpp, SW,SE,NW,NE order), mirrored from bridge.py's
// DEFAULT_TERRAIN_TEXTURE_IDS. Most OpenSim installs don't carry LL's exact
// library content, so these UUIDs 404 over GetTexture -- the bridge instead
// serves its own bundled tileable PNGs from web/assets (same slot roles,
// no proprietary bytes), so unset detail slots always resolve locally.
const DEFAULT_TERRAIN_TEXTURE_IDS = [
  '0bc58228-74a0-7e83-89bc-5c23464bcec5', // TERRAIN_DIRT_DETAIL
  '63338ede-0037-c4fd-855b-015d77112fc8', // TERRAIN_GRASS_DETAIL
  '303cd381-8560-7579-23f1-f0a880799740', // TERRAIN_MOUNTAIN_DETAIL
  '53a2f406-4895-1d13-d541-d2e3b86bc19c', // TERRAIN_ROCK_DETAIL
];
const TERRAIN_DETAIL_LOCAL_FILES = {
  [DEFAULT_TERRAIN_TEXTURE_IDS[0]]: 'terrain_detail_dirt.png',
  [DEFAULT_TERRAIN_TEXTURE_IDS[1]]: 'terrain_detail_grass.png',
  [DEFAULT_TERRAIN_TEXTURE_IDS[2]]: 'terrain_detail_mountain.png',
  [DEFAULT_TERRAIN_TEXTURE_IDS[3]]: 'terrain_detail_rock.png',
};
const terrainDetailMem = new Map();
function localTerrainDetailBytes(textureId) {
  const name = TERRAIN_DETAIL_LOCAL_FILES[textureId];
  if (!name) return null;
  let data = terrainDetailMem.get(name);
  if (data === undefined) {
    try {
      data = fs.readFileSync(path.join(WEB_DIR, 'assets', name));
    } catch (e) { return null; }
    if (data.length < 4 || data[0] !== 0x89 || data[1] !== 0x50) return null; // PNG magic
    terrainDetailMem.set(name, data);
  }
  return data;
}

function uuidToBytes(s) {
  return Buffer.from(String(s).replace(/-/g, ''), 'hex');
}

function bytesToUuid(buf) {
  const h = Buffer.from(buf).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function rstripNulls(buf) {
  let end = buf.length;
  while (end > 0 && buf[end - 1] === 0) end -= 1;
  return buf.subarray(0, end);
}

function splitMaxSplit(str, sep, maxSplit) {
  const parts = str.split(sep);
  if (parts.length <= maxSplit + 1) return parts;
  const head = parts.slice(0, maxSplit);
  head.push(parts.slice(maxSplit).join(sep));
  return head;
}

// --------------------------------------------------------------------------
// Small binary-write helpers (struct.pack equivalents)
// --------------------------------------------------------------------------
function u8(n) { return Buffer.from([n & 0xFF]); }
function u32le(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; }
function i32le(n) { const b = Buffer.alloc(4); b.writeInt32LE(n | 0, 0); return b; }
function f32le(n) { const b = Buffer.alloc(4); b.writeFloatLE(n, 0); return b; }
function f32le3(x, y, z) { return Buffer.concat([f32le(x), f32le(y), f32le(z)]); }

// --------------------------------------------------------------------------
// Terrain (LayerData) decoding -- port of indra/llmessage/patch_code.cpp +
// patch_idct.cpp (the DCT patch coder used for LayerData "L"/"M" packets).
// LLBitPack packs bits MSB-first within each byte; a field wider than 8 bits
// is written/read in <=8-bit chunks that land in successive bytes of a
// little-endian word (see LLBitPack::bitUnpack in llbitpack.h), which is why
// readField below reassembles multi-byte fields byte-chunk-by-byte rather
// than as one big-endian value.
// --------------------------------------------------------------------------
const END_OF_PATCHES = 97;
const LAND_LAYER_CODE = 'L'.charCodeAt(0);
const AURORA_LAND_LAYER_CODE = 'M'.charCodeAt(0); // large (var-region) patches, 32x32
const OO_SQRT2 = 0.70710678118654752440;

class BitReader {
  constructor(data) {
    this.data = data;
    this.bitpos = 0;
    this.nbits = data.length * 8;
  }

  readBit() {
    if (this.bitpos >= this.nbits) return 0;
    const byte = this.data[this.bitpos >> 3];
    const bit = 7 - (this.bitpos & 7);
    this.bitpos += 1;
    return (byte >> bit) & 1;
  }

  readBits(n) {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | this.readBit();
    return v >>> 0;
  }

  // Port of LLBitPack::bitUnpack for fields >8 bits: read in <=8-bit
  // chunks, each chunk landing in the next byte of a little-endian word.
  readField(totalBits) {
    const nbytes = Math.floor((totalBits + 7) / 8);
    let val = 0;
    let remaining = totalBits;
    for (let i = 0; i < nbytes; i++) {
      const chunk = remaining > 8 ? 8 : remaining;
      val |= this.readBits(chunk) << (8 * i);
      remaining -= chunk;
    }
    return val >>> 0;
  }
}

const patchTableCache = new Map(); // patch_size -> [zigzag, dequantize, icos]

function buildZigzag(size) {
  const matrix = new Array(size * size).fill(0);
  let i = 0, j = 0, count = 0, bDiag = false, bRight = true;
  while (i < size && j < size) {
    matrix[j * size + i] = count;
    count += 1;
    if (!bDiag) {
      if (bRight) { if (i < size - 1) i += 1; else j += 1; bRight = false; bDiag = true; }
      else { if (j < size - 1) j += 1; else i += 1; bRight = true; bDiag = true; }
    } else if (bRight) {
      i += 1; j -= 1;
      if (i === size - 1 || j === 0) bDiag = false;
    } else {
      i -= 1; j += 1;
      if (i === 0 || j === size - 1) bDiag = false;
    }
  }
  return matrix;
}

function buildDequantize(size) {
  const dq = new Array(size * size).fill(0);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) dq[j * size + i] = 1.0 + 2.0 * (i + j);
  return dq;
}

function buildIcos(size) {
  const icos = new Array(size * size).fill(0);
  const oosob = Math.PI * 0.5 / size;
  for (let u = 0; u < size; u++) for (let n = 0; n < size; n++) icos[u * size + n] = Math.cos((2 * n + 1) * u * oosob);
  return icos;
}

function getPatchTables(size) {
  let t = patchTableCache.get(size);
  if (!t) { t = [buildZigzag(size), buildDequantize(size), buildIcos(size)]; patchTableCache.set(size, t); }
  return t;
}

function decodePatchHeader(reader, bLargePatch) {
  const quantWbits = reader.readField(8);
  if (quantWbits === END_OF_PATCHES) return null;
  const dcBits = reader.readField(32);
  const tmp = Buffer.alloc(4);
  tmp.writeUInt32LE(dcBits >>> 0, 0);
  const dcOffset = tmp.readFloatLE(0);
  const rng = reader.readField(16);
  let pi, pj;
  if (bLargePatch) {
    const patchids = reader.readField(32);
    pi = patchids >>> 16;
    pj = patchids & 0xFFFF;
  } else {
    const patchids = reader.readField(10);
    pi = patchids >>> 5;
    pj = patchids & 0x1F;
  }
  const wbits = (quantWbits & 0xF) + 2;
  return { quantWbits, dcOffset, range: rng, pi, pj, wbits };
}

function decodePatchCoeffs(reader, size, wbits) {
  const n = size * size;
  const coeffs = new Array(n).fill(0);
  let i = 0;
  while (i < n) {
    if (reader.readBit()) {
      if (reader.readBit()) {
        const negative = reader.readBit();
        const val = reader.readField(wbits);
        coeffs[i] = negative ? -val : val;
      } else {
        return coeffs; // end-of-block: remaining coefficients are 0
      }
    }
    i += 1;
  }
  return coeffs;
}

function idctPatch(coeffs, size, decopy, dequant, icos) {
  const block = new Array(size * size);
  for (let n = 0; n < size * size; n++) block[n] = coeffs[decopy[n]] * dequant[n];
  const temp = new Array(size * size).fill(0);
  for (let col = 0; col < size; col++) {
    const base = block[col];
    for (let n = 0; n < size; n++) {
      let total = OO_SQRT2 * base;
      for (let u = 1; u < size; u++) total += block[u * size + col] * icos[u * size + n];
      temp[n * size + col] = total;
    }
  }
  const oosob = 2.0 / size;
  const out = new Array(size * size).fill(0);
  for (let line = 0; line < size; line++) {
    const row = line * size;
    const base = temp[row];
    for (let n = 0; n < size; n++) {
      let total = OO_SQRT2 * base;
      for (let u = 1; u < size; u++) total += temp[row + u] * icos[u * size + n];
      out[row + n] = total * oosob;
    }
  }
  return out;
}

function finalizeHeights(block, ph) {
  const prequant = (ph.quantWbits >>> 4) + 2;
  const quantize = 1 << prequant;
  const mult = (1.0 / quantize) * ph.range;
  const addval = mult * (1 << (prequant - 1)) + ph.dcOffset;
  return block.map((v) => v * mult + addval);
}

// --------------------------------------------------------------------------
// Packet framing
// --------------------------------------------------------------------------
function zeroDecode(data) {
  if (data.length < 6 || !(data[0] & FLAG_ZEROCODE)) return data;
  const out = [];
  for (let k = 0; k < 6; k++) out.push(data[k]);
  out[0] &= (~FLAG_ZEROCODE) & 0xFF;
  let i = 6;
  const n = data.length;
  while (i < n) {
    const b = data[i]; i += 1;
    out.push(b);
    if (b === 0) {
      while (i < n && data[i] === 0) {
        out.push(0);
        for (let k = 0; k < 255; k++) out.push(0);
        i += 1;
      }
      if (i >= n) break;
      const count = data[i]; i += 1;
      if (count > 0) for (let k = 0; k < count - 1; k++) out.push(0);
    }
  }
  return Buffer.from(out);
}

function encodeMsgNum(freq, num) {
  if (freq === FREQ_HIGH) return Buffer.from([num]);
  if (freq === FREQ_MEDIUM) return Buffer.from([0xFF, num & 0xFF]);
  const b = Buffer.alloc(4);
  b[0] = 0xFF; b[1] = 0xFF;
  b.writeUInt16BE(num & 0xFFFF, 2);
  return b;
}

function buildPacket(name, seq, body, reliable) {
  const [freq, num] = MSG[name];
  const flags = reliable ? FLAG_RELIABLE : 0;
  const header = Buffer.alloc(6);
  header[0] = flags;
  header.writeUInt32BE(seq >>> 0, 1);
  header[5] = 0;
  return Buffer.concat([header, encodeMsgNum(freq, num), body]);
}

function variableField(data, prefixBytes = 1) {
  const n = data.length;
  if (prefixBytes === 1) return Buffer.concat([Buffer.from([n]), data]);
  const p = Buffer.alloc(2);
  p.writeUInt16LE(n, 0);
  return Buffer.concat([p, data]);
}

function quatFromVec3(x, y, z) {
  const t = 1.0 - (x * x + y * y + z * z);
  const w = t > 0 ? Math.sqrt(t) : 0.0;
  return [x, y, z, w];
}

function u16ToF32(ival, lower, upper) {
  return (ival / 65535.0) * (upper - lower) + lower;
}

// Port of unpack_TEField<LLUUID> (llprimitive.cpp): a default value followed
// by a chain of (face-index-bitmask, override value) pairs, terminated by a
// zero bitmask. Only the LLUUID field -- the first one in a TextureEntry
// blob -- is needed here. The bitmask is read as a base-128
// continuation-encoded value that can exceed 32 bits (TEX_FACE_COUNT=64), so
// it's accumulated in a BigInt rather than a JS number/bitwise int32.
function unpackTeUuidField(buf, count) {
  const size = 16;
  const n = buf.length;
  if (size > n) return null;
  let p = 0;
  const defaultVal = buf.subarray(p, p + size); p += size;
  const dest = new Array(count).fill(defaultVal);
  while (p < n) {
    let indexFlags = 0n;
    for (;;) {
      if (p >= n) return dest;
      const sbit = buf[p]; p += 1;
      indexFlags = (indexFlags << 7n) | BigInt(sbit & 0x7F);
      if (!(sbit & 0x80)) break;
    }
    if (indexFlags === 0n) break;
    if (p + size > n) return dest;
    const value = buf.subarray(p, p + size); p += size;
    for (let idx = 0; idx < count; idx++) {
      if (indexFlags & (1n << BigInt(idx))) dest[idx] = value;
    }
  }
  return dest;
}

function extractTextureIds(teBlob, maxFaces = 32) {
  if (!teBlob || teBlob.length < 16) return [];
  const faces = unpackTeUuidField(teBlob, maxFaces);
  if (faces === null) return [];
  const out = faces.map((b) => { const u = bytesToUuid(b); return u === ZERO_UUID_STR ? null : u; });
  while (out.length && out[out.length - 1] === null) out.pop();
  return out;
}

function readFixed(buf, p, intBits, fracBits, signed) {
  const total = intBits + fracBits + (signed ? 1 : 0);
  let raw;
  if (total <= 8) { raw = buf[p]; p += 1; }
  else if (total <= 16) { raw = buf.readUInt16LE(p); p += 2; }
  else { raw = buf.readUInt32LE(p); p += 4; }
  let val = raw / (1 << fracBits);
  if (signed) val -= (1 << intBits);
  return [val, p];
}

// Parse legacy 86-byte particle system block (System 68 + Part 18).
// Also unwraps the modern variable block ([syssize, 68-byte system,
// partsize, 18-byte part + optional glow(2)/blend(2)]) and returns the
// trailing glow/blend fields when present (LL_PART_DATA_GLOW=0x10000 /
// LL_PART_DATA_BLEND=0x20000 in partFlags, see indra/llmessage/llpartdata.cpp).
// Returns an object with friendly fields, or null if CRC==0 / parse fails.
function parseLegacyPsBlock(block) {
  if (block.length !== 86) {
    if (block.length > 86 && block.length >= 4) {
      try {
        const syssize = block.readInt32LE(0);
        if (syssize === 68 && block.length >= 4 + 68 + 4) {
          const partsize = block.readInt32LE(4 + 68);
          const partOff = 4 + 68 + 4;
          if (partsize >= 0 && partsize <= 64 && block.length >= partOff + partsize) {
            return parsePsBlockParts(block.subarray(4, 4 + 68), block.subarray(partOff, partOff + partsize));
          }
          const sysPart = Buffer.concat([block.subarray(4, 4 + 68), block.subarray(4 + 68 + 4, 4 + 68 + 4 + 18)]);
          if (sysPart.length === 86) return parseLegacyPsBlock(sysPart);
        }
      } catch (e) { /* fall through to null */ }
    }
    return null;
  }
  return parsePsBlockParts(block.subarray(0, 68), block.subarray(68, 86));
}

function parsePsBlockParts(sysBytes, partBytes) {
  try {
    const block = sysBytes;
    let p = 0;
    const crc = block.readUInt32LE(p); p += 4;
    if (crc === 0) return null;
    const flags = block.readUInt32LE(p); p += 4;
    const pattern = block[p]; p += 1;
    let maxAge, startAge, innerAngle, outerAngle, burstRate, burstRadius, burstSpeedMin, burstSpeedMax;
    [maxAge, p] = readFixed(block, p, 8, 8, false);
    [startAge, p] = readFixed(block, p, 8, 8, false);
    [innerAngle, p] = readFixed(block, p, 3, 5, false);
    [outerAngle, p] = readFixed(block, p, 3, 5, false);
    [burstRate, p] = readFixed(block, p, 8, 8, false);
    [burstRadius, p] = readFixed(block, p, 8, 8, false);
    [burstSpeedMin, p] = readFixed(block, p, 8, 8, false);
    [burstSpeedMax, p] = readFixed(block, p, 8, 8, false);
    const burstCount = block[p]; p += 1;
    const angVel = [];
    for (let i = 0; i < 3; i++) { let v; [v, p] = readFixed(block, p, 8, 7, true); angVel.push(v); }
    const accel = [];
    for (let i = 0; i < 3; i++) { let v; [v, p] = readFixed(block, p, 8, 7, true); accel.push(v); }
    const partImageId = bytesToUuid(block.subarray(p, p + 16)); p += 16;
    const targetId = bytesToUuid(block.subarray(p, p + 16)); p += 16;
    // Part section lives in its own buffer: continue with a part-local cursor.
    const pb = partBytes;
    let q = 0;
    const partFlags = pb.readUInt32LE(q); q += 4;
    let partMaxAge; [partMaxAge, q] = readFixed(pb, q, 8, 8, false);
    const startColor = [pb[q] / 255.0, pb[q + 1] / 255.0, pb[q + 2] / 255.0, pb[q + 3] / 255.0]; q += 4;
    const endColor = [pb[q] / 255.0, pb[q + 1] / 255.0, pb[q + 2] / 255.0, pb[q + 3] / 255.0]; q += 4;
    let startScaleX, startScaleY, endScaleX, endScaleY;
    [startScaleX, q] = readFixed(pb, q, 3, 5, false);
    [startScaleY, q] = readFixed(pb, q, 3, 5, false);
    [endScaleX, q] = readFixed(pb, q, 3, 5, false);
    [endScaleY, q] = readFixed(pb, q, 3, 5, false);
    let startGlow = 0, endGlow = 0, blendSrc = 7, blendDst = 9;
    if ((partFlags & 0x10000) && pb.length >= q + 2) {
      startGlow = pb[q] / 255.0;
      endGlow = pb[q + 1] / 255.0;
      q += 2;
    }
    if ((partFlags & 0x20000) && pb.length >= q + 2) {
      blendSrc = pb[q];
      blendDst = pb[q + 1];
      q += 2;
    }
    return {
      crc, flags, pattern,
      maxAge, startAge, innerAngle, outerAngle,
      burstRate, burstRadius, burstSpeedMin, burstSpeedMax,
      burstPartCount: burstCount,
      angularVelocity: angVel, accel,
      partImageId: partImageId === ZERO_UUID_STR ? null : partImageId,
      textureId: partImageId === ZERO_UUID_STR ? null : partImageId,
      targetId: targetId === ZERO_UUID_STR ? null : targetId,
      partFlags, partMaxAge, startColor, endColor,
      startScale: [startScaleX, startScaleY],
      endScale: [endScaleX, endScaleY],
      startGlow, endGlow, blendSrc, blendDst,
    };
  } catch (e) {
    return null;
  }
}

// Basic-prim shape hint from raw PathCurve/ProfileCurve bytes, per the real
// constants in indra/llmath/llvolume.h: profile low nibble is CIRCLE=0x00,
// SQUARE=0x01, ISOTRI/EQUALTRI/RIGHTTRI=0x02-0x04, CIRCLE_HALF=0x05; path
// (ignoring the 0x80 flexible flag) is LINE=0x10 for straight-extruded
// prims, CIRCLE/CIRCLE2=0x20/0x21/0x30 for the swept-round shapes
// (sphere/torus/tube/ring), or CIRCLE2=0x40 for cone/pyramid.
function shapeFromPathProfile(pathCurve, profileCurve) {
  const ptype = profileCurve & 0x0F;
  const pathBase = pathCurve & 0x7F;
  if (pathBase === 0x10) {
    if (ptype === 0x00) return 'cylinder';
    if (ptype === 0x02 || ptype === 0x03 || ptype === 0x04) return 'prism';
    if (ptype === 0x05) return 'cylinder_hemi';
    return 'box';
  }
  if (pathBase === 0x20 || pathBase === 0x21 || pathBase === 0x30) {
    if (ptype === 0x00) return 'sphere';
    if (ptype === 0x01) return 'tube';
    if (ptype === 0x02 || ptype === 0x03 || ptype === 0x04) return 'ring';
    if (ptype === 0x05) return 'sphere_hemi';
    return 'sphere';
  }
  if (pathBase === 0x40) {
    if (ptype === 0x00) return 'cone';
    if (ptype === 0x01) return 'pyramid';
    if (ptype === 0x02 || ptype === 0x03 || ptype === 0x04) return 'tetrahedron';
    if (ptype === 0x05) return 'cone_hemi';
    return 'cone';
  }
  return 'box';
}

const PCODE_SHAPE_MAP = {
  1: 'box', 2: 'prism', 3: 'tetrahedron', 4: 'pyramid', 5: 'cylinder', 6: 'cone',
  7: 'sphere', 8: 'torus',
  0x15: 'cylinder_hemi', 0x16: 'cone_hemi', 0x17: 'sphere_hemi', 0x18: 'torus',
  0x5F: 'grass', 0x6F: 'tree', 0x9F: 'rock', 0xFF: 'tree',
};

function shapeFromPcode(pcode) {
  return PCODE_SHAPE_MAP[pcode];
}

// Parse indra NameValue lines: <Name> <Type> <Class> <SendTo> <Data>.
function parseNameValues(nvBlob) {
  if (!nvBlob || nvBlob.length === 0) return {};
  const text = rstripNulls(nvBlob).toString('utf8');
  const res = {};
  for (const line of text.split('\n')) {
    const parts = splitMaxSplit(line, ' ', 4);
    if (parts.length >= 5) res[parts[0]] = parts[4].trim();
  }
  return res;
}

// Avatar objects (unlike generic prims) carry FirstName/LastName in their
// NameValue field -- see the format comment atop
// indra/llmessage/llnamevalue.cpp and getNVPair("FirstName")/("LastName")
// in llvoavatar.cpp. Returns [first, last] (either may be undefined).
function parseAvatarName(nvBlob) {
  const nvs = parseNameValues(nvBlob);
  return [nvs.FirstName, nvs.LastName];
}

function readCstring(b, p) {
  const end = b.indexOf(0, p);
  if (end === -1) return [b.subarray(p), b.length];
  return [b.subarray(p, end), end + 1];
}

// --------------------------------------------------------------------------
// The bridge's per-browser session: XML-RPC login + one UDP circuit
// --------------------------------------------------------------------------
const CAPS_WANTED = ['GetTexture', 'SetDisplayName', 'GetMesh', 'GetMesh2', 'ViewerAsset',
  'ProvisionVoiceAccountRequest', 'VoiceSignalingRequest'];

class Session {
  constructor(ws) {
    this.ws = ws;
    this.sock = null;
    this.seq = 0;
    this.agentId = null;
    this.sessionId = null;
    this.circuitCode = null;
    this.simHost = null;
    this.objects = new Map(); // localId -> object record
    this.keys = 0; // current AgentUpdate control-flag bitmask from browser
    this.yaw = 0.0;
    this.camPos = [128.0, 128.0, 25.0];
    this.alive = false;
    this.getTextureUrl = null;
    this.getMeshUrl = null;
    this.setDisplayNameUrl = null;
    this.provisionVoiceUrl = null; // WebRTC voice (wolfvoice via sim relay)
    this.voiceSignalingUrl = null;
    this.regionHandle = 0; // from AgentMovementComplete; voice needs it for global coords
    this.firstName = null;
    this.lastName = null;
    this.displayName = null; // current display name, if ever changed via set_display_name
  }

  nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  async send(name, body, reliable = false) {
    const pkt = buildPacket(name, this.nextSeq(), body, reliable);
    await new Promise((resolve, reject) => {
      this.sock.send(pkt, (err) => (err ? reject(err) : resolve()));
    });
  }

  async toBrowser(obj) {
    try { await this.ws.send(JSON.stringify(obj)); } catch (e) { /* mirror python's swallow */ }
  }

  // ---------------- login ----------------
  async xmlrpcLogin(loginUri, first, last, passwd, start = 'last') {
    const esc = escapeXml;
    const req = `<?xml version="1.0"?>
<methodCall>
<methodName>login_to_simulator</methodName>
<params><param><value><struct>
<member><name>first</name><value>${esc(first)}</value></member>
<member><name>last</name><value>${esc(last)}</value></member>
<member><name>passwd</name><value>${esc(passwd)}</value></member>
<member><name>start</name><value>${esc(start)}</value></member>
<member><name>channel</name><value>craftstorm-web</value></member>
<member><name>version</name><value>0.1</value></member>
<member><name>platform</name><value>Web</value></member>
<member><name>mac</name><value>00:00:00:00:00:00</value></member>
<member><name>options</name><value><array><data></data></array></value></member>
</struct></value></param></params>
</methodCall>`;
    const { hostname, port, path: reqPath } = resolveRequestTarget(loginUri, '/');
    const resp = await httpRequest({
      hostname, port, path: reqPath, method: 'POST', body: req,
      headers: { 'Content-Type': 'text/xml' }, timeoutMs: 15000,
    });
    return this.parseXmlrpcStruct(resp.data);
  }

  parseXmlrpcStruct(xmlBytes) {
    const root = parseXmlDocument(xmlBytes.toString('utf8'));
    const structEl = findFirst(root, 'struct');
    const result = {};
    if (!structEl) return result;
    for (const member of structEl.children.filter((c) => c.tag === 'member')) {
      const nameEl = member.children.find((c) => c.tag === 'name');
      const valueEl = member.children.find((c) => c.tag === 'value');
      if (nameEl && valueEl) result[nameEl.text.trim()] = this.xmlrpcValue(valueEl);
    }
    return result;
  }

  xmlrpcValue(valueEl) {
    const child = valueEl.children;
    if (!child || child.length === 0) return (valueEl.text || '').trim();
    const tag = child[0].tag;
    if (tag === 'struct') {
      const out = {};
      for (const m of child[0].children.filter((c) => c.tag === 'member')) {
        const nameEl = m.children.find((c) => c.tag === 'name');
        const valEl = m.children.find((c) => c.tag === 'value');
        if (nameEl && valEl) out[nameEl.text.trim()] = this.xmlrpcValue(valEl);
      }
      return out;
    }
    if (tag === 'array') {
      const dataEl = child[0].children.find((c) => c.tag === 'data');
      const values = dataEl ? dataEl.children.filter((c) => c.tag === 'value') : [];
      return values.map((v) => this.xmlrpcValue(v));
    }
    return (child[0].text || '').trim();
  }

  async doLogin(loginUri, first, last, passwd, start = 'last') {
    _log(`login attempt ${first} ${last} @ ${loginUri} (start=${start}) from browser`);
    let result;
    try {
      result = await this.xmlrpcLogin(loginUri, first, last, passwd, start);
    } catch (e) {
      _log(`login failed (xmlrpc) ${first} ${last} @ ${loginUri}: ${e}`);
      await this.toBrowser({ type: 'error', message: `could not reach ${loginUri}: ${e}` });
      return;
    }
    if (result.login !== 'true') {
      _log(`login rejected ${first} ${last}: ${result.message || 'login failed'}`);
      await this.toBrowser({ type: 'error', message: result.message || 'login failed' });
      return;
    }
    _log(`login ok ${result.first_name} ${result.last_name} -> ${result.sim_ip}:${result.sim_port} region ${result.where} agent ${result.agent_id}`);

    this.agentId = result.agent_id;
    this.firstName = result.first_name || first;
    this.lastName = result.last_name || last;
    this.sessionId = result.session_id;
    this.circuitCode = parseInt(result.circuit_code, 10);
    const simIp = result.sim_ip;
    const simPort = parseInt(result.sim_port, 10);
    this.simHost = { address: simIp, port: simPort };

    this.sock = dgram.createSocket('udp4');
    await new Promise((resolve, reject) => {
      this.sock.connect(simPort, simIp, (err) => (err ? reject(err) : resolve()));
    });
    this.sock.on('message', (msg) => this.handlePacket(msg));
    this.sock.on('error', (e) => _log(`udp socket error: ${e}`));

    await this.toBrowser({
      type: 'login_ok',
      firstName: result.first_name || first,
      lastName: result.last_name || last,
      agentId: this.agentId,
      region: result.region_x || '',
      startPos: result.start_location || '',
    });

    lastLoggedInSession = this;

    this.alive = true;
    await this._handshake();
    this._agentUpdateLoop().catch(() => {});

    const seedCap = result.seed_capability;
    if (seedCap) this._negotiateCaps(seedCap).catch((e) => _log(`CAPS negotiation failed: ${e}`));
  }

  async _negotiateCapsOnce(seedCap) {
    const names = CAPS_WANTED.map((n) => `<string>${n}</string>`).join('');
    const body = `<?xml version="1.0" encoding="UTF-8"?><llsd><array>${names}</array></llsd>`;
    const { hostname, port, path: reqPath } = resolveRequestTarget(seedCap);
    const resp = await httpRequest({
      hostname, port, path: reqPath, method: 'POST', body,
      headers: { 'Content-Type': 'application/llsd+xml' }, timeoutMs: 15000,
    });
    if (resp.status !== 200) {
      const retryAfter = resp.headers['retry-after'];
      return { found: null, retryAfter: retryAfter ? parseFloat(retryAfter) : 2.0 };
    }
    const root = parseXmlDocument(resp.data.toString('utf8'));
    const mapEl = findFirst(root, 'map');
    const children = mapEl ? mapEl.children : [];
    const found = {};
    for (let i = 0; i + 1 < children.length; i += 2) {
      if (children[i].tag === 'key' && CAPS_WANTED.includes(children[i].text.trim())) {
        found[children[i].text.trim()] = children[i + 1].text;
      }
    }
    return { found, retryAfter: null };
  }

  async _negotiateCaps(seedCap) {
    for (let attempt = 0; attempt < 6; attempt++) {
      let found, retryAfter;
      try {
        ({ found, retryAfter } = await this._negotiateCapsOnce(seedCap));
      } catch (e) {
        _log(`CAPS negotiation failed: ${e}`);
        return;
      }
      if (found && Object.keys(found).length) {
        this.getTextureUrl = found.GetTexture;
        this.setDisplayNameUrl = found.SetDisplayName;
        this.getMeshUrl = found.GetMesh2 || found.GetMesh || found.ViewerAsset;
        this.provisionVoiceUrl = found.ProvisionVoiceAccountRequest;
        this.voiceSignalingUrl = found.VoiceSignalingRequest;
        _log(`capabilities: GetTexture=${!!this.getTextureUrl} GetMesh=${!!this.getMeshUrl} SetDisplayName=${!!this.setDisplayNameUrl} Voice=${!!(this.provisionVoiceUrl && this.voiceSignalingUrl)}`);
        await this.toBrowser({ type: 'voice_caps', provision: !!this.provisionVoiceUrl, signaling: !!this.voiceSignalingUrl });
        return;
      }
      if (retryAfter === null) {
        _log('CAPS negotiation: sim answered 200 but offered none of the requested capabilities');
        return;
      }
      _log(`CAPS 503 retry after ${retryAfter}s (attempt ${attempt + 1}/6)`);
      await sleep(retryAfter * 1000);
    }
    _log('CAPS negotiation gave up after repeated retries');
  }

  // Mirrors LLViewerDisplayName::set (indra/newview/llviewerdisplayname.cpp):
  // POST {"display_name": [old, new]} to the SetDisplayName capability. The
  // People API wants both values to apply the change; the sim answers this
  // POST with just a status (any real success/failure detail comes back
  // later over the event queue, which this bridge doesn't poll -- not
  // needed for the change to actually take effect for other viewers).
  async _setDisplayNameOnce(capUrl, oldName, newName) {
    const esc = escapeXml;
    const body = '<?xml version="1.0" encoding="UTF-8"?><llsd><map>'
      + '<key>display_name</key><array>'
      + `<string>${esc(oldName)}</string><string>${esc(newName)}</string>`
      + '</array></map></llsd>';
    const { hostname, port, path: reqPath } = resolveRequestTarget(capUrl);
    const resp = await httpRequest({
      hostname, port, path: reqPath, method: 'POST', body,
      headers: { 'Content-Type': 'application/llsd+xml' }, timeoutMs: 15000,
    });
    return resp.status;
  }

  async setDisplayName(newName) {
    if (!this.setDisplayNameUrl) {
      _log(`set_display_name '${newName}' failed: grid has no SetDisplayName capability`);
      await this.toBrowser({ type: 'display_name_result', ok: false, message: "This grid doesn't support display names." });
      return;
    }
    const oldName = this.displayName || `${this.firstName} ${this.lastName}`;
    let status;
    try {
      status = await this._setDisplayNameOnce(this.setDisplayNameUrl, oldName, newName);
    } catch (e) {
      _log(`set_display_name '${newName}' request failed: ${e}`);
      await this.toBrowser({ type: 'display_name_result', ok: false, message: String(e) });
      return;
    }
    const ok = status >= 200 && status < 300;
    _log(`set_display_name '${oldName}' -> '${newName}': HTTP ${status}`);
    if (ok) this.displayName = newName;
    await this.toBrowser({ type: 'display_name_result', ok, message: ok ? '' : `sim returned HTTP ${status}` });
  }

  // Browser -> sim voice capability proxy for WebRTC voice (see bridge.py
  // Session.voice_cap). The browser builds/parses the LLSD-XML; this only
  // carries the bytes. Media flows browser <-> wolfvoice directly.
  async voiceCap(id, cap, body) {
    const urls = {
      ProvisionVoiceAccountRequest: this.provisionVoiceUrl,
      VoiceSignalingRequest: this.voiceSignalingUrl,
    };
    const capUrl = urls[cap];
    if (!capUrl) {
      await this.toBrowser({ type: 'voice_cap_response', id, ok: false, status: 0, message: `grid has no ${cap} capability` });
      return;
    }
    try {
      const { hostname, port, path: reqPath } = resolveRequestTarget(capUrl);
      const resp = await httpRequest({
        hostname, port, path: reqPath, method: 'POST', body: body || '',
        headers: { 'Content-Type': 'application/llsd+xml' }, timeoutMs: 20000,
      });
      const text = (resp.data || Buffer.alloc(0)).toString('utf8');
      const ok = resp.status >= 200 && resp.status < 300;
      _log(`voice_cap ${cap}: HTTP ${resp.status} (${(resp.data || []).length} bytes)`);
      await this.toBrowser({ type: 'voice_cap_response', id, ok, status: resp.status, body: text });
    } catch (e) {
      _log(`voice_cap ${cap} request failed: ${e}`);
      await this.toBrowser({ type: 'voice_cap_response', id, ok: false, status: 0, message: String(e) });
    }
  }

  async _handshake() {
    _log(`handshake UseCircuitCode->${this.simHost.address}:${this.simHost.port} circuit ${this.circuitCode}`);
    let body = Buffer.concat([u32le(this.circuitCode), uuidToBytes(this.sessionId), uuidToBytes(this.agentId)]);
    await this.send('UseCircuitCode', body, true);
    await sleep(200);
    body = Buffer.concat([uuidToBytes(this.agentId), uuidToBytes(this.sessionId), u32le(this.circuitCode)]);
    await this.send('CompleteAgentMovement', body, true);
    _log('handshake CompleteAgentMovement sent');
  }

  // ---------------- outgoing browser -> sim ----------------
  async sendChat(message, channel = 0) {
    _log(`chat out ch=${channel} '${message.slice(0, 80)}' agent ${this.agentId ? this.agentId.slice(0, 8) : '?'}`);
    let body = Buffer.concat([uuidToBytes(this.agentId), uuidToBytes(this.sessionId)]);
    body = Buffer.concat([body, variableField(Buffer.concat([Buffer.from(message, 'utf8'), Buffer.from([0])]), 2)]);
    body = Buffer.concat([body, u8(CHAT_TYPE_NORMAL), i32le(channel)]);
    await this.send('ChatFromViewer', body, true);
  }

  async sendAgentUpdate() {
    const yaw = this.yaw;
    // body-rotation quaternion around Z axis, packed as (x,y,z) like the wire format
    const qz = Math.sin(yaw / 2.0);
    const bodyRot = f32le3(0.0, 0.0, qz); // w implied by unpackFromVector3 on sim side
    const headRot = bodyRot;
    const camAtX = Math.sin(yaw), camAtY = Math.cos(yaw);
    let body = Buffer.concat([uuidToBytes(this.agentId), uuidToBytes(this.sessionId)]);
    body = Buffer.concat([body, bodyRot, headRot, u8(0)]); // State
    const [cx, cy, cz] = this.camPos || [0.0, 0.0, 0.0];
    body = Buffer.concat([
      body,
      f32le3(cx, cy, cz), // CameraCenter
      f32le3(camAtX, camAtY, 0.0), // CameraAtAxis
      f32le3(camAtY, -camAtX, 0.0), // CameraLeftAxis
      f32le3(0.0, 0.0, 1.0), // CameraUpAxis
      // Feeds ScenePresence.DrawDistance, which gates ObjectsCullingByDistance
      // (off by default, but not guaranteed) -- keep it well past the
      // client's own fog/render distance so a region with culling enabled
      // doesn't silently shrink the world to less than what's on screen.
      f32le(512.0), // Far
      u32le(this.keys), // ControlFlags
      u8(0), // Flags
    ]);
    await this.send('AgentUpdate', body, false);
  }

  async _agentUpdateLoop() {
    while (this.alive) {
      try { await this.sendAgentUpdate(); } catch (e) { /* ignore, keep looping */ }
      await sleep(100);
    }
  }

  async sendTouch(localId) {
    _log(`touch localId=${localId} agent ${this.agentId ? this.agentId.slice(0, 8) : '?'}`);
    const agent = Buffer.concat([uuidToBytes(this.agentId), uuidToBytes(this.sessionId)]);
    const grabBody = Buffer.concat([agent, u32le(localId), f32le3(0, 0, 0), u8(0)]); // 0 SurfaceInfo blocks
    await this.send('ObjectGrab', grabBody, true);
    await sleep(150);
    const degrabBody = Buffer.concat([agent, u32le(localId), u8(0)]);
    await this.send('ObjectDeGrab', degrabBody, true);
    _log(`touch done localId=${localId}`);
  }

  async sendSit(targetFullId) {
    _log(`sit request target ${targetFullId}`);
    const agent = Buffer.concat([uuidToBytes(this.agentId), uuidToBytes(this.sessionId)]);
    const body = Buffer.concat([agent, uuidToBytes(targetFullId), f32le3(0, 0, 0)]);
    await this.send('AgentRequestSit', body, true);
    await sleep(100);
    await this.send('AgentSit', agent, true);
    _log('sit AgentSit sent');
  }

  async sendStand() {
    _log(`stand agent ${this.agentId ? this.agentId.slice(0, 8) : '?'}`);
    this.keys |= CTRL_STAND_UP;
    await this.sendAgentUpdate();
    this.keys &= ~CTRL_STAND_UP;
  }

  async sendRequestObjectProperties(targetFullId) {
    _log(`request object properties ${targetFullId}`);
    if (!this.alive || !this.agentId || !this.sock) return;
    const agent = Buffer.concat([uuidToBytes(this.agentId), uuidToBytes(this.sessionId)]);
    const body = Buffer.concat([agent, u32le(0), uuidToBytes(targetFullId)]);
    await this.send('RequestObjectPropertiesFamily', body, false);
  }

  async logout() {
    _log(`logout agent ${this.agentId ? this.agentId.slice(0, 8) : '?'} alive=${this.alive}`);
    this.alive = false;
    if (this.agentId && this.sock) {
      const body = Buffer.concat([uuidToBytes(this.agentId), uuidToBytes(this.sessionId)]);
      try { await this.send('LogoutRequest', body, true); } catch (e) { /* ignore */ }
    }
    if (this.sock) {
      try { this.sock.close(); } catch (e) { /* ignore */ }
      this.sock = null;
    }
  }

  // ---------------- incoming sim -> browser ----------------
  handlePacket(rawIn) {
    let raw = rawIn;
    if (raw.length < 6) return;
    if (raw[0] & FLAG_ACK) {
      // Appended acks trail the packet as [U32 id]*n + [U8 n], stripped
      // before zero-decoding (see LLMessageSystem::checkMessages).
      const n = raw[raw.length - 1];
      const trimmed = raw.length - 1 - n * 4;
      if (trimmed < 6) return;
      raw = raw.subarray(0, trimmed);
    }
    let name = null;
    try {
      const data = zeroDecode(raw);
      const bodyFlags = data[0];
      let pos = 6 + data[5]; // extra-header bytes, if any, precede the msgnum
      let freq, num;
      if (data[pos] !== 0xFF) { freq = FREQ_HIGH; num = data[pos]; pos += 1; }
      else if (data[pos + 1] !== 0xFF) { freq = FREQ_MEDIUM; num = data[pos + 1]; pos += 2; }
      else { num = data.readUInt16BE(pos + 2); freq = FREQ_LOW; pos += 4; }
      name = NUM_TO_NAME.get(`${freq}:${num}`);

      if (bodyFlags & FLAG_RELIABLE) {
        const seq = data.readUInt32BE(1);
        this._ack(seq).catch(() => {});
      }

      if (name === 'StartPingCheck') {
        const pingId = data[pos];
        this.send('CompletePingCheck', Buffer.from([pingId])).catch(() => {});
      } else if (name === 'ChatFromSimulator') {
        this._handleChat(data, pos);
      } else if (name === 'ObjectUpdateCompressed') {
        this._handleObjectUpdateCompressed(data, pos);
      } else if (name === 'ImprovedTerseObjectUpdate') {
        this._handleTerseUpdate(data, pos);
      } else if (name === 'ObjectUpdate') {
        this._handleObjectUpdateFull(data, pos);
      } else if (name === 'KillObject') {
        this._handleKillObject(data, pos);
      } else if (name === 'AgentMovementComplete') {
        this._handleMovementComplete(data, pos);
      } else if (name === 'RegionHandshake') {
        this._handleRegionHandshake(data, pos);
      } else if (name === 'AvatarAppearance') {
        this._handleAvatarAppearance(data, pos);
      } else if (name === 'LayerData') {
        this._handleLayerData(data, pos);
      } else if (name === 'ObjectPropertiesFamily') {
        this._handleObjectPropertiesFamily(data, pos);
      } else if (name === 'ObjectProperties') {
        this._handleObjectProperties(data, pos);
      }
    } catch (e) {
      console.log(`[bridge] parse error in ${name}: ${(e && e.stack) || e}`);
    }
  }

  async _ack(seq) {
    try { await this.send('PacketAck', Buffer.concat([u8(1), u32le(seq)])); } catch (e) { /* ignore */ }
  }

  _readVariable(data, pos, prefixBytes) {
    let n;
    if (prefixBytes === 1) { n = data[pos]; pos += 1; }
    else { n = data.readUInt16LE(pos); pos += 2; }
    const val = data.subarray(pos, pos + n);
    return [val, pos + n];
  }

  _handleChat(data, pos) {
    let fromName; [fromName, pos] = this._readVariable(data, pos, 1);
    const sourceId = bytesToUuid(data.subarray(pos, pos + 16)); pos += 16;
    pos += 16; // OwnerID
    pos += 1; // SourceType
    pos += 1; // ChatType
    pos += 1; // Audible
    pos += 12; // Position (vec3)
    let message; [message, pos] = this._readVariable(data, pos, 2);
    const fname = rstripNulls(fromName).toString('utf8');
    const mtxt = rstripNulls(message).toString('utf8');
    _log(`chat in from=${fname} src=${sourceId.slice(0, 8)} msg='${mtxt.slice(0, 120)}'`);
    this.toBrowser({ type: 'chat', from: fname, sourceId, message: mtxt });
  }

  _handleMovementComplete(data, pos) {
    pos += 16 + 16; // AgentID, SessionID
    const x = data.readFloatLE(pos), y = data.readFloatLE(pos + 4), z = data.readFloatLE(pos + 8);
    // Position(12) + LookAt(12) then RegionHandle -- voice positions are global
    // metres (region origin + local), so the browser needs the handle too.
    this.regionHandle = Number(data.readBigUInt64LE(pos + 24));
    _log(`movement complete pos=(${x.toFixed(1)},${y.toFixed(1)},${z.toFixed(1)}) handle=${this.regionHandle}`);
    this.camPos = [x, y, z];
    this.toBrowser({ type: 'self_pos', pos: [x, y, z] });
    this.toBrowser({ type: 'region_handle', handle: this.regionHandle });
  }

  _handleLayerData(data, pos) {
    const layerType = data[pos]; pos += 1;
    let blob; [blob, pos] = this._readVariable(data, pos, 2);
    if (layerType !== LAND_LAYER_CODE && layerType !== AURORA_LAND_LAYER_CODE) return; // wind/cloud/water: skip
    const bLarge = layerType === AURORA_LAND_LAYER_CODE;
    const reader = new BitReader(blob);
    reader.readField(16); // group stride -- unused, we lay out our own grid
    const patchSize = reader.readField(8);
    reader.readField(8); // group layer_type -- redundant with LayerID.Type
    if (patchSize !== 16 && patchSize !== 32) {
      _log(`terrain: unsupported patch_size ${patchSize}, skipping`);
      return;
    }
    const [decopy, dequant, icos] = getPatchTables(patchSize);
    let nPatches = 0;
    for (;;) {
      const ph = decodePatchHeader(reader, bLarge);
      if (ph === null) break;
      const coeffs = decodePatchCoeffs(reader, patchSize, ph.wbits);
      const block = idctPatch(coeffs, patchSize, decopy, dequant, icos);
      const heights = finalizeHeights(block, ph);
      nPatches += 1;
      this.toBrowser({ type: 'terrain_patch', pi: ph.pi, pj: ph.pj, size: patchSize, heights });
    }
    if (nPatches) _log(`terrain: decoded ${nPatches} patch(es), size=${patchSize}`);
  }

  _handleRegionHandshake(data, pos) {
    pos += 4; // RegionFlags
    pos += 1; // SimAccess
    let simName; [simName, pos] = this._readVariable(data, pos, 1);
    pos += 16; // SimOwner
    pos += 1; // IsEstateManager (BOOL, 1 byte)
    const waterHeight = data.readFloatLE(pos); pos += 4;
    const sname = rstripNulls(simName).toString('utf8');
    _log(`region handshake sim='${sname}' water=${waterHeight.toFixed(1)}`);
    // Ground-texture tail: BillableFactor + CacheID, then TerrainDetail0-3,
    // TerrainStartHeight and TerrainHeightRange (LLViewerRegion::
    // unpackRegionHandshake). A zero slot keeps the matching bundled default,
    // same as the viewer's own per-slot fallback -- including all four at
    // once, which now resolve locally (see TERRAIN_DETAIL_LOCAL_FILES).
    // Too short (old/nonstandard sim): region goes out with water only.
    const regionMsg = { type: 'region', simName: sname, waterHeight };
    try {
      let p = pos + 4 + 16;
      const detailIds = [];
      for (let i = 0; i < 4; i++) {
        detailIds.push(bytesToUuid(data.subarray(p, p + 16))); p += 16;
      }
      const startHeight = [0, 1, 2, 3].map((k) => data.readFloatLE(p + k * 4)); p += 16;
      const heightRange = [0, 1, 2, 3].map((k) => data.readFloatLE(p + k * 4)); p += 16;
      regionMsg.terrain = {
        textureIds: detailIds.map((d, i) => (d === ZERO_UUID_STR ? DEFAULT_TERRAIN_TEXTURE_IDS[i] : d)),
        startHeight,   // [SW, SE, NW, NE]
        heightRange,   // [SW, SE, NW, NE]
      };
    } catch (e) { /* truncated tail: water-only region message */ }
    this.toBrowser(regionMsg);
    const agent = Buffer.concat([uuidToBytes(this.agentId), uuidToBytes(this.sessionId)]);
    this.send('RegionHandshakeReply', Buffer.concat([agent, u32le(0)]), true).catch(() => {});

    // Send AgentThrottle so the simulator allocates bandwidth to the Land/terrain queue
    const agentBytes = Buffer.concat([agent, u32le(this.circuitCode)]);
    const gen = u32le(0);
    // 7 floats in BPS: Resend, Land, Wind, Cloud, Task, Texture, Asset
    const throttles = Buffer.concat([150000.0, 150000.0, 20000.0, 20000.0, 400000.0, 400000.0, 200000.0].map(f32le));
    const throttleBlock = Buffer.concat([gen, u8(throttles.length), throttles]);
    this.send('AgentThrottle', Buffer.concat([agentBytes, throttleBlock]), true).catch(() => {});
  }

  _handleAvatarAppearance(data, pos) {
    const avatarId = bytesToUuid(data.subarray(pos, pos + 16)); pos += 16;
    pos += 1; // IsTrial (BOOL)
    let teBlob; [teBlob, pos] = this._readVariable(data, pos, 2);
    const faces = unpackTeUuidField(teBlob, TEX_FACE_COUNT);
    if (faces === null) return;
    const faceUuid = (idx) => { const u = bytesToUuid(faces[idx]); return u === ZERO_UUID_STR ? null : u; };
    this.toBrowser({
      type: 'avatar_tex',
      avatarId,
      isSelf: avatarId === this.agentId,
      head: faceUuid(TEX_HEAD_BAKED),
      upper: faceUuid(TEX_UPPER_BAKED),
      lower: faceUuid(TEX_LOWER_BAKED),
    });
    _log(`avatar tex ${avatarId.slice(0, 8)} isSelf=${avatarId === this.agentId} head=${faceUuid(TEX_HEAD_BAKED)}`);
  }

  _handleObjectPropertiesFamily(data, pos) {
    try {
      pos += 4; // RequestFlags
      const objectId = bytesToUuid(data.subarray(pos, pos + 16)); pos += 16;
      pos += 16; // OwnerID
      pos += 16; // GroupID
      pos += 20; // BaseMask, OwnerMask, GroupMask, EveryoneMask, NextOwnerMask
      pos += 4; // OwnershipCost
      pos += 1; // SaleType
      pos += 4; // SalePrice
      pos += 4; // Category
      pos += 16; // LastOwnerID
      let nameRaw, descRaw;
      [nameRaw, pos] = this._readVariable(data, pos, 1);
      [descRaw, pos] = this._readVariable(data, pos, 1);
      const name = rstripNulls(nameRaw).toString('utf8').trim();
      const desc = rstripNulls(descRaw).toString('utf8').trim();
      this.toBrowser({ type: 'object_properties', fullId: objectId, name, desc });
    } catch (e) {
      _log(`Error handling ObjectPropertiesFamily: ${e}`);
    }
  }

  _handleObjectProperties(data, pos) {
    try {
      const numObjects = data[pos]; pos += 1;
      for (let k = 0; k < numObjects; k++) {
        const objectId = bytesToUuid(data.subarray(pos, pos + 16)); pos += 16;
        pos += 16; // CreatorID
        pos += 16; // OwnerID
        pos += 16; // GroupID
        pos += 8; // CreationDate
        pos += 20; // BaseMask, OwnerMask, GroupMask, EveryoneMask, NextOwnerMask
        pos += 1 + 4 + 4; // AggregatePerms, AggregatePermTextures, AggregatePermTexturesOwner
        pos += 1; // OwnershipCost
        pos += 1 + 4 + 4; // SaleType, SalePrice, Category
        pos += 16; // LastOwnerID
        let nameRaw, descRaw, touchRaw, sitRaw;
        [nameRaw, pos] = this._readVariable(data, pos, 1);
        [descRaw, pos] = this._readVariable(data, pos, 1);
        [touchRaw, pos] = this._readVariable(data, pos, 1);
        [sitRaw, pos] = this._readVariable(data, pos, 1);
        const name = rstripNulls(nameRaw).toString('utf8').trim();
        const desc = rstripNulls(descRaw).toString('utf8').trim();
        const touchName = rstripNulls(touchRaw).toString('utf8').trim();
        const sitName = rstripNulls(sitRaw).toString('utf8').trim();
        this.toBrowser({ type: 'object_properties', fullId: objectId, name, desc, touchName, sitName });
      }
    } catch (e) {
      _log(`Error handling ObjectProperties: ${e}`);
    }
  }

  _handleObjectUpdateCompressed(data, pos) {
    pos += 8 + 2; // RegionHandle(U64) + TimeDilation(U16)
    const numObjects = data[pos]; pos += 1;
    _log(`ObjectUpdateCompressed ${numObjects} objs`);
    for (let k = 0; k < numObjects; k++) {
      pos += 4; // UpdateFlags (unused)
      let blob; [blob, pos] = this._readVariable(data, pos, 2);
      let obj;
      try {
        obj = this._parseCompressedBlob(blob);
      } catch (e) {
        _log(`compressed parse error: ${e}`);
        continue;
      }
      if (obj) {
        this.objects.set(obj.localId, obj);
        this.toBrowser(Object.assign({ type: 'object' }, obj));
      }
    }
  }

  // Parse one 100+-byte record from an ObjectUpdateCompressed message.
  // Unpacks flags, scale, pos, rot, then delegates trailing variable blocks
  // to _extractCompressedExtras for TE/particle/parent data.
  _parseCompressedBlob(b) {
    if (b.length < 56) return null;
    let p = 0;
    p += 4; // update_flags
    const fullId = bytesToUuid(b.subarray(p, p + 16)); p += 16;
    const localId = b.readUInt32LE(p); p += 4;
    const pcode = b[p]; p += 1;
    p += 1; // pos_mode
    const posRaw = [b.readFloatLE(p), b.readFloatLE(p + 4), b.readFloatLE(p + 8)]; p += 12;
    p += 12; // velocity
    const rotRaw = [b.readFloatLE(p), b.readFloatLE(p + 4), b.readFloatLE(p + 8)]; p += 12;
    const rot = quatFromVec3(rotRaw[0], rotRaw[1], rotRaw[2]);
    const scaleRaw = [b.readFloatLE(p), b.readFloatLE(p + 4), b.readFloatLE(p + 8)]; p += 12;
    // Default shape from pcode
    const shape0 = shapeFromPcode(pcode);
    const obj = {
      fullId, localId, pcode,
      scale: scaleRaw, pos: posRaw, rot,
      isAvatar: pcode === PCODE_AVATAR,
      isSelf: fullId === this.agentId,
      shape: shape0,
    };
    try {
      const extras = this._extractCompressedExtras(b, p);
      obj.parentId = extras.parentId !== undefined ? extras.parentId : 0;
      obj.textureId = extras.textureId !== undefined ? extras.textureId : null;
      obj.textureIds = extras.textureIds || [];
      if (extras.particle) obj.particle = extras.particle;
      if (extras.sculptId) {
        obj.sculptId = extras.sculptId;
        obj.sculptType = extras.sculptType;
        obj.sculptFlags = extras.sculptFlags;
      }
      if (extras.light) obj.light = extras.light;
      if (extras.flexible) obj.flexible = extras.flexible;
      if (extras.isMesh) obj.isMesh = extras.isMesh;
      if (extras.volumeParams) obj.volumeParams = extras.volumeParams;
      // propagate shape hint if present
      if (extras.shape) obj.shape = extras.shape;
      else if (shape0) obj.shape = shape0;
      if (extras.firstName || extras.lastName) {
        obj.firstName = extras.firstName;
        obj.lastName = extras.lastName;
      }
      if (extras.name) obj.name = extras.name;
      if (extras.title) obj.title = extras.title;
      if (extras.text) obj.text = extras.text;
    } catch (e) {
      obj.textureId = null;
      obj.textureIds = [];
    }
    return obj;
  }

  // Returns an object with parentId, textureId, textureIds, particle,
  // shape, sculptId, light, flex, name, title, text.
  _extractCompressedExtras(b, pStart) {
    let p = pStart;
    try {
      if (p + 4 > b.length) return { parentId: 0, textureId: null, textureIds: [], particle: null, shape: null };
      p += 4; // SpecialCode (flags bitfield)
      const flags = b.readUInt32LE(p - 4);
      if (p + 16 > b.length) return { parentId: 0, textureId: null, textureIds: [], particle: null, shape: null };
      p += 16; // Owner UUID
      let parentId = 0;
      const failP = (extra) => Object.assign({ parentId, textureId: null, textureIds: [], particle: null, shape: null }, extra);
      if (flags & 0x80) {
        if (p + 12 > b.length) return failP();
        p += 12; // Omega (vec3)
      }
      if (flags & 0x20) {
        if (p + 4 > b.length) return failP();
        parentId = b.readUInt32LE(p);
        p += 4; // ParentID
      }
      const isTree = !!(flags & 0x2);
      if (flags & 0x2) {
        if (p + 1 > b.length) return failP({ shape: 'tree' });
        p += 1; // TreeData
      } else if (flags & 0x1) {
        if (p + 8 > b.length) return failP();
        p += 4; // redundant ScratchPadSize field on the wire
        const n = b.readUInt32LE(p); p += 4;
        if (p + n > b.length) return failP();
        p += n;
      }
      let text = null;
      if (flags & 0x4) {
        try {
          let textRaw; [textRaw, p] = readCstring(b, p); // hover Text
          const tStr = textRaw.toString('utf8').trim();
          if (tStr) text = tStr;
        } catch (e) {
          return failP();
        }
        if (p + 4 > b.length) return failP();
        p += 4; // Color4U
      }
      if (flags & 0x200) {
        try {
          [, p] = readCstring(b, p); // MediaURL
        } catch (e) {
          return failP();
        }
      }
      let particle = null;
      if (flags & 0x8) {
        // legacy particle system block (fixed 86 bytes)
        if (p + 86 <= b.length) {
          try { particle = parseLegacyPsBlock(b.subarray(p, p + 86)); } catch (e) { particle = null; }
          p += 86;
        } else {
          p = b.length; // truncated particle block -- skip what we can
        }
      }
      let shape = isTree ? 'tree' : null;
      let sculptId = null, sculptType = 0, sculptFlags = 0, isMesh = false, light = null, flexible = null;
      if (p >= b.length) return { parentId, textureId: null, textureIds: [], particle, shape, text };
      const numParams = b[p]; p += 1;
      for (let i = 0; i < numParams; i++) {
        if (p + 6 > b.length) break;
        const paramType = b.readUInt16LE(p); p += 2;
        const n = b.readUInt32LE(p); p += 4;
        if (p + n > b.length) break;
        try {
          if (paramType === 0x30 && n >= 17) { // PARAMS_SCULPT: 16 bytes UUID + 1 byte type
            sculptId = bytesToUuid(b.subarray(p, p + 16));
            sculptType = b[p + 16] & 0x07;
            sculptFlags = b[p + 16] & 0xF8;
            if (sculptType === 5 || sculptType === 6) { shape = 'mesh'; isMesh = true; } // MESH / GLTF
            else if (sculptId && sculptId !== ZERO_UUID_STR) shape = 'sculpt';
            else if (sculptType === 4) shape = 'cylinder';
            else if (sculptType === 2) shape = 'torus';
            else if (sculptType === 3) shape = 'prism';
            else if (sculptType === 1) shape = 'sphere';
          } else if (paramType === 0x20 && n >= 16) { // PARAMS_LIGHT
            const lr = b[p], lg = b[p + 1], lb = b[p + 2];
            const lrad = b.readFloatLE(p + 4), lcut = b.readFloatLE(p + 8), lfall = b.readFloatLE(p + 12);
            light = { color: [lr / 255.0, lg / 255.0, lb / 255.0], radius: lrad, cutoff: lcut, falloff: lfall };
          } else if (paramType === 0x10 && n >= 4) { // PARAMS_FLEXIBLE
            const ftens = (b[p] & 0x7F) / 10.0;
            const fdrag = (b[p + 1] & 0x7F) / 10.0;
            const fgrav = b[p + 2] / 10.0 - 10.0;
            const fwind = b[p + 3] / 10.0;
            flexible = { tension: ftens, drag: fdrag, gravity: fgrav, wind: fwind };
          } else if (paramType === 0x53 || paramType === 0x60 || paramType === 0x70) { // PARAMS_MESH / PARAMS_EXTENDED_MESH
            shape = 'mesh'; isMesh = true;
          }
        } catch (e) { /* skip malformed param */ }
        p += n;
      }
      if (flags & 0x10) {
        if (p + 25 > b.length) return { parentId, textureId: null, textureIds: [], particle, shape, text };
        p += 16 + 4 + 1 + 4; // SoundUUID, Gain, SoundFlags, SoundRadius
      }
      let firstName = null, lastName = null, objName = null, objTitle = null;
      if (flags & 0x100) {
        try {
          let nv; [nv, p] = readCstring(b, p); // NameValue
          const nvs = parseNameValues(nv);
          firstName = nvs.FirstName || null;
          lastName = nvs.LastName || null;
          objName = nvs.AttachName || nvs.Name || null;
          objTitle = nvs.Title || null;
        } catch (e) {
          return { parentId, textureId: null, textureIds: [], particle, shape, text };
        }
      }
      let volumeParams = null;
      if (p + 23 <= b.length) {
        const pathCurve = b[p], profileCurve = b[p + 16];
        if (shape === null) shape = shapeFromPathProfile(pathCurve, profileCurve);
        const pBeg = b.readUInt16LE(p + 1) * 0.00002;
        const pEnd = b.readUInt16LE(p + 3) * 0.00002;
        const pScaleX = b[p + 5] * 0.01;
        const pScaleY = b[p + 6] * 0.01;
        const pTwist = b.readInt8(p + 9);
        const profBeg = b.readUInt16LE(p + 17) * 0.00002;
        const profEnd = b.readUInt16LE(p + 19) * 0.00002;
        const profHollow = b.readUInt16LE(p + 21) * 0.00002;
        volumeParams = {
          pathCurve, profileCurve,
          pathBegin: pBeg, pathEnd: pEnd,
          pathScaleX: pScaleX, pathScaleY: pScaleY,
          pathTwist: pTwist,
          profileBegin: profBeg, profileEnd: profEnd,
          profileHollow: profHollow,
        };
        p += 23;
      } else {
        return { parentId, textureId: null, textureIds: [], particle, shape, text };
      }
      if (p + 4 > b.length) return { parentId, textureId: null, textureIds: [], particle, shape, text };
      const teLen = b.readUInt32LE(p); p += 4;
      if (teLen < 16 || p + teLen > b.length) return { parentId, textureId: null, textureIds: [], particle, shape, text };
      const textureBlob = b.subarray(p, p + teLen);
      const textureIds = extractTextureIds(textureBlob, 32);
      let textureId = teLen >= 16 ? bytesToUuid(textureBlob.subarray(0, 16)) : null;
      if (textureId === ZERO_UUID_STR) textureId = textureIds.length ? textureIds[0] : null;
      return {
        parentId, textureId, textureIds,
        particle, shape,
        sculptId, sculptType, sculptFlags,
        isMesh, light, flexible, volumeParams,
        firstName, lastName, name: objName, title: objTitle, text,
      };
    } catch (e) {
      console.log(`[bridge] _extractCompressedExtras truncated: ${e}`);
      return { parentId: 0, textureId: null, textureIds: [], particle: null, shape: null };
    }
  }

  _handleObjectUpdateFull(data, pos) {
    pos += 8 + 2;
    const numObjects = data[pos]; pos += 1;
    _log(`ObjectUpdate full ${numObjects} objs`);
    for (let k = 0; k < numObjects; k++) {
      const localId = data.readUInt32LE(pos); pos += 4;
      pos += 1; // State
      const fullId = bytesToUuid(data.subarray(pos, pos + 16)); pos += 16;
      pos += 4; // CRC
      const pcode = data[pos]; pos += 1;
      pos += 1; // Material
      pos += 1; // ClickAction
      const scale = [data.readFloatLE(pos), data.readFloatLE(pos + 4), data.readFloatLE(pos + 8)]; pos += 12;
      let objdata; [objdata, pos] = this._readVariable(data, pos, 1);
      const parentId = data.readUInt32LE(pos); pos += 4; // ParentID
      pos += 4; // UpdateFlags
      const pathCurve = data[pos]; const profileCurve = data[pos + 1];
      let shape = shapeFromPcode(pcode) || shapeFromPathProfile(pathCurve, profileCurve);
      const pBeg = data.readUInt16LE(pos + 2) * 0.00002;
      const pEnd = data.readUInt16LE(pos + 4) * 0.00002;
      const pScaleX = data[pos + 6] * 0.01;
      const pScaleY = data[pos + 7] * 0.01;
      const profBeg = data.readUInt16LE(pos + 17) * 0.00002;
      const profEnd = data.readUInt16LE(pos + 19) * 0.00002;
      const profHollow = data.readUInt16LE(pos + 21) * 0.00002;
      const volumeParams = {
        pathCurve, profileCurve,
        pathBegin: pBeg, pathEnd: pEnd,
        pathScaleX: pScaleX, pathScaleY: pScaleY,
        profileBegin: profBeg, profileEnd: profEnd,
        profileHollow: profHollow,
      };
      pos += 2 + 4 + 4 + 7 + 6;
      let te, ta, nv, dd, tx;
      [te, pos] = this._readVariable(data, pos, 2); // TextureEntry
      [ta, pos] = this._readVariable(data, pos, 1); // TextureAnim
      [nv, pos] = this._readVariable(data, pos, 2); // NameValue
      [dd, pos] = this._readVariable(data, pos, 2); // Data
      [tx, pos] = this._readVariable(data, pos, 1); // Text
      pos += 4; // TextColor
      let mu, ps, ep;
      [mu, pos] = this._readVariable(data, pos, 1); // MediaURL
      [ps, pos] = this._readVariable(data, pos, 1); // PSBlock
      [ep, pos] = this._readVariable(data, pos, 1); // ExtraParams
      let sculptId = null, sculptType = 0, sculptFlags = 0, isMesh = false, light = null, flexible = null;
      if (ep && ep.length) {
        try {
          let epP = 1;
          const epCount = ep[0];
          for (let i = 0; i < epCount; i++) {
            if (epP + 6 > ep.length) break;
            const ptype = ep.readUInt16LE(epP); epP += 2;
            const sz = ep.readUInt32LE(epP); epP += 4;
            if (ptype === 0x30 && sz >= 17) {
              sculptId = bytesToUuid(ep.subarray(epP, epP + 16));
              sculptType = ep[epP + 16] & 0x07;
              sculptFlags = ep[epP + 16] & 0xF8;
              if (sculptType === 5 || sculptType === 6) { shape = 'mesh'; isMesh = true; }
              else if (sculptId && sculptId !== ZERO_UUID_STR) shape = 'sculpt';
              else if (sculptType === 4) shape = 'cylinder';
              else if (sculptType === 2) shape = 'torus';
              else if (sculptType === 3) shape = 'prism';
              else if (sculptType === 1) shape = 'sphere';
            } else if (ptype === 0x20 && sz >= 16) {
              const lr = ep[epP], lg = ep[epP + 1], lb = ep[epP + 2];
              const lrad = ep.readFloatLE(epP + 4), lcut = ep.readFloatLE(epP + 8), lfall = ep.readFloatLE(epP + 12);
              light = { color: [lr / 255.0, lg / 255.0, lb / 255.0], radius: lrad, cutoff: lcut, falloff: lfall };
            } else if (ptype === 0x10 && sz >= 4) {
              const ftens = (ep[epP] & 0x7F) / 10.0;
              const fdrag = (ep[epP + 1] & 0x7F) / 10.0;
              const fgrav = ep[epP + 2] / 10.0 - 10.0;
              const fwind = ep[epP + 3] / 10.0;
              flexible = { tension: ftens, drag: fdrag, gravity: fgrav, wind: fwind };
            } else if (ptype === 0x53 || ptype === 0x60 || ptype === 0x70) {
              shape = 'mesh'; isMesh = true;
            }
            epP += sz;
          }
        } catch (e) { /* ignore malformed ExtraParams */ }
      }
      pos += 16 + 16 + 4 + 1 + 4; // Sound, OwnerID, Gain, Flags, Radius
      pos += 1 + 12 + 12; // JointType, JointPivot, JointAxisOrAnchor
      let position = [0, 0, 0], rot = [0, 0, 0, 1];
      const n = objdata.length;
      if (n === 60 || n === 76) {
        const off = n === 76 ? 16 : 0;
        position = [objdata.readFloatLE(off), objdata.readFloatLE(off + 4), objdata.readFloatLE(off + 8)];
        const rv = [objdata.readFloatLE(off + 36), objdata.readFloatLE(off + 40), objdata.readFloatLE(off + 44)];
        rot = quatFromVec3(rv[0], rv[1], rv[2]);
      }
      let particle = null;
      if (ps.length >= 86) {
        try { particle = parseLegacyPsBlock(ps); } catch (e) { /* ignore */ }
      }
      let textureIds = te && te.length ? extractTextureIds(te, 32) : [];
      let textureId = te.length >= 16 ? bytesToUuid(te.subarray(0, 16)) : null;
      if (textureId === ZERO_UUID_STR) textureId = textureIds.length ? textureIds[0] : null;
      const obj = {
        fullId, localId, pcode,
        scale, pos: position, rot,
        isAvatar: pcode === PCODE_AVATAR,
        isSelf: fullId === this.agentId,
        parentId, shape,
        textureId, textureIds,
        particle,
        sculptId, sculptType, sculptFlags,
        isMesh, light, flexible, volumeParams,
      };
      if (tx.length > 0) {
        const txt = rstripNulls(tx).toString('utf8').trim();
        if (txt) obj.text = txt;
      }
      if (nv.length > 0) {
        const nvs = parseNameValues(nv);
        if (obj.isAvatar) {
          const first = nvs.FirstName, last = nvs.LastName;
          if (first || last) { obj.firstName = first; obj.lastName = last; }
        } else {
          if (nvs.Title) obj.title = nvs.Title;
          if (nvs.AttachName) obj.name = nvs.AttachName;
          else if (nvs.Name) obj.name = nvs.Name;
        }
      } else if (obj.isAvatar) {
        const [first, last] = parseAvatarName(nv);
        if (first || last) { obj.firstName = first; obj.lastName = last; }
      }
      // Avatars (and any object new/edited within the last 5min, or
      // physical/attached/mesh) arrive here rather than over
      // ObjectUpdateCompressed -- see SceneObjectGroup.IsViewerCachable
      // on the sim side -- so this is the common case for anything
      // actively in view, not a rare fallback.
      if (!obj.isAvatar && te.length >= 16) {
        obj.textureId = bytesToUuid(te.subarray(0, 16));
        obj.textureIds = extractTextureIds(te, 32);
      }
      // particle system in PSBlock variable (full buffer: the parser unwraps
      // modern size headers and keeps trailing glow/blend bytes)
      if (ps.length > 0) {
        let particle2 = parseLegacyPsBlock(ps);
        if (particle2 === null && ps.length >= 86) particle2 = parseLegacyPsBlock(ps.subarray(0, 86));
        if (particle2 === null && ps.length > 0) particle2 = { hasParticles: true, rawLen: ps.length };
        if (particle2) obj.particle = particle2;
      }
      this.objects.set(localId, obj);
      this.toBrowser(Object.assign({ type: 'object' }, obj));
    }
  }

  _handleTerseUpdate(data, pos) {
    pos += 8 + 2;
    const numObjects = data[pos]; pos += 1;
    for (let k = 0; k < numObjects; k++) {
      let blob, te;
      [blob, pos] = this._readVariable(data, pos, 1);
      [te, pos] = this._readVariable(data, pos, 2); // TextureEntry (unused)
      let localId, position, rot;
      try {
        let p = 0;
        localId = blob.readUInt32LE(p); p += 4;
        p += 1; // State
        const agentFlag = blob[p]; p += 1;
        if (agentFlag) p += 16; // collision plane vec4
        position = [blob.readFloatLE(p), blob.readFloatLE(p + 4), blob.readFloatLE(p + 8)]; p += 12;
        p += 6; // velocity (u16*3, ignored)
        p += 6; // acceleration (u16*3, ignored)
        const tx = blob.readUInt16LE(p), ty = blob.readUInt16LE(p + 2), tz = blob.readUInt16LE(p + 4), tw = blob.readUInt16LE(p + 6);
        rot = [u16ToF32(tx, -1, 1), u16ToF32(ty, -1, 1), u16ToF32(tz, -1, 1), u16ToF32(tw, -1, 1)];
      } catch (e) {
        continue;
      }
      const prev = this.objects.get(localId) || {};
      const obj = Object.assign({}, prev, { localId, pos: position, rot });
      if (!('fullId' in obj)) continue;
      this.objects.set(localId, obj);
      this.toBrowser(Object.assign({ type: 'object' }, obj));
    }
  }

  _handleKillObject(data, pos) {
    const num = data[pos]; pos += 1;
    for (let k = 0; k < num; k++) {
      const localId = data.readUInt32LE(pos); pos += 4;
      _log(`kill object localId=${localId}`);
      this.objects.delete(localId);
      this.toBrowser({ type: 'kill', localId });
    }
  }
}

// --------------------------------------------------------------------------
// Minimal WebSocket frame layer (RFC 6455, text frames only). HTTP
// handshake and request routing are handled by Node's built-in http
// server (see main() below); only the WS frame protocol itself is
// hand-rolled here, in the spirit of bridge.py's stdlib-only server.
// --------------------------------------------------------------------------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function computeAcceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function wsFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const n = payload.length;
  let header;
  if (n < 126) {
    header = Buffer.from([0x81, n]);
  } else if (n < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126;
    header.writeUInt16BE(n, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127;
    header.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([header, payload]);
}

// Buffers bytes off a raw net.Socket so wsRecv can await fixed-size reads
// (frame header / extended length / mask / payload) the way Python's
// asyncio.StreamReader.readexactly() does.
class SocketReader {
  constructor(socket, initial) {
    this.chunks = initial && initial.length ? [initial] : [];
    this.length = initial ? initial.length : 0;
    this.waiters = [];
    this.closed = false;
    this.error = null;
    socket.on('data', (d) => { this.chunks.push(d); this.length += d.length; this._wake(); });
    socket.on('close', () => { this.closed = true; this._wake(); });
    socket.on('error', (e) => { this.error = e; this._wake(); });
  }

  _wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const fn of w) fn();
  }

  async _waitForData() {
    if (this.length > 0 || this.closed || this.error) return;
    await new Promise((resolve) => this.waiters.push(resolve));
  }

  async readExactly(n) {
    while (this.length < n) {
      if (this.error) throw this.error;
      if (this.closed) throw new Error('EOF');
      await this._waitForData();
    }
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)];
    const buf = this.chunks[0];
    const out = buf.subarray(0, n);
    this.chunks[0] = buf.subarray(n);
    this.length -= n;
    return Buffer.from(out);
  }
}

async function wsRecv(reader) {
  const hdr = await reader.readExactly(2);
  const b0 = hdr[0], b1 = hdr[1];
  const opcode = b0 & 0x0F;
  const masked = b1 & 0x80;
  let length = b1 & 0x7F;
  if (length === 126) {
    const ext = await reader.readExactly(2);
    length = ext.readUInt16BE(0);
  } else if (length === 127) {
    const ext = await reader.readExactly(8);
    length = Number(ext.readBigUInt64BE(0));
  }
  const mask = masked ? await reader.readExactly(4) : null;
  let payload = await reader.readExactly(length);
  if (mask) {
    const unmasked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) unmasked[i] = payload[i] ^ mask[i % 4];
    payload = unmasked;
  }
  if (opcode === 0x8) return null; // close
  if (opcode === 0x1) return payload.toString('utf8'); // text
  return '';
}

class WSConn {
  constructor(socket) { this.socket = socket; }

  async send(text) {
    const ok = this.socket.write(wsFrame(text));
    if (!ok) await new Promise((resolve) => this.socket.once('drain', resolve));
  }
}

// --------------------------------------------------------------------------
// Static file serving
// --------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.wasm': 'application/wasm',
  '.txt': 'text/plain', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.map': 'application/json',
};

function serveStatic(urlPath, res) {
  // URL paths are always '/'-separated regardless of host OS, so normalize
  // with path.posix (not path.join alone, which would use '\' on Windows
  // and break both the "" -> index.html fallback and the join below).
  const cleanQ = urlPath.split('?', 1)[0];
  let clean = path.posix.normalize(`/${cleanQ}`).replace(/^\/+/, '');
  if (clean === '') clean = 'index.html';
  const full = path.join(WEB_DIR, ...clean.split('/'));
  const resolvedFull = path.resolve(full);
  const resolvedWebDir = path.resolve(WEB_DIR);
  let stat = null;
  try { stat = fs.statSync(resolvedFull); } catch (e) { stat = null; }
  if (!resolvedFull.startsWith(resolvedWebDir) || !stat || !stat.isFile() || resolvedFull.endsWith('.py')) {
    const body = Buffer.from('404 Not Found', 'utf8');
    res.writeHead(404, { 'Content-Length': body.length, Connection: 'close' });
    res.end(body);
    return;
  }
  const body = fs.readFileSync(resolvedFull);
  const ext = path.extname(resolvedFull).toLowerCase();
  // Browsers reject <script type="module"> and dynamic import() unless the
  // response has a JS MIME type; a registry-driven guess can land on
  // text/plain for .js on some machines, which fails module loading
  // silently (no console error, script body just never runs).
  const ctype = (ext === '.js' || ext === '.mjs') ? 'text/javascript' : (MIME[ext] || 'application/octet-stream');
  res.writeHead(200, {
    'Content-Type': ctype,
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
    Connection: 'close',
  });
  res.end(body);
}

// --------------------------------------------------------------------------
// Texture (JPEG2000 -> PNG) and mesh (LLSD -> JSON) fetch/decode/cache
// --------------------------------------------------------------------------
async function fetchAndDecodeTexture(getTextureUrl, textureId, edge, format) {
  const { hostname, port, path: basePath } = resolveRequestTarget(getTextureUrl);
  // Parity with bridge.py: preserve the capability's own query string when
  // adding texture_id (bridge.py _cap_path). Edge/format are this bridge's
  // transcoding params (Python grades + WebP); Node serves full PNG and keys
  // the cache on them so graded URLs never collide.
  const sep = basePath.includes('?') ? '&' : '?';
  const resp = await httpRequest({ hostname, port, path: `${basePath}${sep}texture_id=${textureId}`, method: 'GET', timeoutMs: 20000 });
  if (resp.status !== 200) throw new Error(`GetTexture returned ${resp.status}`);
  // See the module docstring: this grid's J2K textures can carry more
  // components than most decoders support, so decode via the real
  // OpenJPEG WASM build and keep only the leading RGB(A) planes.
  const { width, height, channels, pixels } = await decodeJ2kToRgba(resp.data);
  return encodePng(width, height, channels, pixels);
}

function vecCoords(val, def) {
  if (val == null) return def;
  if (Array.isArray(val)) return val.map(Number);
  if (typeof val === 'object') return [Number(val.x ?? def[0]), Number(val.y ?? def[1]), Number(val.z ?? def[2])];
  return def;
}

function vec2Coords(val, def) {
  if (val == null) return def;
  if (Array.isArray(val)) return val.map(Number);
  if (typeof val === 'object') return [Number(val.x ?? def[0]), Number(val.y ?? def[1])];
  return def;
}

function round5(x) { return Math.round(x * 1e5) / 1e5; }
function round4(x) { return Math.round(x * 1e4) / 1e4; }

function decodeMeshAsset(rawBytesIn) {
  if (!rawBytesIn || rawBytesIn.length === 0) return null;
  let rawBytes = rawBytesIn;

  // Handle top-level compression if present
  try {
    if (rawBytes[0] === 0x1f && rawBytes[1] === 0x8b) {
      rawBytes = zlib.gunzipSync(rawBytes);
    } else if (rawBytes[0] === 0x78 && [0x9c, 0x01, 0xda, 0x5e].includes(rawBytes[1])) {
      rawBytes = zlib.inflateSync(rawBytes);
    }
  } catch (e) { /* keep original bytes */ }

  let parsedHeader, headerLen;
  try {
    const r = llsd.parseWithLen(rawBytes, 0);
    parsedHeader = r.value; headerLen = r.pos;
  } catch (e) {
    try {
      const r = llsd.parseBinaryNohdr(rawBytes, 0);
      parsedHeader = r.value; headerLen = r.pos;
    } catch (e2) {
      _log(`mesh header parse error: ${e2}`);
      return null;
    }
  }
  if (typeof parsedHeader !== 'object' || parsedHeader === null || Array.isArray(parsedHeader)) return null;

  // Extract highest available LOD slice
  let lodModel = null;
  for (const lodKey of ['high_lod', 'medium_lod', 'low_lod', 'lowest_lod', 'lod']) {
    if (!(lodKey in parsedHeader)) continue;
    const val = parsedHeader[lodKey];
    if (val && typeof val === 'object' && !Array.isArray(val) && 'size' in val) {
      const offset = Number(val.offset || 0);
      const size = Number(val.size || 0);
      if (size > 0) {
        const sliceData = rawBytes.subarray(headerLen + offset, headerLen + offset + size);
        let decomp = null;
        try { decomp = zlib.inflateSync(sliceData); } catch (e) {
          try { decomp = zlib.inflateRawSync(sliceData); } catch (e2) { decomp = null; }
        }
        if (decomp === null) decomp = sliceData;
        try {
          lodModel = llsd.parse(decomp, 0);
        } catch (e) {
          try { lodModel = llsd.parseBinaryNohdr(decomp, 0).value; } catch (e2) { lodModel = null; }
        }
        if (lodModel) break;
      }
    } else if (val && (Array.isArray(val) || typeof val === 'object')) {
      lodModel = val; break;
    }
  }

  if (!lodModel) return null;
  if (!Array.isArray(lodModel)) lodModel = [lodModel];

  const facesOut = [];
  for (const face of lodModel) {
    if (typeof face !== 'object' || face === null || Array.isArray(face)) continue;
    const posRaw = face.Position;
    if (!posRaw) continue;
    const posBytes = Buffer.from(posRaw);
    if (posBytes.length < 6) continue;
    const idxRaw = face.TriangleList;
    if (!idxRaw) continue;
    const idxBytes = Buffer.from(idxRaw);

    const posDomain = face.PositionDomain;
    const minPos = vecCoords(posDomain && typeof posDomain === 'object' ? posDomain.Min : null, [-0.5, -0.5, -0.5]);
    const maxPos = vecCoords(posDomain && typeof posDomain === 'object' ? posDomain.Max : null, [0.5, 0.5, 0.5]);
    const rx = maxPos[0] - minPos[0], ry = maxPos[1] - minPos[1], rz = maxPos[2] - minPos[2];

    const tcDomain = face.TexCoord0Domain;
    const minTc = vec2Coords(tcDomain && typeof tcDomain === 'object' ? tcDomain.Min : null, [0.0, 0.0]);
    const maxTc = vec2Coords(tcDomain && typeof tcDomain === 'object' ? tcDomain.Max : null, [1.0, 1.0]);
    const ru = maxTc[0] - minTc[0], rv = maxTc[1] - minTc[1];

    const numVerts = Math.floor(posBytes.length / 6);
    // Three.js coordinates: SL (x, y, z) -> Three.js (x, z, -y)
    const positions = [];
    for (let i = 0; i < numVerts; i++) {
      const vx = (posBytes.readUInt16LE(i * 6) / 65535.0) * rx + minPos[0];
      const vy = (posBytes.readUInt16LE(i * 6 + 2) / 65535.0) * ry + minPos[1];
      const vz = (posBytes.readUInt16LE(i * 6 + 4) / 65535.0) * rz + minPos[2];
      positions.push(round5(vx), round5(vz), round5(-vy));
    }

    const numIndices = Math.floor(idxBytes.length / 2);
    const indices = [];
    for (let i = 0; i < numIndices; i++) indices.push(idxBytes.readUInt16LE(i * 2));

    const normals = [];
    const normRaw = face.Normal;
    if (normRaw) {
      const normBytes = Buffer.from(normRaw);
      const numNorms = Math.floor(normBytes.length / 6);
      for (let i = 0; i < Math.min(numNorms, numVerts); i++) {
        const nx = (normBytes.readUInt16LE(i * 6) / 65535.0) * 2.0 - 1.0;
        const ny = (normBytes.readUInt16LE(i * 6 + 2) / 65535.0) * 2.0 - 1.0;
        const nz = (normBytes.readUInt16LE(i * 6 + 4) / 65535.0) * 2.0 - 1.0;
        normals.push(round4(nx), round4(nz), round4(-ny));
      }
    }

    const uvs = [];
    const tcRaw = face.TexCoord0;
    if (tcRaw) {
      const tcBytes = Buffer.from(tcRaw);
      const numTcs = Math.floor(tcBytes.length / 4);
      for (let i = 0; i < Math.min(numTcs, numVerts); i++) {
        const u = (tcBytes.readUInt16LE(i * 4) / 65535.0) * ru + minTc[0];
        const v = (tcBytes.readUInt16LE(i * 4 + 2) / 65535.0) * rv + minTc[1];
        uvs.push(round5(u), round5(v));
      }
    }

    facesOut.push({ positions, indices, normals, uvs });
  }

  return { faces: facesOut };
}

async function fetchAndDecodeMesh(session, meshId) {
  const urlsToTry = [];
  if (session.getMeshUrl) urlsToTry.push([session.getMeshUrl, `?mesh_id=${meshId}`, true]);
  if (session.getTextureUrl) {
    urlsToTry.push([session.getTextureUrl, `?texture_id=${meshId}`, false]);
    urlsToTry.push([session.getTextureUrl, `?mesh_id=${meshId}`, false]);
  }
  let lastErr = null;
  for (const [baseUrl, query, isMeshCap] of urlsToTry) {
    try {
      const { hostname, port, path: basePath } = resolveRequestTarget(baseUrl);
      const sep = basePath.includes('?') ? '&' : '?';
      const resp = await httpRequest({ hostname, port, path: `${basePath}${sep}${query.slice(1)}`, method: 'GET', timeoutMs: 20000 });
      if (resp.status === 200) {
        const decoded = decodeMeshAsset(resp.data);
        if (decoded && decoded.faces) return Buffer.from(JSON.stringify(decoded), 'utf8');
        if (isMeshCap) {
          _log(`GetMesh 200 returned invalid/unsupported mesh data (${resp.data.length} bytes) for ${meshId.slice(0, 8)}`);
          break;
        }
      }
    } catch (e) {
      lastErr = e;
      continue;
    }
  }
  throw new Error(`Mesh fetch failed across endpoints: ${lastErr}`);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { const e = new Error('timeout'); e.timeout = true; reject(e); }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function serveTexture(textureId, res, edge, format) {
  // Bundled terrain defaults resolve locally, never touching the grid.
  const local = localTerrainDetailBytes(textureId);
  if (local) {
    _log(`texture local default ${textureId.slice(0, 8)} ${local.length} bytes`);
    res.writeHead(200, {
      'Content-Type': 'image/png; alpha=blend',   // no cutout detection here; see bridge.py
      'Cache-Control': 'max-age=86400',
      'Content-Length': local.length,
      Connection: 'close',
    });
    res.end(local);
    return;
  }
  // Parity with bridge.py parse_texture_params: graded (?edge=) + format
  // (?format=webp|sculpt) discriminate the cache. Node does not transcode
  // (always full PNG); the params still route here so graded clients get a
  // correct image instead of a wrong-cache-hit or 404.
  const cacheKey = `${textureId}|${edge || ''}|${format || ''}`;
  let png = texturePngCache.get(cacheKey);
  if (png === undefined) {
    const session = lastLoggedInSession;
    if (!session || !session.getTextureUrl) {
      _log(`texture miss ${textureId.slice(0, 8)} no CAPS yet -> 503`);
      res.writeHead(503, { 'Content-Length': 0, Connection: 'close' });
      res.end();
      return;
    }
    let promise = inFlightTextures.get(cacheKey);
    if (!promise) {
      promise = (async () => {
        _log(`texture fetch ${textureId.slice(0, 8)}...`);
        const data = await withTimeout(fetchAndDecodeTexture(session.getTextureUrl, textureId, edge, format), TEXTURE_FETCH_TIMEOUT_MS);
        texturePngCache.set(cacheKey, data);
        _log(`texture ok ${textureId.slice(0, 8)} ${data.length} bytes`);
        return data;
      })();
      inFlightTextures.set(cacheKey, promise);
      promise.catch(() => {}).finally(() => inFlightTextures.delete(cacheKey));
    }
    try {
      png = await promise;
    } catch (e) {
      if (e && e.timeout) {
        _log(`texture fetch timed out for ${textureId} (leaked worker thread, not retried)`);
        res.writeHead(504, { 'Content-Length': 0, Connection: 'close' });
        res.end();
        return;
      }
      _log(`texture fetch failed for ${textureId}: ${e}`);
      res.writeHead(404, { 'Content-Length': 0, Connection: 'close' });
      res.end();
      return;
    }
  } else {
    _log(`texture cache hit ${textureId.slice(0, 8)}`);
  }
  res.writeHead(200, {
    'Content-Type': 'image/png; alpha=blend',   // no cutout detection here; see bridge.py
    'Cache-Control': 'max-age=86400',
    'Content-Length': png.length,
    Connection: 'close',
  });
  res.end(png);
}

async function serveMesh(meshId, res) {
  let jsonBytes = meshJsonCache.get(meshId);
  if (jsonBytes === undefined) {
    const session = lastLoggedInSession;
    if (!session || (!session.getMeshUrl && !session.getTextureUrl)) {
      _log(`mesh miss ${meshId.slice(0, 8)} no GetMesh/GetTexture CAP yet -> 503`);
      res.writeHead(503, { 'Content-Length': 0, Connection: 'close' });
      res.end();
      return;
    }
    let promise = inFlightMeshes.get(meshId);
    if (!promise) {
      promise = (async () => {
        _log(`mesh fetch ${meshId.slice(0, 8)}...`);
        const data = await withTimeout(fetchAndDecodeMesh(session, meshId), TEXTURE_FETCH_TIMEOUT_MS);
        meshJsonCache.set(meshId, data);
        _log(`mesh ok ${meshId.slice(0, 8)} ${data.length} bytes`);
        return data;
      })();
      inFlightMeshes.set(meshId, promise);
      promise.catch(() => {}).finally(() => inFlightMeshes.delete(meshId));
    }
    try {
      jsonBytes = await promise;
    } catch (e) {
      if (e && e.timeout) {
        _log(`mesh fetch timed out for ${meshId}`);
        res.writeHead(504, { 'Content-Length': 0, Connection: 'close' });
        res.end();
        return;
      }
      _log(`mesh fetch failed for ${meshId}: ${e}`);
      res.writeHead(404, { 'Content-Length': 0, Connection: 'close' });
      res.end();
      return;
    }
  } else {
    _log(`mesh cache hit ${meshId.slice(0, 8)}`);
  }
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'max-age=86400',
    'Content-Length': jsonBytes.length,
    Connection: 'close',
  });
  res.end(jsonBytes);
}

// --------------------------------------------------------------------------
// HTTP routing + WebSocket upgrade + dispatch
// --------------------------------------------------------------------------
function normalizeUuid(s) {
  const hex = String(s).replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function handleHttpRequest(req, res) {
  const u = new URL(req.url, 'http://internal');
  const cleanPath = u.pathname;
  if (cleanPath.startsWith('/texture/')) {
    const id = normalizeUuid(cleanPath.slice('/texture/'.length));
    if (!id) { res.writeHead(400, { 'Content-Length': 0, Connection: 'close' }); res.end(); return; }
    serveTexture(id, res, u.searchParams.get('edge'), u.searchParams.get('format')).catch((e) => { _log(`serveTexture error: ${e}`); try { res.destroy(); } catch (e2) { /* ignore */ } });
  } else if (cleanPath.startsWith('/mesh/')) {
    const id = normalizeUuid(cleanPath.slice('/mesh/'.length));
    if (!id) { res.writeHead(400, { 'Content-Length': 0, Connection: 'close' }); res.end(); return; }
    serveMesh(id, res).catch((e) => { _log(`serveMesh error: ${e}`); try { res.destroy(); } catch (e2) { /* ignore */ } });
  } else {
    serveStatic(cleanPath, res);
  }
}

function handleUpgrade(req, socket, head) {
  socket.on('error', () => {}); // avoid crashing the process on ECONNRESET etc.
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy();
    return;
  }
  const accept = computeAcceptKey(key);
  const resp = 'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`;
  socket.write(resp);
  handleWsClient(socket, head).catch((e) => _log(`handleWsClient error: ${e}`));
}

async function handleWsClient(socket, head) {
  const ws = new WSConn(socket);
  const peer = `${socket.remoteAddress}:${socket.remotePort}`;
  _log(`browser connected ${peer}`);
  const reader = new SocketReader(socket, head);
  const session = new Session(ws);
  try {
    for (;;) {
      let msg;
      try {
        msg = await wsRecv(reader);
      } catch (e) {
        _log(`browser disconnected (net error): ${e}`);
        break;
      }
      if (msg === null) { _log('browser ws close'); break; }
      let cmd;
      try { cmd = JSON.parse(msg); } catch (e) { _log(`ws recv invalid json: ${msg.slice(0, 120)}`); continue; }
      _log(`ws recv type=${cmd && cmd.type} from ${peer}`);
      try {
        await dispatch(session, cmd);
      } catch (e) {
        _log(`dispatch error for ${cmd && cmd.type}: ${e}`);
        await session.toBrowser({ type: 'error', message: String((e && e.message) || e) });
      }
    }
  } finally {
    await session.logout();
    try { socket.destroy(); } catch (e) { /* ignore */ }
    _log(`browser disconnected ${peer}`);
  }
}

async function dispatch(session, cmd) {
  const t = cmd && cmd.type;
  if (t === 'login') {
    _log(`dispatch login ${cmd.first} ${cmd.last} @ ${cmd.loginUri}`);
    const reg = (cmd.region || '').trim();
    const startType = cmd.startType || 'custom';
    let startVal;
    if (startType === 'home') {
      startVal = 'home';
    } else if (startType === 'custom' && reg) {
      const sx = Number(cmd.startX ?? 128), sy = Number(cmd.startY ?? 128), sz = Number(cmd.startZ ?? 25);
      startVal = `uri:${reg}&${Math.round(sx)}&${Math.round(sy)}&${Math.round(sz)}`;
    } else {
      startVal = 'last';
    }
    await session.doLogin(cmd.loginUri, cmd.first, cmd.last, cmd.passwd, startVal);
  } else if (t === 'chat') {
    _log(`dispatch chat '${(cmd.message || '').slice(0, 40)}'`);
    await session.sendChat(cmd.message || '', cmd.channel || 0);
  } else if (t === 'set_display_name') {
    const name = (cmd.name || '').trim();
    if (name) {
      _log(`dispatch set_display_name '${name}'`);
      await session.setDisplayName(name);
    }
  } else if (t === 'voice_cap') {
    await session.voiceCap(cmd.id, cmd.cap || '', cmd.body || '');
  } else if (t === 'move') {
    session.keys = parseInt(cmd.keys || 0, 10);
    session.yaw = Number(cmd.yaw || 0.0);
    const cp = cmd.cameraPos;
    if (cp && cp.length === 3) session.camPos = [Number(cp[0]), Number(cp[1]), Number(cp[2])];
  } else if (t === 'touch') {
    _log(`dispatch touch ${cmd.localId}`);
    await session.sendTouch(parseInt(cmd.localId, 10));
  } else if (t === 'sit') {
    _log(`dispatch sit ${cmd.fullId}`);
    await session.sendSit(cmd.fullId);
  } else if (t === 'stand') {
    _log('dispatch stand');
    await session.sendStand();
  } else if (t === 'request_object_properties') {
    const fullId = cmd.fullId;
    if (fullId) await session.sendRequestObjectProperties(fullId);
  }
}

function main() {
  const server = http.createServer(handleHttpRequest);
  server.on('upgrade', handleUpgrade);
  server.on('clientError', (err, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) { /* ignore */ } });
  server.on('error', (e) => _log(`could not bind port ${PORT}: ${e}`));
  server.listen(PORT, '0.0.0.0', () => _log(`serving page + websocket on http://0.0.0.0:${PORT}/`));
}

if (require.main === module) main();

module.exports = {
  zeroDecode, buildPacket, encodeMsgNum, variableField,
  uuidToBytes, bytesToUuid, unpackTeUuidField, extractTextureIds,
  BitReader, decodePatchHeader, decodePatchCoeffs, idctPatch, finalizeHeights, getPatchTables,
  parseLegacyPsBlock, shapeFromPathProfile, shapeFromPcode, parseNameValues, parseAvatarName,
  quatFromVec3, u16ToF32, readCstring, decodeMeshAsset, Session, normalizeUuid,
  DEFAULT_TERRAIN_TEXTURE_IDS, localTerrainDetailBytes,
};
