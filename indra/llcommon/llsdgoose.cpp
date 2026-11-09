/**
 * @file llsdgoose.cpp
 * @brief Optional Goose fast path for binary LLSD parsing (see llsdgoose.h).
 */
#include "linden_common.h"

#if LL_GOOSE

#include "llsdgoose.h"
#include "llsdserialize.h"

#include <vector>
#include <cstring>

extern "C" {
#include "goose_llsd.h"
}

namespace
{
    // Mirrors the generated LNode_g (24 bytes, no padding).
    struct LNode { U32 tag, a, b, c; U64 v; };
    static_assert(sizeof(LNode) == 24, "LNode layout must match llsd_binary.goose");

    struct Converter
    {
        const U8* in;
        const LNode* n;
        S32 values = 0;    // counts what LLSDParser::parse counts: values, not keys

        // Builds the value at node `i` into `out`; returns the index after its subtree.
        size_t build(LLSD& out, size_t i)
        {
            const LNode& x = n[i];
            ++values;
            switch (x.tag)
            {
            case '!': out.clear(); return i + 1;
            case '0': out = false; return i + 1;
            case '1': out = true; return i + 1;
            case 'i': out = (S32)(U32)x.v; return i + 1;
            case 'r': { F64 d; U64 bits = x.v; memcpy(&d, &bits, sizeof d); out = d; return i + 1; }
            case 'd': { F64 d; U64 bits = x.v; memcpy(&d, &bits, sizeof d); out = LLDate(d); return i + 1; }
            case 'u': { LLUUID id; memcpy(id.mData, in + x.a, UUID_BYTES); out = id; return i + 1; }
            case 's': out = std::string((const char*)in + x.a, x.b); return i + 1;
            case 'l': out = LLURI(std::string((const char*)in + x.a, x.b)); return i + 1;
            case 'b': out = LLSD::Binary(in + x.a, in + x.a + x.b); return i + 1;
            case '[':
            {
                out = LLSD::emptyReservedArray(x.a);
                size_t j = i + 1;
                for (U32 k = 0; k < x.a; ++k)
                {
                    LLSD child;
                    j = build(child, j);
                    out.append(std::move(child));
                }
                return j;
            }
            case '{':
            {
                out = LLSD::emptyMap();
                size_t j = i + 1;
                for (U32 k = 0; k < x.a; ++k)
                {
                    const LNode& key = n[j];
                    std::string name((const char*)in + key.a, key.b);
                    LLSD child;
                    j = build(child, j + 1);
                    out.insert(std::move(name), std::move(child));
                }
                return j;
            }
            }
            return i + 1;   // unreachable: the indexer only emits the tags above
        }
    };
}

namespace LLSDGoose
{
    bool parseBinary(LLSD& out, const U8* data, size_t size,
                     llssize max_bytes, S32 max_depth, S32& parse_count)
    {
        // A size limit smaller than the buffer could make the original parser
        // fail part way; let it decide.
        if (size == 0 || size > 0x7fffffffu) return false;
        if (max_bytes >= 0 && (llssize)size > max_bytes) return false;

        static bool initialized = (goose_init(0, nullptr), true);
        (void)initialized;

        // Every value takes at least one input byte, so size+1 records always fit.
        static thread_local std::vector<LNode> nodes;
        if (nodes.size() < size + 1) nodes.resize(size + 1);

        gs_i64 consumed = 0;
        gs_i64 count = goose_llsd_binary_index(
            sl_u8{ const_cast<U8*>(data), (gs_i64)size },
            sl_LNode_g{ reinterpret_cast<LNode_g*>(nodes.data()), (gs_i64)nodes.size() },
            sl_i64{ &consumed, 1 }, max_depth);
        if (count <= 0) return false;

        Converter c{ data, nodes.data() };
        LLSD result;
        c.build(result, 0);
        out = std::move(result);
        parse_count = c.values;
        return true;
    }
}

#endif // LL_GOOSE
