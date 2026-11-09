// Bulk decoder for the inventory cache (LLInventoryModel::loadFromFile).
//
// Input: the binary-LLSD document that follows the 4 byte cache version, a map
// { categories: [...], items: [...] }. Output: one fixed-size ItemRec per item,
// so the viewer can build LLInventoryItem objects without ever making an LLSD.
//
// The decoder mirrors LLInventoryItem::fromLLSD: unknown keys are ignored (as
// there), and a key it knows but finds in an unexpected shape (a string where
// an int belongs, a thumbnail/favorite map, two asset-id keys) marks the record
// status = 1. The caller then re-parses that item's byte range [begin, end)
// with the ordinary LLSDBinaryParser + fromLLSD, so the result is identical.
// A structural problem anywhere returns -1 and the caller uses the old path.
//
// Offsets are into `data`; 0 means "absent" (no value can start at offset 0
// because the document begins with the map tag).

import binary;

struct ItemRec {
    status: u32,                 // 0 decoded, 1 re-parse [begin, end) the old way
    begin: u32, end: u32,
    present: u32,                // P_* bits
    item_id: u32, parent_id: u32,
    asset_off: u32, asset_kind: u32,       // 1 asset_id, 2 linked_id, 3 shadow_id
    creator: u32, owner: u32, last_owner: u32, group: u32,
    base_mask: i32, owner_mask: i32, everyone_mask: i32, group_mask: i32, next_mask: i32,
    sale_type_off: u32, sale_type_len: u32, sale_type_int: i32,
    sale_price: i32, sale_perm_mask: u32,
    type_off: u32, type_len: u32, type_int: i32,
    inv_off: u32, inv_len: u32, inv_int: i32,
    flags: u32,
    name_off: u32, name_len: u32, desc_off: u32, desc_len: u32,
    created: i32,
}

let P_BASE = 1;        let P_OWNER = 2;       let P_EVERYONE = 4;    let P_GROUP = 8;
let P_NEXT = 16;       let P_SALE_TYPE_INT = 32; let P_SALE_PERM = 64;  let P_TYPE_INT = 128;
let P_INV_INT = 256;   let P_FLAGS = 512;     let P_NAME = 1024;     let P_DESC = 2048;
let P_CREATED = 4096;  let P_SALE = 8192;     let P_PERMS = 16384;

struct Rd { data: const u8[:], pos: i64 }

fn eq(c: Rd&, at: i64, len: i64, lit: const u8[:]) -> bool {
    if len != lit.len { return false; }
    for i in len { if c.data[at + i] != lit[i] { return false; } }
    return true;
}

// Reads a 4 byte big-endian count/length.
fn u32at(c: Rd&) -> u32, bool {
    let v, ok = binary::read_u32be(c.data, c.pos);
    if ok { c.pos += 4; }
    return v, ok;
}

// A sized payload (string/uri/binary/key): offset and length.
fn sized(c: Rd&) -> i64, i64, bool {
    let len, ok = binary::read_u32be(c.data, c.pos);
    if !ok { return 0, 0, false; }
    let start = c.pos + 4;
    if len > 0x7fffffff || !binary::range_ok(c.data, start, len) { return 0, 0, false; }
    c.pos = start + len;
    return start, len, true;
}

// Skips one value of any kind. false = malformed.
recursive fn skip(c: Rd&, depth: i64) -> bool {
    if depth == 0 || c.pos >= c.data.len { return false; }
    let t = c.data[c.pos];
    c.pos += 1;
    match t {
        '!', '0', '1' => { return true; },
        'i' => { c.pos += 4; return c.pos <= c.data.len; },
        'r', 'd' => { c.pos += 8; return c.pos <= c.data.len; },
        'u' => { c.pos += 16; return c.pos <= c.data.len; },
        's', 'l', 'b' => { let a, n, ok = sized(c); return ok; },
        '[' => {
            let n, ok = u32at(c);
            if !ok || n > c.data.len - c.pos { return false; }
            for k in n { if !skip(c, depth - 1) { return false; } }
            if c.pos >= c.data.len || c.data[c.pos] != ']' { return false; }
            c.pos += 1;
            return true;
        },
        '{' => {
            let n, ok = u32at(c);
            if !ok || n > c.data.len - c.pos { return false; }
            for k in n {
                if c.pos >= c.data.len || c.data[c.pos] != 'k' { return false; }
                c.pos += 1;
                let a, l, ok2 = sized(c);
                if !ok2 || !skip(c, depth - 1) { return false; }
            }
            if c.pos >= c.data.len || c.data[c.pos] != '}' { return false; }
            c.pos += 1;
            return true;
        },
        _ => { return false; },
    }
}

fn tag(c: Rd&) -> u8 { if c.pos < c.data.len { c.data[c.pos] } else { 0 } }

