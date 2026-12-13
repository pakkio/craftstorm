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
#include "llsdgoose.h"

static std::mt19937_64 rng(12345);
static void put32(std::string& s, uint32_t v) { for (int i = 3; i >= 0; --i) s += char(v >> (8 * i)); }
static void put64(std::string& s, uint64_t v) { for (int i = 7; i >= 0; --i) s += char(v >> (8 * i)); }
static void gen(std::string& s, int depth) {
    int kind = rng() % (depth > 0 ? 10 : 8);
    switch (kind) {
    case 0: s += '!'; break; case 1: s += '0'; break; case 2: s += '1'; break;
    case 3: s += 'i'; put32(s, (uint32_t)rng()); break;
    case 4: s += (rng() & 1 ? 'r' : 'd'); put64(s, rng() & 0x3fffffffffffffffULL); break;   // avoid NaN payload compares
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
    std::vector<std::string> docs; size_t bytes = 0;
    for (int i = 0; i < 20000; i++) { std::string s; gen(s, 6); if (s[0] != '{' && s[0] != '[') { i--; continue; } bytes += s.size(); docs.push_back(std::move(s)); }
    // sanity: the real parser accepts these docs
    int okc = 0;
    for (size_t i = 0; i < 200; i++) { std::istringstream is(docs[i]); LLSD d; LLPointer<LLSDBinaryParser> bp = new LLSDBinaryParser; if (bp->parse(is, d, docs[i].size()) > 0) okc++; }
    printf("real parser accepted %d/200 sample docs\n", okc);
    size_t sink = 0;
    // ---- end to end: what a caller that needs an LLSD actually gets ----
    auto run = [&](const char* name, std::vector<std::string>& ds) {
        size_t b = 0; for (auto& d : ds) b += d.size();
        int mism = 0;
        double best_o = 1e9, best_g = 1e9;
        for (int rep = 0; rep < 5; rep++) {
            double t0 = now();
            for (auto& d : ds) { std::istringstream is(d); LLSD out; LLPointer<LLSDBinaryParser> bp = new LLSDBinaryParser; bp->parse(is, out, d.size()); sink += out.size(); }
            double t1 = now();
            for (auto& d : ds) { LLSD out; S32 pc = 0; if (!LLSDGoose::parseBinary(out, (const U8*)d.data(), d.size(), -1, -1, pc)) mism++; sink += out.size(); }
            double t2 = now();
            best_o = std::min(best_o, t1 - t0); best_g = std::min(best_g, t2 - t1);
        }
        // equivalence: same LLSD (compare notation text) for a sample
        int diff = 0;
        for (size_t i = 0; i < ds.size() && i < 300; i++) {
            std::istringstream is(ds[i]); LLSD a; LLPointer<LLSDBinaryParser> bp = new LLSDBinaryParser; S32 pa = bp->parse(is, a, ds[i].size());
            LLSD g; S32 pg = 0; LLSDGoose::parseBinary(g, (const U8*)ds[i].data(), ds[i].size(), -1, -1, pg);
            std::ostringstream sa, sg; LLSDSerialize::toNotation(a, sa); LLSDSerialize::toNotation(g, sg);
            if (sa.str() != sg.str() || pa != pg) { if (diff++ < 2) { printf("DIFF doc %zu: parse_count orig %d goose %d\n  orig : %.300s\n  goose: %.300s\n", i, pa, pg, sa.str().c_str(), sg.str().c_str()); } }
        }
        printf("%-22s %6zu docs %7.2f MB: original %8.2f ms   goose+convert %8.2f ms   speedup %.2fx   declined %d  differing %d/300\n",
               name, ds.size(), b / 1e6, best_o * 1e3, best_g * 1e3, best_o / best_g, mism, diff);
    };
    run("small docs (~75 B)", docs);
    std::vector<std::string> big;   // mesh-LoD sized: a map holding thousands of items
    for (int i = 0; i < 60; i++) { std::string s = "["; std::string body; uint32_t n = 3000; for (uint32_t k = 0; k < n; k++) gen(body, 5);
        s += char(n >> 24); s += char(n >> 16); s += char(n >> 8); s += char(n); s += body; s += ']'; big.push_back(std::move(s)); }
    run("large docs (~100 KB)", big);
}
