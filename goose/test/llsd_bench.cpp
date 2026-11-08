// Round-trip test and benchmark for goose/llsd_binary.goose.
//   1. build random LLSD trees, serialize them in the binary wire format
//   2. index them with Goose, walk the node table, re-serialize, compare bytes
//   3. time Goose indexing vs. an idiomatic C++ tree parser (a stand-in for
//      LLSD: std::map / std::vector / std::string nodes).
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <random>
#include <string>
#include <vector>
#include "../goose_llsd.h"

typedef gs_i64 i64;
struct LNode { uint32_t tag, a, b, c; uint64_t v; };
static_assert(sizeof(LNode) == 24, "layout");

// ---------- generator / serializer ----------
static std::mt19937_64 rng(12345);
static void put32(std::string& s, uint32_t v) { for (int i = 3; i >= 0; --i) s += char(v >> (8 * i)); }
static void put64(std::string& s, uint64_t v) { for (int i = 7; i >= 0; --i) s += char(v >> (8 * i)); }
static void gen(std::string& s, int depth) {
    int kind = rng() % (depth > 0 ? 10 : 8);
    switch (kind) {
    case 0: s += '!'; break;
    case 1: s += '0'; break;
    case 2: s += '1'; break;
    case 3: s += 'i'; put32(s, (uint32_t)rng()); break;
    case 4: if (rng() & 1) { s += 'r'; put64(s, rng()); } else { s += 'd'; uint64_t b = rng(); for (int i = 0; i < 8; i++) s += char(b >> (8 * i)); } break;   // 'd' is raw little-endian
    case 5: s += 'u'; for (int i = 0; i < 16; i++) s += char(rng()); break;
    case 6: case 7: {
        s += "slb"[rng() % 3]; uint32_t n = rng() % 24; put32(s, n);
        for (uint32_t i = 0; i < n; i++) s += char('a' + rng() % 26);
        break; }
    case 8: { s += '['; uint32_t n = rng() % 6; put32(s, n);
        for (uint32_t i = 0; i < n; i++) gen(s, depth - 1); s += ']'; break; }
    default: { s += '{'; uint32_t n = rng() % 6; put32(s, n);
        for (uint32_t i = 0; i < n; i++) {
            s += 'k'; uint32_t kl = 3 + rng() % 8; put32(s, kl);
            for (uint32_t j = 0; j < kl; j++) s += char('a' + rng() % 26);
            gen(s, depth - 1);
        }
        s += '}'; break; }
    }
}

// ---------- re-serialize from the Goose node table ----------
static size_t reser(const std::string& in, const LNode* n, size_t i, std::string& out) {
    const LNode& x = n[i];
    out += char(x.tag);
    switch (x.tag) {
    case 'i': put32(out, (uint32_t)x.v); return i + 1;
    case 'r': put64(out, x.v); return i + 1;
    case 'd': for (int k = 0; k < 8; k++) out += char(x.v >> (8 * k)); return i + 1;
    case 'u': out.append(in, x.a, 16); return i + 1;
    case 's': case 'l': case 'b': put32(out, x.b); out.append(in, x.a, x.b); return i + 1;
    case '[': { put32(out, x.a); size_t j = i + 1;
        for (uint32_t k = 0; k < x.a; k++) j = reser(in, n, j, out);
        out += ']'; return j; }
    case '{': { put32(out, x.a); size_t j = i + 1;
        for (uint32_t k = 0; k < x.a; k++) {
            const LNode& key = n[j]; out += 'k'; put32(out, key.b); out.append(in, key.a, key.b);
            j = reser(in, n, j + 1, out);
        }
        out += '}'; return j; }
    default: return i + 1;
    }
}

