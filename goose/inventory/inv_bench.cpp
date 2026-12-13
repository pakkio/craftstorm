// Verifies and times the Goose inventory-cache decoder against the viewer's own path.
//   original: LLSDBinaryParser (whole file -> LLSD) + LLInventoryItem::fromLLSD per item
//   goose   : goose_inv_decode (file -> flat records) + LLInventoryItem::fromFlat per item,
//             with status==1 records re-parsed the old way (identical result by construction)
// Every item built by the Goose path is compared with the original's, field for field
// (asLLSD of both, as notation text, plus the decrypted asset id).
#include <chrono>
#include <cstdio>
#include <cstring>
#include <random>
#include <sstream>
#include <string>
#include <vector>
#include "linden_common.h"
#include "llsd.h"
#include "llsdserialize.h"
#include "llsdutil.h"
#include "llinventory.h"
#include "llinventoryflat.h"
#include "llassettype.h"
#include "llinventorytype.h"
#include "llpermissions.h"
#include "../goose_inv.h"
static_assert(sizeof(ItemRec_g) == sizeof(LLInventoryFlatItem), "record layout must match inv_decode.goose");

static double now() { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); }
typedef std::vector<LLPointer<LLInventoryItem>> Items;

static std::mt19937_64 rng(7);
static LLUUID uuid() { LLUUID u; for (int i = 0; i < UUID_BYTES; i++) u.mData[i] = (U8)rng(); return u; }

static std::string make_cache(int N, int tricky_every) {
    static const char* names[] = { "Shirt", "Hair - Long (blonde)", "Landscaping notes", "Boots v2", "Poseball", "Texture 1024", "Animation walk", "Script: door", "Sound click", "Caf\xc3\xa9 sign | VIP" };
    static const LLAssetType::EType types[] = { LLAssetType::AT_CLOTHING, LLAssetType::AT_BODYPART, LLAssetType::AT_NOTECARD, LLAssetType::AT_OBJECT, LLAssetType::AT_TEXTURE, LLAssetType::AT_ANIMATION, LLAssetType::AT_LSL_TEXT, LLAssetType::AT_SOUND, LLAssetType::AT_LANDMARK };
    static const LLInventoryType::EType itypes[] = { LLInventoryType::IT_WEARABLE, LLInventoryType::IT_WEARABLE, LLInventoryType::IT_NOTECARD, LLInventoryType::IT_OBJECT, LLInventoryType::IT_TEXTURE, LLInventoryType::IT_ANIMATION, LLInventoryType::IT_LSL, LLInventoryType::IT_SOUND, LLInventoryType::IT_LANDMARK };
    static const PermissionMask masks[] = { PERM_ALL, PERM_ALL & ~PERM_MODIFY, PERM_ALL & ~PERM_COPY, PERM_MOVE | PERM_TRANSFER, PERM_ALL & ~PERM_TRANSFER };
    std::vector<LLUUID> parents; for (int i = 0; i < 200; i++) parents.push_back(uuid());
    LLUUID me = uuid(), grp = uuid();
    LLSD items = LLSD::emptyArray();
    for (int i = 0; i < N; i++) {
        int k = rng() % 9;
        LLPermissions perm; perm.init(rng() & 1 ? me : uuid(), me, (rng() & 3) ? LLUUID::null : uuid(), (rng() & 1) ? grp : LLUUID::null);
        PermissionMask b = masks[rng() % 5];
        perm.initMasks(b, b & masks[rng() % 5], masks[rng() % 5] & b, masks[rng() % 5] & b, masks[rng() % 5] & b);
        LLSaleInfo sale; if (rng() % 5 == 0) { sale.setSaleType((LLSaleInfo::EForSale)(1 + rng() % 3)); sale.setSalePrice(rng() % 5000); }
        LLPointer<LLInventoryItem> it = new LLInventoryItem(uuid(), parents[rng() % parents.size()], perm, (rng() % 20) ? uuid() : LLUUID::null, types[k], itypes[k],
            std::string(names[rng() % 10]) + " " + std::to_string(i), (rng() & 3) ? "" : "a description of this item", sale, (U32)(rng() % 64), (S32)(1.6e9 + (rng() % 100000000)));
        if (tricky_every && i % tricky_every == 0) { it->setThumbnailUUID(uuid()); if (i % (2 * tricky_every) == 0) it->setFavorite(true); }
        LLSD sd = it->asLLSD();
        if (tricky_every && i % (3 * tricky_every) == 1) sd["unknown_future_key"] = LLSD().with("a", 1).with("b", "x");   // unknown keys must be ignored
        if (tricky_every && i % (5 * tricky_every) == 2) sd["type"] = (int)types[k];                                       // integer-typed asset type
        if (tricky_every && i % (7 * tricky_every) == 3) sd["flags"] = ll_sd_from_U32((U32)rng());                         // binary flags
        items.append(sd);
    }
    LLSD cats = LLSD::emptyArray(); for (int i = 0; i < 50; i++) cats.append(LLSD().with("cat_id", uuid()).with("name", "folder"));
    LLSD inventory; inventory["categories"] = cats; inventory["items"] = items;
    std::ostringstream os; LLSDSerialize::toBinary(inventory, os);
    return os.str();
}

