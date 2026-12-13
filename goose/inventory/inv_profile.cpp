// Where does inventory-cache loading spend its time?
// Builds a synthetic cache with the viewer's own serializer (LLInventoryItem::asLLSD +
// LLSDBinaryFormatter, the format LLInventoryModel::saveToFile writes), then times
// the two stages of LLInventoryModel::loadFromFile separately:
//   1. LLSDBinaryParser over the whole file        -> one big LLSD
//   2. LLInventoryItem::fromLLSD over every item   -> objects
// (LLViewerInventoryItem, which the viewer really builds, adds a little on top of 2.)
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
#include "llinventory.h"
#include "llassettype.h"
#include "llinventorytype.h"
#include "llpermissions.h"

static double now() { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

int main(int argc, char** argv) {
    int N = argc > 1 ? atoi(argv[1]) : 200000;
    std::mt19937_64 rng(7);
    auto uuid = [&] { LLUUID u; for (int i = 0; i < UUID_BYTES; i++) u.mData[i] = (U8)rng(); return u; };
    static const char* names[] = { "Shirt", "Hair - Long (blonde)", "Landscaping notes", "Boots v2", "Poseball", "Texture 1024", "Animation walk", "Script: door", "Sound click" };
    static const LLAssetType::EType types[] = { LLAssetType::AT_CLOTHING, LLAssetType::AT_BODYPART, LLAssetType::AT_NOTECARD, LLAssetType::AT_OBJECT, LLAssetType::AT_TEXTURE, LLAssetType::AT_ANIMATION, LLAssetType::AT_LSL_TEXT, LLAssetType::AT_SOUND };
    static const LLInventoryType::EType itypes[] = { LLInventoryType::IT_WEARABLE, LLInventoryType::IT_WEARABLE, LLInventoryType::IT_NOTECARD, LLInventoryType::IT_OBJECT, LLInventoryType::IT_TEXTURE, LLInventoryType::IT_ANIMATION, LLInventoryType::IT_LSL, LLInventoryType::IT_SOUND };
    std::vector<LLUUID> parents; for (int i = 0; i < 200; i++) parents.push_back(uuid());
    LLUUID me = uuid();

    LLSD items = LLSD::emptyArray();
    for (int i = 0; i < N; i++) {
        int k = rng() % 8;
        LLPermissions perm; perm.init(me, me, LLUUID::null, LLUUID::null);
        perm.initMasks(PERM_ALL, PERM_ALL, PERM_ALL, PERM_ALL, PERM_ALL);
        LLSaleInfo sale; 
        LLPointer<LLInventoryItem> it = new LLInventoryItem(uuid(), parents[rng() % parents.size()], perm, uuid(), types[k], itypes[k],
            std::string(names[rng() % 9]) + " " + std::to_string(i), (rng() & 3) ? "" : "a description of this item", sale, 0, (S32)(1.6e9 + (rng() % 100000000)));
        items.append(it->asLLSD());
    }
    LLSD inventory; inventory["categories"] = LLSD::emptyArray(); inventory["items"] = items;
    std::ostringstream os; LLSDSerialize::toBinary(inventory, os);
    std::string file = os.str();
    printf("synthetic cache: %d items, %.1f MB\n", N, file.size() / 1e6);

    double best_p = 1e9, best_f = 1e9; size_t sink = 0;
    for (int rep = 0; rep < 3; rep++) {
        std::istringstream is(file);
        LLSD parsed; double t0 = now();
        LLPointer<LLSDParser> parser = new LLSDBinaryParser();
        parser->parse(is, parsed, LLSDSerialize::SIZE_UNLIMITED);
        double t1 = now();
        std::vector<LLPointer<LLInventoryItem>> out; out.reserve(N);
        const LLSD& arr = parsed["items"];
        for (auto i = arr.beginArray(); i != arr.endArray(); ++i) {
            LLPointer<LLInventoryItem> p = new LLInventoryItem; if (p->fromLLSD(*i)) out.push_back(p);
        }
        double t2 = now();
        best_p = std::min(best_p, t1 - t0); best_f = std::min(best_f, t2 - t1); sink += out.size();
        // free everything inside the timed region? The viewer keeps these alive; teardown is not counted.
    }
    printf("stage 1  LLSDBinaryParser (file -> LLSD)       %8.1f ms\n", best_p * 1e3);
    printf("stage 2  fromLLSD + new item per entry          %8.1f ms\n", best_f * 1e3);
    printf("total                                           %8.1f ms   (%zu items)\n", (best_p + best_f) * 1e3, sink / 3);
}
