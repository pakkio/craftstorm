/**
 * @file llsdgoose.h
 * @brief Optional Goose fast path for binary LLSD parsing.
 *
 * Built only when the viewer is configured with -DUSE_GOOSE=ON (LL_GOOSE=1).
 * Without it parseBinary() is an inline stub that always declines, so callers
 * take their existing code path and nothing changes.
 */
#ifndef LL_LLSDGOOSE_H
#define LL_LLSDGOOSE_H

#include "llsd.h"

namespace LLSDGoose
{
#if LL_GOOSE
    // Parses one binary-LLSD value from [data, data+size) into `out`.
    // Returns true and sets `parse_count` (same meaning as LLSDParser::parse's
    // return value) on success. Returns false, leaving `out` untouched, when
    // the input is outside the fast path's grammar or violates a limit; the
    // caller must then use LLSDBinaryParser, which gives the authoritative
    // result (including the error behaviour).
    bool parseBinary(LLSD& out, const U8* data, size_t size,
                     llssize max_bytes, S32 max_depth, S32& parse_count);
#else
    inline bool parseBinary(LLSD&, const U8*, size_t, llssize, S32, S32&) { return false; }
#endif
}

#endif