// ---------- idiomatic C++ reference parser (tree of owning nodes) ----------
struct Val;
using ValP = std::unique_ptr<Val>;
struct Val {
    char t = '!'; int32_t i = 0; double r = 0; std::string s;
    std::vector<ValP> arr; std::map<std::string, ValP> map;
};
static uint32_t rd32(const unsigned char*& p) { uint32_t v = (p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]; p += 4; return v; }
static ValP parse(const unsigned char*& p, const unsigned char* end) {
    auto v = std::make_unique<Val>(); v->t = *p++;
    switch (v->t) {
    case 'i': v->i = (int32_t)rd32(p); break;
    case 'r': case 'd': { uint64_t b = 0; for (int k = 0; k < 8; k++) b = (b << 8) | *p++; memcpy(&v->r, &b, 8); break; }
    case 'u': v->s.assign((const char*)p, 16); p += 16; break;
    case 's': case 'l': case 'b': { uint32_t n = rd32(p); v->s.assign((const char*)p, n); p += n; break; }
    case '[': { uint32_t n = rd32(p); for (uint32_t k = 0; k < n; k++) v->arr.push_back(parse(p, end)); p++; break; }
    case '{': { uint32_t n = rd32(p);
        for (uint32_t k = 0; k < n; k++) { p++; uint32_t kl = rd32(p); std::string key((const char*)p, kl); p += kl; v->map[key] = parse(p, end); }
        p++; break; }
    }
    return v;
}
static size_t count(const Val& v) { size_t c = 1; for (auto& a : v.arr) c += count(*a); for (auto& m : v.map) c += count(*m.second); return c; }

static double now() { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

int main(int argc, char** argv) {
    goose_init(argc, argv);
    // ---- correctness ----
    int bad = 0, total = 2000;
    for (int t = 0; t < total; t++) {
        std::string s; gen(s, 5);
        std::vector<LNode> nodes(s.size() + 1);
        i64 consumed = 0;
        sl_u8 in{(uint8_t*)s.data(), (i64)s.size()};
        i64 n = goose_llsd_binary_index(in, sl_LNode_g{(LNode_g*)nodes.data(), (i64)nodes.size()}, sl_i64{&consumed, 1}, 0);
        std::string back;
        if (n > 0) reser(s, nodes.data(), 0, back);
        if (n <= 0 || back != s || consumed != (i64)s.size()) { if (bad++ < 3) printf("MISMATCH case %d n=%lld\n", t, (long long)n); }
    }
    // malformed input must be rejected, never crash
    int rejected = 0;
    for (int t = 0; t < 2000; t++) {
        std::string s; gen(s, 5);
        if (s.size() > 4) s.resize(rng() % s.size());        // truncate
        else s += '?';
        std::vector<LNode> nodes(s.size() + 1); i64 consumed = 0;
        i64 n = goose_llsd_binary_index(sl_u8{(uint8_t*)s.data(), (i64)s.size()}, sl_LNode_g{(LNode_g*)nodes.data(), (i64)nodes.size()}, sl_i64{&consumed, 1}, 0);
        if (n < 0) rejected++;
    }
    printf("roundtrip: %d/%d ok;  truncated/garbage inputs rejected: %d/2000 (rest were valid prefixes)\n", total - bad, total, rejected);

    // ---- benchmark: many ~mesh-header-sized documents ----
    std::vector<std::string> docs; size_t bytes = 0;
    for (int i = 0; i < 20000; i++) { std::string s; gen(s, 6); if (s[0] != '{' && s[0] != '[') { i--; continue; } bytes += s.size(); docs.push_back(std::move(s)); }
    std::vector<LNode> buf; size_t sink = 0;
    for (int rep = 0; rep < 2; rep++) {
        double t0 = now();
        for (auto& d : docs) {
            const unsigned char* p = (const unsigned char*)d.data();
            auto v = parse(p, p + d.size()); sink += count(*v);
        }
        double t1 = now();
        for (auto& d : docs) {
            if (buf.size() < d.size() + 1) buf.resize(d.size() + 1);
            i64 c = 0;
            i64 n = goose_llsd_binary_index(sl_u8{(uint8_t*)d.data(), (i64)d.size()}, sl_LNode_g{(LNode_g*)buf.data(), (i64)buf.size()}, sl_i64{&c, 1}, 0);
            sink += n;
        }
        double t2 = now();
        if (rep) printf("%zu docs, %.1f MB:  C++ tree parse %.1f ms   Goose index %.1f ms   speedup %.1fx   (sink %zu)\n",
                        docs.size(), bytes / 1e6, (t1 - t0) * 1e3, (t2 - t1) * 1e3, (t1 - t0) / (t2 - t1), sink);
    }
    goose_exit();
    return bad ? 1 : 0;
}
