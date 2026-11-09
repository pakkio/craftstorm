/**
 * @file llinventorygoose.h
 * @brief Optional Goose fast path for decoding the inventory cache (see goose/inventory).
 *
 * Compiled in only with -DUSE_GOOSE=ON (LL_GOOSE=1). Without it decode() is an inline
 * stub that declines, so callers keep using their existing code and nothing changes.
 */
#ifndef LL_LLINVENTORYGOOSE_H
#define LL_LLINVENTORYGOOSE_H

#include <vector>
#include "stdtypes.h"
#include "llinventoryflat.h"

namespace LLInventoryGoose
{
#if LL_GOOSE
    // Decodes the binary-LLSD inventory document in [data, data+size) (the bytes after the
    // 4 byte cache version) into one flat record per item. On success returns true, `recs`
    // holds the items in file order and [cat_begin, cat_end) is the byte range of the
    // "categories" value (both -1 when there is none). Returns false when the input is not
    // understood, or when called from a thread other than the one Goose was started on; the
    // caller must then use its normal parser, which gives the authoritative result.
    bool decode(const U8* data, size_t size, std::vector<LLInventoryFlatItem>& recs,
                S64& cat_begin, S64& cat_end);
#else
    inline bool decode(const U8*, size_t, std::vector<LLInventoryFlatItem>&, S64&, S64&) { return false; }
#endif
}

#endif
