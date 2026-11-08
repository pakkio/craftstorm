# Goose in the viewer: what was measured

Goose compiler: aardappel/goose built from source; C output built with gcc -O2.
Numbers are from one WSL2 machine, best of several runs.

## Binary LLSD parsing (goose/llsd_binary.goose)
Against the real LLSDBinaryParser (llcommon built from this tree):

| | original | Goose | speedup |
|---|---|---|---|
| index only (flat node table, no LLSD built) | 13.1 ms | 1.8 ms | 7.4x |
| end to end, small docs (~75 B x 20000) | 13.1 ms | 9.6 ms | 1.36x |
| end to end, large docs (~100 KB x 60) | 36.0 ms | 30.6 ms | 1.18x |

Output is identical to the original on all sampled documents (compared as
notation text, plus the parse count). The cost left after indexing is building
the LLSD object tree, which every caller needs.

Quirk preserved: the original reads a date's double raw (no byte swap), unlike
reals. A first version assumed both were big-endian and was caught by comparing
against the real parser.

## Why it is not wired in
- The generated Goose runtime keeps per-thread state; goose_init may be called
  once, and calls must come from that thread. The viewer parses LLSD on several
  threads, so calls would have to be handed to one Goose thread.
- A mutex+condvar round trip to a worker thread measured 19-25 us per call. A
  small document takes ~0.65 us to parse; a 100 KB one saves ~90 us, of which a
  quarter goes to the handoff.
- Net gain on the parse step is ~1.1x-1.3x, before any effect on total mesh
  load time (dominated by network and zlib).

llsdgoose.{h,cpp} in indra/llcommon is the bridge; it compiles only with
LL_GOOSE=1 and is otherwise a stub. Nothing calls it.

## Other candidates examined (not ported)
- llbvhloader.cpp: one-off import of a user-supplied file (APR file reads,
  sscanf, LLQuaternion keyframes, alias/translation tables). Runs rarely; speed
  is irrelevant.
- lltemplatemessagereader.cpp: per-packet, but each packet is tens to hundreds
  of bytes decoded into std::map-based LLMsgData/LLMsgBlkData keyed by interned
  string pointers. The work is below the cost of one cross-thread call.
- LLVolume::unpackVolumeFacesInternal: flat u16->float SSE kernel; Goose has no
  advantage on those.

## Bulk-step candidate: inventory cache load (LLInventoryModel::loadFromFile)
Profile (goose/inventory/inv_profile.cpp): 200,000 synthetic items written with the
viewer's own asLLSD + LLSDBinaryFormatter (114 MB), loaded the way loadFromFile does:

| stage | time |
|---|---|
| 1. LLSDBinaryParser, file -> one LLSD | 424 ms (73%) |
| 2. fromLLSD + new item per entry (LLInventoryItem; the viewer's subclass adds a little) | 157 ms (27%) |
| total | 581 ms |

Why this one fits Goose where the per-call parsers did not: it is one call on one
thread at login (no handoff cost), the input is a single large byte buffer, the
cost is allocation-heavy (millions of small LLSD nodes and map lookups), and the
result is a flat list of records that the C++ side can turn into objects directly,
skipping LLSD altogether. Not yet implemented; the projected gain is an estimate.
