// Fast path for the binary LLSD parser (indra/llcommon/llsdserialize.cpp,
// LLSDBinaryParser). Instead of building an LLSD tree it writes a flat,
// pre-order table of LNode records into a caller-provided buffer. Strings and
// binaries are not copied: `a` is their offset into the input and `b` their
// length. Anything outside the plain binary grammar (notation-style quoted
// strings, a map key that is not 'k') returns -1 and the C++ caller falls back
// to LLSDBinaryParser, so behaviour never changes, it only gets faster.
//
// Record meaning by tag (the tag is the format's own ASCII code):
//   '!' '0' '1'  undefined / false / true
//   'i'          v = sign-extended 32 bit integer
//   'r' 'd'      v = IEEE-754 bits of the double (real: big-endian on the
//                wire; date: raw host order, as LLSDBinaryParser reads it)
//   'u'          a = offset of the 16 uuid bytes
//   's' 'l' 'b'  a = offset, b = length (string / uri / binary)
//   'k'          a = offset, b = length (a map key; always precedes its value)
//   '{' '['      a = child count, b = number of records in the subtree
//                (this record included), so a reader can skip a subtree

import binary;

struct LNode { tag: u32, a: u32, b: u32, c: u32, v: u64 }   // 24 bytes, no padding

struct Ctx {
    data: const u8[:],
    out: LNode[:],
    pos: i64,
    n: i64,
}

fn emit(c: Ctx&, tag: u32, a: i64, b: i64, v: u64) -> i64 {
    if c.n >= c.out.len { return -1; }
    let i = c.n;
    c.out[i] = LNode { tag: tag, a: a as! u32, b: b as! u32, c: 0, v: v };
    c.n = i + 1;
    return i;
}

// Reads a 4 byte big-endian length followed by that many bytes; returns the
// offset of the payload and its length.
fn take_sized(c: Ctx&) -> i64, i64, bool {
    let len, ok = binary::read_u32be(c.data, c.pos);
    if !ok { return 0, 0, false; }
    let start = c.pos + 4;
    if len > 0x7fffffff { return 0, 0, false; }
    if !binary::range_ok(c.data, start, len) { return 0, 0, false; }
    c.pos = start + len;
    return start, len, true;
}

recursive fn parse(c: Ctx&, depth: i64) -> bool {
    if depth == 0 || c.pos >= c.data.len { return false; }
    let t = c.data[c.pos];
    c.pos += 1;
    match t {
        '!', '0', '1' => { return emit(c, t, 0, 0, 0) >= 0; },
        'i' => {
            let v, ok = binary::read_i32be(c.data, c.pos);
            if !ok { return false; }
            c.pos += 4;
            return emit(c, 'i', 0, 0, v as! u64) >= 0;
        },
        'r' => {
            let v, ok = binary::read_u64be(c.data, c.pos);
            if !ok { return false; }
            c.pos += 8;
            return emit(c, t, 0, 0, v) >= 0;
        },
        'd' => {
            // LLSDBinaryParser reads a date's double raw, with no byte swap
            // (unlike 'r', which goes through ll_ntohd). Keep that: the
            // viewer's hosts are little-endian, so read the 8 bytes as such.
            let v, ok = binary::read_u64le(c.data, c.pos);
            if !ok { return false; }
            c.pos += 8;
            return emit(c, t, 0, 0, v) >= 0;
        },
        'u' => {
            if !binary::range_ok(c.data, c.pos, 16) { return false; }
            let at = c.pos;
            c.pos += 16;
            return emit(c, 'u', at, 16, 0) >= 0;
        },
        's', 'l', 'b' => {
            let at, len, ok = take_sized(c);
            if !ok { return false; }
            return emit(c, t, at, len, 0) >= 0;
        },
        '[' => {
            let size, ok = binary::read_u32be(c.data, c.pos);
            if !ok || size > c.data.len - c.pos { return false; }
            c.pos += 4;
            let me = emit(c, '[', size, 0, 0);
            if me < 0 { return false; }
            for k in size {
                if !parse(c, depth - 1) { return false; }
            }
            if c.pos >= c.data.len || c.data[c.pos] != ']' { return false; }
            c.pos += 1;
            c.out[me].b = (c.n - me) as! u32;
            return true;
        },
        '{' => {
            let size, ok = binary::read_u32be(c.data, c.pos);
            if !ok || size > c.data.len - c.pos { return false; }
            c.pos += 4;
            let me = emit(c, '{', size, 0, 0);
            if me < 0 { return false; }
            for k in size {
                if c.pos >= c.data.len || c.data[c.pos] != 'k' { return false; }
                c.pos += 1;
                let at, len, ok2 = take_sized(c);
                if !ok2 { return false; }
                if emit(c, 'k', at, len, 0) < 0 { return false; }
                if !parse(c, depth - 1) { return false; }
            }
            if c.pos >= c.data.len || c.data[c.pos] != '}' { return false; }
            c.pos += 1;
            c.out[me].b = (c.n - me) as! u32;
            return true;
        },
        _ => { return false; },
    }
}

// Parses one value from `data`. Returns the number of LNode records written to
// `out`, or -1 when the input is not handled (the caller then falls back).
// `consumed` receives the number of input bytes used.
// `max_depth` mirrors LLSDParser's: values nested deeper than it fail (<= 0 means
// the default of 512, deeper than any sane document).
export "goose_llsd_binary_index" fn index(data: const u8[:], out: LNode[:], consumed: i64[:], max_depth: i64) -> i64 {
    var c = Ctx { data: data, out: out, pos: 0, n: 0 };
    if !parse(c, if max_depth > 0 { max_depth } else { 512 }) { return -1; }
    if consumed.len > 0 { consumed[0] = c.pos; }
    return c.n;
}

fn main() {}
