// Benchmark: goose binary-LLSD indexer vs. the viewer's real LLSDBinaryParser.
// Needs llcommon built (see build_real.sh). Same random docs as llsd_bench.cpp.
#include <chrono>
#include <cstdio>
#include <random>
#include <sstream>
#include <string>
#include <vector>
#include "llsd.h"
#include "llsdserialize.h"
#include "../goose_llsd.h"

typedef gs_i64 i64;
struct LNode { uint32_t tag, a, b, c; uint64_t v; };
static std::mt19937_64 rng(12345);
static void put32(std::string& s, uint32_t v) { for (int i = 3; i >= 0; --i) s += char(v >> (8 * i)); }
static void put64(std::string& s, uint64_t v) { for (int i = 7; i >= 0; --i) s += char(v >> (8 * i)); }
static void gen(std::string& s, int depth) {
    int kind = rng() % (depth > 0 ? 10 : 8);
    switch (kind) {
    case 0: s += '!'; break; case 1: s += '0'; break; case 2: s += '1'; break;
    case 3: s += 'i'; put32(s, (uint32_t)rng()); break;
    case 4: s += 'r'; put64(s, rng() & 0x3fffffffffffffffULL); break;   // avoid NaN payload compares
    case 5: s += 'u'; for (int i = 0; i < 16; i++) s += char(rng()); break;
    case 6: case 7: { s += "slb"[rng() % 3]; uint32_t n = rng() % 24; put32(s, n);
        for (uint32_t i = 0; i < n; i++) s += char('a' + rng() % 26); break; }
    case 8: { s += '['; uint32_t n = rng() % 6; put32(s, n); for (uint32_t i = 0; i < n; i++) gen(s, depth - 1); s += ']'; break; }
    default: { s += '{'; uint32_t n = rng() % 6; put32(s, n);
        for (uint32_t i = 0; i < n; i++) { s += 'k'; uint32_t kl = 3 + rng() % 8; put32(s, kl);
            for (uint32_t j = 0; j < kl; j++) s += char('a' + rng() % 26); gen(s, depth - 1); }
        s += '}'; break; }
    }
}
static double now() { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

int main(int argc, char** argv) {
    goose_init(argc, argv);
    std::vector<std::string> docs; size_t bytes = 0;
    for (int i = 0; i < 20000; i++) { std::string s; gen(s, 6); if (s[0] != '{' && s[0] != '[') { i--; continue; } bytes += s.size(); docs.push_back(std::move(s)); }
    // sanity: the real parser accepts these docs
    int okc = 0;
    for (size_t i = 0; i < 200; i++) { std::istringstream is(docs[i]); LLSD d; LLPointer<LLSDBinaryParser> bp = new LLSDBinaryParser; if (bp->parse(is, d, docs[i].size()) > 0) okc++; }
    printf("real parser accepted %d/200 sample docs\n", okc);
    std::vector<LNode> buf; size_t sink = 0;
    for (int rep = 0; rep < 3; rep++) {
        double t0 = now();
        for (auto& d : docs) { std::istringstream is(d); LLSD out; LLPointer<LLSDBinaryParser> bp = new LLSDBinaryParser; bp->parse(is, out, d.size()); sink += out.size(); }
        double t1 = now();
        for (auto& d : docs) {
            if (buf.size() < d.size() + 1) buf.resize(d.size() + 1);
            i64 c = 0;
            sink += goose_llsd_binary_index(sl_u8{(uint8_t*)d.data(), (i64)d.size()}, sl_LNode_g{(LNode_g*)buf.data(), (i64)buf.size()}, sl_i64{&c, 1});
        }
        double t2 = now();
        printf("rep %d: %zu docs %.1f MB:  real LLSDBinaryParser %.1f ms   Goose index %.1f ms   speedup %.1fx\n",
               rep, docs.size(), bytes / 1e6, (t1 - t0) * 1e3, (t2 - t1) * 1e3, (t1 - t0) / (t2 - t1));
    }
    printf("(sink %zu)\n", sink);
    goose_exit();
}