// Value readers. Each consumes the value when it has the wanted shape and
// returns ok; otherwise it consumes nothing and the caller marks the record.
fn rd_uuid(c: Rd&) -> u32, bool {
    if tag(c) != 'u' || !binary::range_ok(c.data, c.pos + 1, 16) { return 0, false; }
    let at = c.pos + 1;
    c.pos += 17;
    return at as u32, true;
}
fn rd_int(c: Rd&) -> i32, bool {
    if tag(c) != 'i' { return 0, false; }
    let v, ok = binary::read_i32be(c.data, c.pos + 1);
    if ok { c.pos += 5; }
    return v, ok;
}
fn rd_str(c: Rd&) -> u32, u32, bool {
    if tag(c) != 's' { return 0, 0, false; }
    let save = c.pos;
    c.pos += 1;
    let a, n, ok = sized(c);
    if !ok { c.pos = save; return 0, 0, false; }
    return a as u32, n as u32, true;
}

// Reads the permissions map into r. Unknown keys are ignored, as in importLLSD.
fn perms(c: Rd&, r: ItemRec&) -> bool {
    c.pos += 1;                                    // '{'
    let n, ok = u32at(c);
    if !ok || n > c.data.len - c.pos { return false; }
    for k in n {
        if tag(c) != 'k' { return false; }
        c.pos += 1;
        let ka, kl, ok2 = sized(c);
        if !ok2 { return false; }
        if eq(c, ka, kl, "creator_id") {
            let v, ok3 = rd_uuid(c); if ok3 { r.creator = v; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "owner_id") {
            let v, ok3 = rd_uuid(c); if ok3 { r.owner = v; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "last_owner_id") {
            let v, ok3 = rd_uuid(c); if ok3 { r.last_owner = v; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "group_id") {
            let v, ok3 = rd_uuid(c); if ok3 { r.group = v; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "base_mask") {
            let v, ok3 = rd_int(c); if ok3 { r.base_mask = v; r.present |= P_BASE; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "owner_mask") {
            let v, ok3 = rd_int(c); if ok3 { r.owner_mask = v; r.present |= P_OWNER; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "everyone_mask") {
            let v, ok3 = rd_int(c); if ok3 { r.everyone_mask = v; r.present |= P_EVERYONE; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "group_mask") {
            let v, ok3 = rd_int(c); if ok3 { r.group_mask = v; r.present |= P_GROUP; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "next_owner_mask") {
            let v, ok3 = rd_int(c); if ok3 { r.next_mask = v; r.present |= P_NEXT; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else {
            if !skip(c, 8) { return false; }
        }
    }
    if tag(c) != '}' { return false; }
    c.pos += 1;
    return true;
}

// Reads the sale_info map into r (LLSaleInfo::fromLLSD).
fn sale(c: Rd&, r: ItemRec&) -> bool {
    c.pos += 1;
    let n, ok = u32at(c);
    if !ok || n > c.data.len - c.pos { return false; }
    for k in n {
        if tag(c) != 'k' { return false; }
        c.pos += 1;
        let ka, kl, ok2 = sized(c);
        if !ok2 { return false; }
        if eq(c, ka, kl, "sale_type") {
            let o, l, ok3 = rd_str(c);
            if ok3 { r.sale_type_off = o; r.sale_type_len = l; }
            else {
                let v, ok4 = rd_int(c);
                if ok4 { r.sale_type_int = v; r.present |= P_SALE_TYPE_INT; }
                else { r.status = 1; if !skip(c, 8) { return false; } }
            }
        } else if eq(c, ka, kl, "sale_price") {
            let v, ok3 = rd_int(c); if ok3 { r.sale_price = v; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "perm_mask") {
            // ll_U32_from_sd: needs a binary of at least 4 bytes; anything else -> old path
            if tag(c) == 'b' {
                let save = c.pos;
                c.pos += 1;
                let a, l, ok3 = sized(c);
                if ok3 && l >= 4 { r.sale_perm_mask = binary::u32be(c.data, a); r.present |= P_SALE_PERM; }
                else { r.status = 1; if !ok3 { c.pos = save; if !skip(c, 8) { return false; } } }
            } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else {
            if !skip(c, 8) { return false; }
        }
    }
    if tag(c) != '}' { return false; }
    c.pos += 1;
    return true;
}

// One item map. Returns false only for malformed input.
fn item(c: Rd&, r: ItemRec&) -> bool {
    r.begin = c.pos as u32;
    if tag(c) != '{' { return false; }
    c.pos += 1;
    let n, ok = u32at(c);
    if !ok || n > c.data.len - c.pos { return false; }
    var asset_keys = 0;
    for k in n {
        if tag(c) != 'k' { return false; }
        c.pos += 1;
        let ka, kl, ok2 = sized(c);
        if !ok2 { return false; }
        if eq(c, ka, kl, "item_id") {
            let v, ok3 = rd_uuid(c); if ok3 { r.item_id = v; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "parent_id") {
            let v, ok3 = rd_uuid(c); if ok3 { r.parent_id = v; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "permissions") {
            if tag(c) == '{' { r.present |= P_PERMS; if !perms(c, r) { return false; } }
            else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "sale_info") {
            if tag(c) == '{' { r.present |= P_SALE; if !sale(c, r) { return false; } }
            else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "asset_id") || eq(c, ka, kl, "linked_id") || eq(c, ka, kl, "shadow_id") {
            asset_keys += 1;
            let v, ok3 = rd_uuid(c);
            if ok3 && asset_keys == 1 {
                r.asset_off = v;
                r.asset_kind = if eq(c, ka, kl, "asset_id") { 1 } else if eq(c, ka, kl, "linked_id") { 2 } else { 3 };
            } else { r.status = 1; if !ok3 && !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "type") {
            let o, l, ok3 = rd_str(c);
            if ok3 { r.type_off = o; r.type_len = l; }
            else { let v, ok4 = rd_int(c); if ok4 { r.type_int = v; r.present |= P_TYPE_INT; } else { r.status = 1; if !skip(c, 8) { return false; } } }
        } else if eq(c, ka, kl, "inv_type") {
            let o, l, ok3 = rd_str(c);
            if ok3 { r.inv_off = o; r.inv_len = l; }
            else { let v, ok4 = rd_int(c); if ok4 { r.inv_int = v; r.present |= P_INV_INT; } else { r.status = 1; if !skip(c, 8) { return false; } } }
        } else if eq(c, ka, kl, "flags") {
            // integer, or a binary of >= 4 bytes (big-endian); anything else -> old path
            let v, ok3 = rd_int(c);
            if ok3 { r.flags = v as! u32; r.present |= P_FLAGS; }
            else if tag(c) == 'b' {
                let save = c.pos;
                c.pos += 1;
                let a, l, ok4 = sized(c);
                if ok4 && l >= 4 { r.flags = binary::u32be(c.data, a); r.present |= P_FLAGS; }
                else { r.status = 1; if !ok4 { c.pos = save; if !skip(c, 8) { return false; } } }
            } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "name") {
            let o, l, ok3 = rd_str(c); if ok3 { r.name_off = o; r.name_len = l; r.present |= P_NAME; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "desc") {
            let o, l, ok3 = rd_str(c); if ok3 { r.desc_off = o; r.desc_len = l; r.present |= P_DESC; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "created_at") {
            let v, ok3 = rd_int(c); if ok3 { r.created = v; r.present |= P_CREATED; } else { r.status = 1; if !skip(c, 8) { return false; } }
        } else if eq(c, ka, kl, "thumbnail") || eq(c, ka, kl, "favorite") || eq(c, ka, kl, "thumbnail_id") {
            r.status = 1;                           // rare; the old path handles them
            if !skip(c, 8) { return false; }
        } else {
            if !skip(c, 8) { return false; }        // unknown keys are ignored, as in fromLLSD
        }
    }
    if tag(c) != '}' { return false; }
    c.pos += 1;
    r.end = c.pos as u32;
    return true;
}

// meta[0] = item count, meta[1], meta[2] = byte range of the "categories" value (-1 if none).
// Pass recs.len == 0 to learn the count only. Returns the item count, -1 when
// the document is not what the fast path understands, or -2 when recs is too small.
export "goose_inv_decode" fn decode(data: const u8[:], recs: ItemRec[:], meta: i64[:]) -> i64 {
    var c = Rd { data: data, pos: 0 };
    meta[1] = -1; meta[2] = -1; meta[0] = -1;
    if tag(c) != '{' { return -1; }
    c.pos += 1;
    let n, ok = u32at(c);
    if !ok || n > c.data.len - c.pos { return -1; }
    var items = -1;
    for k in n {
        if tag(c) != 'k' { return -1; }
        c.pos += 1;
        let ka, kl, ok2 = sized(c);
        if !ok2 { return -1; }
        if eq(c, ka, kl, "items") {
            if tag(c) != '[' { return -1; }
            c.pos += 1;
            let cnt, ok3 = u32at(c);
            if !ok3 || cnt > c.data.len - c.pos { return -1; }
            meta[0] = cnt;
            if recs.len < cnt { return -2; }
            for i in cnt {
                recs[i] = ItemRec { .. };
                if !item(c, recs[i]) { return -1; }
            }
            if tag(c) != ']' { return -1; }
            c.pos += 1;
            items = cnt;
        } else if eq(c, ka, kl, "categories") {
            meta[1] = c.pos;
            if !skip(c, 8) { return -1; }
            meta[2] = c.pos;
        } else {
            if !skip(c, 8) { return -1; }
        }
    }
    if tag(c) != '}' { return -1; }
    return items;
}

fn main() {}