// ---- the two loaders ----
static bool load_original(const std::string& file, Items& out, LLSD* keep = nullptr) {
    std::istringstream is(file);
    LLSD local; LLSD& inv = keep ? *keep : local; LLPointer<LLSDParser> parser = new LLSDBinaryParser();
    if (parser->parse(is, inv, LLSDSerialize::SIZE_UNLIMITED) == LLSDParser::PARSE_FAILURE) return false;
    const LLSD& arr = inv["items"]; out.reserve(arr.size());
    for (auto i = arr.beginArray(); i != arr.endArray(); ++i) {
        LLPointer<LLInventoryItem> p = new LLInventoryItem; if (p->fromLLSD(*i)) out.push_back(p);
    }
    return true;
}
static std::vector<LLInventoryFlatItem> g_recs;
static int g_fallbacks = 0;
static bool load_goose(const std::string& file, Items& out) {
    const U8* d = (const U8*)file.data();
    gs_i64 meta[3];
    sl_u8 in{ (uint8_t*)d, (gs_i64)file.size() };
    gs_i64 n = goose_inv_decode(in, sl_ItemRec_g{ nullptr, 0 }, sl_i64{ meta, 3 });
    if (n != -2) return false;
    g_recs.resize(meta[0]);
    n = goose_inv_decode(in, sl_ItemRec_g{ (ItemRec_g*)g_recs.data(), (gs_i64)g_recs.size() }, sl_i64{ meta, 3 });
    if (n < 0) return false;
    out.reserve(n); g_fallbacks = 0;
    for (const auto& r : g_recs) {
        LLPointer<LLInventoryItem> p = new LLInventoryItem;
        if (r.status == 0) { if (p->fromFlat(r, d)) out.push_back(p); }
        else {
            g_fallbacks++;
            std::istringstream is(std::string((const char*)d + r.begin, r.end - r.begin));
            LLSD one; LLPointer<LLSDParser> parser = new LLSDBinaryParser();
            if (parser->parse(is, one, LLSDSerialize::SIZE_UNLIMITED) == LLSDParser::PARSE_FAILURE) return false;
            if (p->fromLLSD(one)) out.push_back(p);
        }
    }
    return true;
}

static std::string dump(const LLInventoryItem& it) {
    std::ostringstream os; LLSDSerialize::toNotation(it.asLLSD(), os);
    // asLLSD hides some state (e.g. restricted asset ids are re-encrypted); add raw members too.
    os << "|" << it.getAssetUUID() << "|" << it.getUUID() << "|" << it.getParentUUID() << "|" << (int)it.getType() << "|" << (int)it.getInventoryType()
       << "|" << it.getFlags() << "|" << it.getCreationDate() << "|" << it.getThumbnailUUID() << "|" << it.getIsFavorite()
       << "|" << it.getPermissions().getMaskBase() << "," << it.getPermissions().getMaskOwner() << "," << it.getPermissions().getMaskGroup()
       << "," << it.getPermissions().getMaskEveryone() << "," << it.getPermissions().getMaskNextOwner()
       << "|" << it.getPermissions().getCreator() << it.getPermissions().getOwner() << it.getPermissions().getLastOwner() << it.getPermissions().getGroup()
       << "|" << (int)it.getSaleInfo().getSaleType() << "," << it.getSaleInfo().getSalePrice() << "|" << it.getName() << "|" << it.getDescription();
    return os.str();
}

int main(int argc, char** argv) {
    int N = argc > 1 ? atoi(argv[1]) : 200000;
    goose_init(argc, argv);

    // ---- correctness on a varied cache (tricky items every 50th: thumbnails, favorites, int types, binary flags, unknown keys) ----
    {
        std::string file = make_cache(20000, 50);
        Items a, b; bool oa = load_original(file, a), ob = load_goose(file, b);
        int bad = 0; if (!oa || !ob || a.size() != b.size()) bad = -1;
        else for (size_t i = 0; i < a.size(); i++) if (dump(*a[i]) != dump(*b[i])) { if (bad++ < 3) printf("MISMATCH item %zu\n  orig : %s\n  goose: %s\n", i, dump(*a[i]).c_str(), dump(*b[i]).c_str()); }
        printf("correctness (varied cache, %zu items): original ok=%d goose ok=%d mismatches=%d, %d items took the old-path fallback\n", a.size(), oa, ob, bad, g_fallbacks);
        if (bad) return 1;
    }
    // ---- speed on a plain cache ----
    std::string file = make_cache(N, 0);
    printf("benchmark cache: %d items, %.1f MB\n", N, file.size() / 1e6);
    double bo = 1e9, bg = 1e9, bo_noteardown = 1e9;
    for (int rep = 0; rep < 3; rep++) {
        Items a; double t0 = now(); load_original(file, a); double t1 = now();
        Items b; load_goose(file, b); double t2 = now();
        bo = std::min(bo, t1 - t0); bg = std::min(bg, t2 - t1);
        { Items c; LLSD keep; double u0 = now(); load_original(file, c, &keep); double u1 = now(); bo_noteardown = std::min(bo_noteardown, u1 - u0); }
        if (rep == 0) { int bad = 0; for (size_t i = 0; i < a.size() && i < b.size(); i += 97) if (dump(*a[i]) != dump(*b[i])) bad++; printf("spot-check every 97th: %d mismatches, %zu vs %zu items, %d fallbacks\n", bad, a.size(), b.size(), g_fallbacks); }
    }
    printf("original  (LLSD parse + fromLLSD)       %8.1f ms\n", bo * 1e3);
    printf("original, LLSD tree freed afterwards, not counted %8.1f ms\n", bo_noteardown * 1e3);
    printf("goose     (decode + fromFlat)           %8.1f ms\n", bg * 1e3);
    printf("speedup vs full original                %8.2fx\n", bo / bg);
    printf("speedup vs original without LLSD teardown %6.2fx\n", bo_noteardown / bg);
    goose_exit();
}
