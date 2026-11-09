/**
 * @file llinventorygoose.cpp
 * @brief Optional Goose fast path for decoding the inventory cache (see llinventorygoose.h).
 */
#include "linden_common.h"

#if LL_GOOSE

#include "llinventorygoose.h"

#include <atomic>
#include <mutex>
#include <thread>

extern "C" {
#include "goose_inv.h"
}

static_assert(sizeof(ItemRec_g) == sizeof(LLInventoryFlatItem),
              "LLInventoryFlatItem must match ItemRec in goose/inventory/inv_decode.goose");

namespace
{
    // The Goose runtime keeps per-thread state and may be started once, so every call
    // has to come from the thread that started it: the first caller.
    std::mutex sInitMutex;
    std::thread::id sOwner;
    bool sStarted = false;                              // guarded by sInitMutex
    std::atomic<bool> sReady{false};
}

namespace LLInventoryGoose
{
    bool decode(const U8* data, size_t size, std::vector<LLInventoryFlatItem>& recs,
                S64& cat_begin, S64& cat_end)
    {
        if (size == 0 || size > 0x7fffffffu) return false;
        if (!sReady.load())
        {
            std::lock_guard<std::mutex> lock(sInitMutex);
            if (sStarted) return false;                 // another thread started (or is starting) Goose
            sStarted = true;
            sOwner = std::this_thread::get_id();
            goose_init(0, nullptr);
            sReady.store(true);
        }
        if (std::this_thread::get_id() != sOwner) return false;

        gs_i64 meta[3] = { -1, -1, -1 };
        sl_u8 in{ const_cast<U8*>(data), (gs_i64)size };
        // First call with no room only reports how many items there are.
        if (goose_inv_decode(in, sl_ItemRec_g{ nullptr, 0 }, sl_i64{ meta, 3 }) != -2) return false;
        recs.resize((size_t)meta[0]);
        gs_i64 n = goose_inv_decode(in, sl_ItemRec_g{ reinterpret_cast<ItemRec_g*>(recs.data()), (gs_i64)recs.size() },
                                    sl_i64{ meta, 3 });
        if (n < 0) { recs.clear(); return false; }
        cat_begin = meta[1];
        cat_end = meta[2];
        return true;
    }
}

#endif // LL_GOOSE
