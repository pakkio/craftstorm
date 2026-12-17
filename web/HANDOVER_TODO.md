# Web stability and performance handover

**Status 2026-11-06:** items 1-11, 13 and 14 below are implemented (the fix is present in the code, named in the table; each item's text is kept as the original problem statement). Item 12 was superseded: `assets/bvh.js` was rewritten and its queries go through `acceleratedRaycast` in world space, which handles scale. Item 15 is still open (`npm start` runs `bridge.js`). Both test suites pass at last run: 163 Node tests in 17 files (`npm test`) and 199 Python tests (`python -m pytest tests`).

| # | Where the fix lives |
|---|---|
| 1 | `runtime/bridge_client.js`: every socket callback starts with `if (this.socket !== socket) return;` |
| 2 | `voice/voice_client.js`: `_generation` is bumped on teardown and stale async work is dropped |
| 3 | `bridge.py`: `Session._background_tasks`, cancelled in `logout()` |
| 4 | `bridge.py`: `_schedule_browser_flush()` is called again when a flush finishes |
| 5 | `bridge.py`: `_handle_kill_object()` discards the ID from `_sent_to_browser` |
| 6 | `app.js`: cached prim materials are replaced, not mutated (`primMaterialCache`) |
| 7 | `app.js`: `tex.userData.reqState` (`deferred`, `failed-retryable`, ...); not extracted to `assets/texture_request_queue.js` |
| 8 | `app.js`: `pendingTextureUploadByTexture` |
| 9 | `app.js`: `mat.userData._texAnimOwn` for animated-material clones |
| 10 | `app.js`: `pendingSculptGeometryByKey` |
| 11 | `app.js`: instance groups track `liveCount` |
| 13 | `app.js`: `failMeshWorkerJobs()` settles pending jobs when the mesh worker fails |
| 14 | `app.js` and `assets/bvh.js`: `queueGeometryBVH` builds BVHs in idle slices |

This handover covers the issues found in the 2026-09-08 review. It is an implementation order, not a request to rewrite the renderer at once. The existing working tree is already dirty; preserve unrelated changes in `app.js`, `bridge.py`, and `assets/mesh_worker.js`.

The review found twelve reproduced defects plus one confirmed browser resource-lifetime problem. Existing suites passed before this handover was written:

- `npm test`
- `python3 -m unittest discover -s tests -v` (73 tests when this was written; 141 as of 2026-10-18; 199 as of 2026-11-06)

Temporary reproductions remain at `/tmp/craftstorm-review-repro.mjs` and `/tmp/craftstorm-review-server-repro.py`. Turn their cases into committed regression tests before deleting them.

## Recommended landing order

1. Fix stale WebSocket events, voice rejoin, and bridge command scheduling. These are correctness bugs with contained changes.
2. Fix texture-material mutation, texture queue state, and texture-upload staging. These affect normal rendering and can make content permanently wrong.
3. Fix sculpt-cache fan-out, instance-group bookkeeping, and BVH scale handling.
4. Add asset ownership, cache budgets, worker failure handling, and profiling. These are larger changes and should land behind measurable limits.

Avoid combining all of this into one change. Each item below has an independently testable acceptance condition.

## 1. Ignore callbacks from obsolete WebSockets

**Files:** `runtime/bridge_client.js`, `tests/browser_flows.test.mjs`

`BridgeClient.connect()` closes the previous socket, but its later `message`, `close`, and `error` callbacks remain installed. A delayed old message reaches the current queue and a delayed old close triggers application reconnect handling.

**Fix:** In every socket callback, first check `if (this.socket !== socket) return;`. Preserve the current socket's normal `onclose` behaviour. Ensure `connect()` also rejects or otherwise settles its promise if its own socket closes before opening.

**Regression test:** Connect socket A, connect socket B, then deliver a message and close event from A. Assert that B remains open, `onClose` was not called, and the queue remains empty.

## 2. Fix voice rejoin state transitions

**Files:** `voice/voice_client.js`, add a focused Node test

`VoiceClient.rejoin()` invokes `_teardown(true)` while `state === 'on'`, then calls `start()`. `start()` returns immediately for `on`, so the peer connection has been closed without a new negotiation.

**Fix:** Add a `rejoining` state or set `state = 'off'` after teardown and before `start()`. Use a monotonically increasing connection generation: capture it in async negotiation and capability callbacks; discard callbacks from earlier generations after stop/rejoin. This prevents a late old response from creating a stale call.

**Regression test:** Stub `_negotiate`, begin with an active call, call `rejoin()`, and assert one new negotiation and a live new peer connection. Also test that a late old response is ignored.

## 3. Let movement and control messages bypass slow voice capability calls

**Files:** `bridge.py`, `tests/test_agent_loops.py` or a new bridge dispatch test

`handle_ws_client()` awaits `dispatch()`. A `voice_cap` HTTP request can take up to 20 seconds; a stop-moving command already buffered on the same WebSocket waits behind it while the agent loop continues sending old movement keys.

**Fix:** Start capability proxies in session-owned tasks instead of awaiting them in the reader loop. Keep a `Session._background_tasks` set, remove completed tasks with callbacks, and cancel/await them in `logout()`. Continue to await state-changing operations that require ordering. Serialize `WSConn.send()` with an `asyncio.Lock`, since concurrent voice replies and updates can otherwise interleave WebSocket writes.

**Regression test:** Hold a fake `voice_cap` coroutine, send a `move` command after it, and assert that `session.keys` changes before releasing the voice request.

## 4. Make bridge browser flushing self-rescheduling

**Files:** `bridge.py`, bridge batching tests

`_flush_browser_updates()` swaps its dictionaries then awaits a WebSocket send. Updates that arrive during that await go into new dictionaries. `_schedule_browser_flush()` sees the old task still running, so it does nothing; when the task finishes, those updates can remain unsent forever.

**Fix:** In a `finally` block, clear the active-task reference and call `_schedule_browser_flush()` if either batch dictionary is nonempty. Alternatively, make one flush task loop until both queues are empty. Keep the 1/60 second coalescing delay only before the first batch; do not add a delay between already-pending batches.

**Regression test:** Block a fake `ws.send`, queue object 1, queue object 2 while the send is blocked, release it, and assert object 2 is sent in a later batch.

## 5. Remove killed IDs from the visibility set

**Files:** `bridge.py`, bridge visibility tests

`_handle_kill_object()` removes the object dictionary but leaves its local ID in `_sent_to_browser`. The visibility loop scans that tombstone forever.

**Fix:** Call `self._sent_to_browser.discard(local_id)` in `_handle_kill_object()`. Also discard IDs for missing objects while iterating `_sent_to_browser` as defensive cleanup.

**Regression test:** Seed an object and `_sent_to_browser`, process a kill packet, and assert neither contains the ID.

## 6. Never mutate cached shared materials

**Files:** `app.js`, preferably extract material-update logic into a small tested module

`makePrimMaterial()` caches materials, but the texture-update branch assigns directly to `mesh.material.map`. Two unrelated objects sharing the material therefore change together when one gets a new texture update.

**Fix:** Treat entries in `primMaterialCache` as immutable. When texture, colour, alpha, or UV transform changes, obtain the correct replacement from `makePrimMaterial()` and replace the object's material slot. Do not mutate `map`, `color`, `transparent`, `opacity`, or UV settings on a cached material.

For per-face arrays, create a new material array only for changed faces. Preserve dedicated texture-animation materials; their static source should be replaced/rebuilt through their own path rather than directly assigning `map`.

**Regression test:** Create two meshes using one cached material, update texture only on one mesh, and assert the other mesh and the original cache entry retain their original map.

## 7. Give every texture request an explicit state

**Files:** `app.js`; consider extracting the queue into `assets/texture_request_queue.js`

At the 1,500-item queue cap, `enqueueTextureFetch()` drops the farthest item but leaves the texture cached as `ready: false`. Future close-up calls only alter priority and never enqueue it.

**Fix:** Store a request state such as `queued`, `inFlight`, `staged`, `ready`, `deferred`, or `failed` in texture metadata. On cap eviction, mark the texture `deferred`, remove its queue index, and leave waiters attached. A later `loadTexture()` must enqueue a deferred texture, especially when it becomes nearer.

Do not rely solely on booleans such as `ready` and `upgrading`; they cannot distinguish dropped work from in-flight work. Deduplicate only queued and in-flight requests.

**Queue CPU fix:** Only sort when at least one fetch slot is free. Mark priority ordering dirty on enqueue/priority changes, then sort once just before consuming an item. Better still, use a small number of priority buckets because priorities are integers 0–10.

**Regression tests:**

- Saturate all six slots, enqueue 1,501 unique textures, then request the evicted one at priority 0. Assert it is queued again.
- Assert saturated enqueue operations do not repeatedly sort a queue that cannot consume work.
- Confirm waiters execute exactly once after requeueing.

## 8. Correct texture upload staging

**Files:** `app.js`; ideally the same extracted texture module

`stageTextureUpload()` searches all entries with `findIndex()`, including the consumed prefix before `drainTextureUploadHead`. Replacing a texture that has already been uploaded closes its current ImageBitmap and stores a replacement before the cursor, where it will never be drained.

**Fix:** Maintain `pendingTextureUploadByTexture: Map<Texture, entry>` only for entries at or after the drain head. Delete the map entry immediately before applying/skipping each upload. Alternatively, search from `drainTextureUploadHead`, never replace a consumed entry, and compact promptly.

Close a bitmap only when it is superseded before upload or when its texture is finally evicted. Never close `tex.image` until a new image has been applied successfully and no texture clone shares that source.

**Regression test:** Stage ten images, drain eight, stage a higher-resolution replacement for one of the eight, drain again, and assert the replacement becomes `tex.image`.

## 9. Fix texture and animated-material ownership

**Files:** `app.js`

`textureCache`, `primMaterialCache`, `sculptGeoCache`, and `meshAssetCache` are unbounded for the browser session. Animated material clones also inherit `userData.shared` from their source material, causing `disposePrimMaterial()` to skip their disposal.

**Immediate correctness fix:** After `const mat = cur.clone()` in `ensureTexAnimMaterials()`, set `mat.userData.shared = false` and `mat.userData._texAnimOwn = true`. On stopping animation, changing a face, or killing an object, dispose the owned material and its owned texture clone. Remove that clone from `textureClones` or replace its array with a compacted live list.

**Cache design:** Add byte-aware LRU budgets, not only entry counts. Track:

- decoded texture bytes: width × height × 4, plus mipmap estimate;
- geometry attribute and index buffer bytes;
- serialized mesh-data bytes;
- live consumer count for each cached texture/material/geometry.

Evict only unused resources. For texture eviction: remove from `textureCache`, dispose clones, dispose the Three.js texture, then call `ImageBitmap.close()` for the final source image. `Texture.dispose()` does not close an ImageBitmap itself. Keep IndexedDB as the reload cache; it is separate from the live GPU/CPU cache.

Start with observable limits behind query params or settings, e.g. 256 MiB texture GPU estimate and 128 MiB geometry estimate. Record hit, miss, eviction, estimated-byte, and failed-eviction counters in the HUD/diagnostics before tuning defaults.

**Regression tests:** One test for owned animated material disposal; one for eviction only after all live consumers are released. Browser integration is best for confirming `renderer.info.memory` trends.

## 10. Coalesce concurrent sculpt cache reads

**Files:** `app.js`

Two meshes requesting the same IndexedDB sculpt record can run concurrent `geoDbGet()` calls. The first callback fills `sculptGeoCache`; the second sees the cache filled and returns without applying geometry to its own mesh.

**Fix:** Create `pendingSculptGeometryByKey: Map<cacheKey, Promise<BufferGeometry>>`. All meshes await the same promise, then each live mesh receives its own geometry clone or a safe shared immutable geometry. Validate the mesh is still the current object before attaching. Use the same key for IndexedDB hits, worker builds, and image fetch fan-out.

**Regression test:** Start two requests for the same cached sculpt, resolve both reads, and assert both meshes leave their placeholders.

## 11. Make instance groups dense and disposable

**Files:** `app.js`

Groups use `InstancedMesh.count = capacity`, initially 64, and clear removed instances with a zero matrix. Empty slots are still drawn and add an origin contribution to the group bounding sphere. Empty groups remain in the scene.

**Fix:** Keep live instances packed in `[0, liveCount)`. On removal, move the final live instance into the freed index; update `instanceOf` and `idByIndex`; set `mesh.count = liveCount`. Capacity can still grow geometrically, but it is storage capacity only. After `liveCount === 0`, remove the mesh from the scene, dispose its instance buffer/material only if group-owned, and remove the group map entry.

If dense compaction conflicts with transform updates, use an active-index list plus a compact rebuild during the budgeted sync pass. Do not use zero-matrix holes as persistent inactive instances.

**Regression test:** One object should render with count 1 and a tight sphere; deleting it should remove the group from scene and `instanceGroups`.

## 12. Correct BVH ray distance under small and nonuniform scale

**Files:** `assets/bvh.js`, `tests/browser_flows.test.mjs`

`raycastMeshBVH()` clamps the local range using a minimum scale of 0.125. Heavy meshes scaled below that can miss collisions and picks even when Three.js detects an intersection.

**Fix:** Transform the ray direction with the inverse world matrix without normalizing it. Keep the resulting local-direction length `k`; normalize for traversal and set `localFar = worldFar * k`. World distances must still be checked after transforming hits back. Reject singular/nonfinite transforms explicitly.

**Regression test:** A DoubleSide heavy sphere at uniform scale 0.05 must return the same nearest-hit result through accelerated and regular Three.js raycasts.

## 13. Make asset workers fail all outstanding jobs cleanly

**Files:** `app.js`

When `meshBuildWorker` or a geometry worker fails, current pending promises remain unresolved and keep callbacks and meshes alive. A scene can retain placeholders and leak these references.

**Fix:** Store pending jobs by worker as `{resolve, reject, payload}`. On worker error, remove all jobs assigned to that worker; either reject them so callers attach synchronous fallback, or retry once on a surviving worker. Never leave promises pending. Add queue depth and oldest-job age to diagnostics.

**Regression test:** Simulate a worker error with a pending job; assert the caller settles and the pending map is empty.

## 14. Move expensive BVH creation off the render path

**Files:** `assets/bvh.js`, worker code, `app.js`

The first query of a heavy mesh builds its BVH synchronously. An isolated 65,024-triangle build took roughly 225–280 ms, enough to cause a visible freeze.

**Fix:** Queue BVH construction when heavy geometry is attached, build it in a worker, and use normal Three.js raycasts until the worker result arrives. Share BVHs for shared immutable geometry. Add cancellation when geometry is disposed or superseded.

**Acceptance measure:** First collision/pick on a newly loaded heavy asset must not produce a long main-thread task. Record BVH build milliseconds, queue depth, and fallback-raycast count.

## 15. Fix bridge transport/runtime parity before optimizing both paths

**Files:** `package.json`, `bridge.py`, `bridge.js`, documentation/tests

`npm start` runs `bridge.js`, while the reviewed Python path is `bridge.py`. They do not currently expose identical asset routes or texture-format behaviour. For example, the Node router does not pass edge/format texture parameters through in the reviewed version.

**Decision required before major bridge work:** Either declare Python the supported runtime and remove/document the Node path as experimental, or create route/response parity tests and maintain both implementations. Do not claim a Python bridge optimization improves `npm start` until this is settled.

## Bridge CPU: the csfast C extension (status 2026-10-18)

**Files:** `csfast.c`, `setup_fast.py`, `Makefile`/`justfile` (`build-fast`, `clean-fast`), `bridge.py`, `tests/test_csfast.py`

Done:

- `csfast` implements the bridge's hot byte-level and per-object functions in C: `bytes_to_uuid`, `terse_parse`, `pack_transform`, `te_extract` (texture ids, face colours and face texture transforms in one pass), `volume_params`, and the visibility loop's scans (`abs_pos`, `rebuild_cells`, `drop_scan`, `release_scan`).
- Each has a Python twin in `bridge.py` that is the reference and the automatic fallback when the module is not built, or when the C code meets unusual input (it returns `NotImplemented`). `tests/test_csfast.py` fuzzes C against Python, including damaged packets, NaN and rounding ties.
- Pure-Python changes: the recv loop keeps one persistent `add_reader` callback and drains queued datagrams with non-blocking `recv` (no selector round trip per packet), and `_handle_terse_update` updates the object dict in place instead of copying it. Windows' default `ProactorEventLoop` has no `add_reader`; there the loop falls back to `sock_recv` (`50f88d876f` -- before it, a natively run bridge or `desktop.py` received no sim packets at all).
- Build with `make build-fast` or `just build-fast`. Without it the bridge still runs, only slower.
- Measured (200 users, 10 shards, cold cache, 2 runs each, A/B against the previous commit with csfast built): bridge CPU 5.27-5.39 -> 4.71-4.84 cores (about -10%), median round trip 2.0-2.2 -> 1.5-1.7 ms, p95 unchanged (about 155 ms), no errors. Earlier step (8 shards): 5.1-5.25 -> 4.2-4.3 cores.
- The Cython build of all of `bridge.py` (`CRAFTSTORM_COMPILED=1`) gave no gain over plain Python: the time is in asyncio, dict churn and socket calls, not bytecode. Rewriting `Session` in C is not worth it.

Open:

- The C distance scans use `sqrt` of the squared sum, not `math.dist`, so a distance can differ in the last bit. Harmless for threshold tests and sorting; the test allows for it.
- Remaining hot spots from the last profile (py-spy on three shards): asyncio task creation per self position update (`ensure_future(to_browser)`), `to_browser` JSON encoding and websocket writes (~5%), `_extract_compressed_extras` (sound, light, flexible, name-value parsing), and the per-object dict built in `_parse_compressed_blob`. Profile again before moving anything else to C.
- Run `just build-fast` on every deploy host; the `.so` is git-ignored.
- Re-profile with: run `tests/loadtest/run.py --mode cluster --users 200 --shards 10`, then `py-spy record -d 20 -r 100 -f raw -p <shard pid>`.

## Texture decode at the served size (status 2026-10-19)

**Files:** `bridge.py` (`_decode_texture_raw`, `_decode_jpeg2000_reduced`, `_j2k_long_edge`), `j2k_lenient.py`, `tests/test_texture_decode.py` (`ReducedJpeg2000`)

Done (`4cbfc8ca33`):

- On a cold cache, J2K decode was the bridge's dominant CPU cost: every wavelet level was decoded, then the resize to `max_edge` (512) discarded 3/4 (1024px) or 15/16 (2048px) of the pixels. Now OpenJPEG decodes only the levels needed (`opj_set_decoded_resolution_factor`, capped by the codestream's own levels), as the viewer does at a discard level.
- Used only when at least one level is skipped; textures at or under ~2x `max_edge`, `format=sculpt` (geometry) and any failure keep the `imagecodecs` path.
- `j2k_lenient` also loads the `libopenjp2` bundled in the Linux `imagecodecs`/`Pillow` wheels, so no system package is needed. On Windows it uses the viewer build's `openjp2.dll`; without one the reduced path is simply skipped.
- `TEXTURE_CACHE_VERSION` was not bumped: cached entries are still correct, only the downscale filter differs.

Measured (WSL, no csfast; per texture, 1 process):

| Texture -> 512 | before | after |
| :--- | ---: | ---: |
| 512px | 42 ms | 40 ms (identical pixels) |
| 1024px | 179 ms | 48 ms (3.7x) |
| 2048px | 709 ms | 51 ms (13.8x) |

Load test, single process, cold cache:

| Scenario | before | after |
| :--- | :--- | :--- |
| 1 user (3 runs) | CPU 43-56 s, tex p95 1.1-1.6 s, mesh p95 0.6-0.9 s | CPU 16-18 s, tex p95 0.16-0.30 s, mesh p95 0.24-0.29 s |
| 50 users | CPU 177 s, tex p95 6.3 s, RTT p50 60 ms | CPU 58 s, tex p95 0.71 s, RTT p50 10 ms |
| 150 users | RTT p50 7.6 s, tex p95 7.8 s | RTT p50 4.7 s, tex p95 3.4 s (= warm-cache figure) |

Open:

- Quality trade-off: on natural/smooth images the result matches the old path (PSNR 43-46 dB). On 1px text/fine patterns the wavelet low band is slightly softer and shifted ~0.4 texel (vs an area-average reference: 18 dB against Lanczos' 27.5 dB); text stays legible. If that matters, decode one level less and let Lanczos do the last halving (2048px still ~3x faster, 1024px loses the gain).
- At 150 users a single process stays bound by its event loop even with a warm cache: use the cluster. Not addressed by this change.
- Single runs except the 1-user case; no variance figures for 50/150 users.

## Security and reliability follow-ups

Status 2026-11-06: the first and second bullets look fixed (`HTTPSConnection` is used in `bridge.py`; `LAST_LOGGED_IN_SESSION` remains only as a backwards-compatible alias, with a comment, for the per-session state). Not re-verified: the third to fifth bullets.

- Select `HTTPSConnection` for `https` capability URLs in `bridge.py`; it currently chooses port 443 but uses `HTTPConnection` in texture and voice paths.
- Preserve existing query parameters when adding `texture_id` or mesh IDs to capability URLs.
- Replace global `LAST_LOGGED_IN_SESSION` asset selection with a per-client/session route. The global can use one user's capability URL to serve another user.
- On a new browser login/reconnect, clear or explicitly revalidate old scene objects, terrain, and session state. Queue clearing alone does not remove already-rendered objects.
- Make full-frame screenshots and multi-read `readPixels()` diagnostics explicit debug actions. GPU-to-CPU readbacks synchronize the pipeline and should not run during normal play.

## Final validation checklist

For each landed task:

1. Add the focused regression test before or with the fix.
2. Run the focused test, then `npm test` and `python3 -m unittest discover -s tests -v` as applicable. After touching `csfast.c`, run `make build-fast` first so the C path is what gets tested. Run the Python suite on both Linux and Windows: the Windows asyncio loop lacks `add_reader`, and that regression passed every Linux test.
3. Perform a manual browser soak test: login, move across draw-distance boundaries, change textures, enable/disable voice, reconnect, and inspect HUD cache/queue counters.
4. Capture before/after measurements on the same scene and camera route: p50/p95/p99 frame time, draw calls, triangles, texture/geometry estimated bytes, cache evictions, queue depths, worker queue age, and long-task count.

Do not use a lower frame time alone as proof of correctness. Confirm that texture upgrades arrive, objects survive cache pressure, collision still hits small scaled heavy meshes, and voice rejoin produces a fresh connection.

## Touch controls, PWA and SimulatorFeatures (status 2026-11-03)

**Files:** `input/touch_controls.js`, `index.html`, `manifest.webmanifest`, `icons/`, `bridge.py`, `app.js`, `tests/touch_controls.test.mjs`, `tests/test_sim_features.py`

- `input/touch_controls.js`: on-screen thumb-stick, look pad and jump / fly / descend buttons. It drives the same `setMoveKey` / `setFlying` as the keyboard. Shown only on a coarse pointer (or `?touchui=1`) and while logged in; it releases every key when hidden.
- `index.html` now has a viewport meta (phones rendered at ~980px before), `manifest.webmanifest`, theme-color and apple-touch-icon / web-app meta tags. The bridge serves `.webmanifest` as `application/manifest+json`. There is no service worker, so it is installable but not offline. The icons are placeholders.
- `bridge.py` requests the `SimulatorFeatures` capability, fetches the region's map and forwards it to the browser as a `sim_features` message (LLSD converted to capped plain JSON). A failure is logged and never affects the session. `app.js` keeps the map in `window.simFeatures`.
- Open: replace the placeholder icons; decide whether a service worker is wanted; nothing consumes `window.simFeatures` yet.

## Viewer interactions, media and avatar smoothing (status 2026-11-06)

**Files:** `ui/media.js`, `ui/script_dialogs.js`, `app.js`, `assets/anim_clip.js`, `bridge.py`, `tests/media_picture.test.mjs`, `tests/script_dialogs.test.mjs`, `tests/anim_loop_seam.test.mjs`

- **Media on prims (MOAP) and panels:** clicking a media surface opens it full screen in a lightbox (`showFull` in `ui/media.js`). Esc closes it, a click on the margin closes it, and the lightbox ignores clicks for 400 ms after opening. A click on the image either touches the object (`onClick`) or opens the page in a new tab. Pictures use `PICTURE_BRIGHTNESS = 0.45`. A flat panel with a texture opens in the same lightbox (`viewTexture`), drawn through the texture's own UV transform (flip, repeat, offset, rotation). Opening that view is not a touch, so it no longer produces a second `llLoadURL` card. The click ray is built from the click position, not the last hover position.
- **Script dialogs (`ui/script_dialogs.js`, bridge handlers in `bridge.py`):** `llDialog` (ScriptDialog / ScriptDialogReply), `llTextBox`, permission requests (ScriptQuestion / ScriptAnswerYes), `llLoadURL` (LoadURL; a repeated offer of the same URL replaces the old card, only http and https are opened) and alert messages. Wired in `app.js` as the message types `script_dialog`, `script_question`, `load_url` and `alert`. `llLoadURL` was confirmed live; the others are not yet tested against a simulator.
- **Avatar lighting:** `AVATAR_FILL = 2.2` adds an emissive fill to avatar materials (`liftAvatarTrees()`, re-run every 30 frames), and each avatar mesh gets a fixed `renderOrder` so transparent worn layers stop swapping draw order while walking. Not tuned further since it was introduced.
- **Walking smoothness:** the frame clock takes the `requestAnimationFrame` timestamp. The displayed height follows the physics height with `HEIGHT_DAMP_RATE = 12`, switching to `AIRBORNE_DAMP_RATE = 30` above `AIRBORNE_SPEED = 1.5` m/s of vertical speed. Looping animations interpolate across the gap between their last and first key (`loopSeamU` in `assets/anim_clip.js`); the stock walk has no key at t=0, which caused a twitch every loop.
- **Running:** only Shift or a double-tap of W runs. Holding W walks, as on the desktop viewer.
- **Diagnostics:** `?debug` turns on `dbg()` and voice logging; without it the console stays quiet. In the console, `await craftJitter(5)` measures shake while moving (shape swaps, local moves, a frame-time histogram, avatar-versus-camera error), `craftBodies()` lists every skinned surface on your avatar, and `craftBodyToggle()` hides the baked system body to test whether it is a second body.
- **Textures:** a 204 from the bridge for a missing texture is treated as 404 and no longer logs a console error.

Open:

- Straps on the head and arms still flash while walking, and some see "the body painted twice". Measured: the camera and avatar heights agree exactly, there are no visibility flips, texture changes or scale changes, and `craftBodies()` shows only the system body. Untested explanations: a 144 Hz display showing held frames (the median frame is about 20.8 ms), and draw distance or detail level.
- Instant messages from friends and groups, and sending or receiving inventory items, are not handled: `_handle_im` needs the session from `AgentData.SessionID`, group chat needs `ChatterBoxInvitation` from the event queue, and the offer dialogs (inventory, lure, friendship) need accept and decline replies.
- Console warnings for the start-position number fields (password-manager prompts) are not fully suppressed.

Bridge changes need a restart that signs everyone out; client files are served `no-store`, so Ctrl+F5 is enough for those. Restart in tmux session `bridge`: end every process holding the bridge's output pipe (the main process, its multiprocessing workers and the resource tracker), not only the main one, then start `web/.venv/bin/python web/bridge.py` again. Killing only the main process leaves orphans that keep the pipe open and the site answers 503.


## Documents in inventory: PDF, Office, OpenDocument, text (status 2026-11-06)

**Files:** `ui/inventory.js`, `ui/doc_preview.js`, `bridge.py` (`upload_document`, `inv_document`, `/upload_document`, `/inv_document`), `index.html` (styles), `tests/doc_preview.test.mjs`, `tests/test_document_upload.py`, `tests/test_document_open.py`; native viewer: `indra/newview/fsdocumentopen.*`, `fsdocumenttype.*`, `tests/fsdocumenttype_test.cpp`, `llinventorybridge.cpp`, `llpanelobjectinventory.cpp`, four icons under `skins/default/textures/icons/`.

A craftsim grid keeps a PDF, docx, xlsx, pptx, odt, ods, odp or text file as a *Notecard*-typed inventory item. A document keeps the file's bytes and is named with its extension; a text file is a real notecard. Scripts read any of them with `osOcr`.

- **Upload (web viewer):** paperclip button in the inventory window. The browser asks the bridge over the websocket for a one-time token (`upload_document_begin`), then POSTs the file to `/upload_document?token=...` (a 10 MB websocket frame would be unmasked in pure Python with no size cap). The bridge asks the grid's `NewFileAgentInventory` capability for an uploader with `asset_type` and `inventory_type` set to `notecard`, then posts the bytes. The sim checks the content and adds the extension.
- **Icon:** an item whose name ends in `.pdf`, `.docx`, `.xlsx`, `.pptx`, `.odt`, `.ods` or `.odp` gets a document icon in both viewers (the grid cannot tell the viewer more than the name). A text file keeps the notecard icon and the notecard viewer.
- **Open, web viewer (double-click or View):** a large window. A PDF is shown by the browser's own viewer in an iframe. Word, Excel, PowerPoint and OpenDocument files are read and drawn in the page by `ui/doc_preview.js`: headings, paragraphs and tables; sheets with tabs; slides with Previous and Next. Pictures, charts and page layout are not shown, and spreadsheet values are as stored (a date is its serial number). **Open in a tab** (PDF) and **Download** stay available. The bridge fetches the asset over `ViewerAsset` (`notecard_id`), strips the notecard header the grid adds (`Text length` counts bytes), identifies the format from the content and serves the file on a link that lasts five minutes and can be fetched again (a PDF viewer asks more than once). A PDF is served inline and without `Content-Security-Policy: sandbox`, because Chrome will not start its PDF viewer under that header; every other format is an attachment under `sandbox`, with `nosniff`, and never as `text/html`.
- **Open, native viewer (double-click):** `FSDocumentOpen` requests the asset like the notecard floater does, strips the header, **checks that the content matches the name** (a legacy binary `.doc` renamed `.docx` would open in Word with macros), saves it under the cache's `documents` folder (earlier copies are deleted first), marks it as downloaded from the internet on Windows (Zone.Identifier, so Office opens it in Protected View) and opens it with the program the system uses for that type. The native viewer shows no preview of its own. The Linux and macOS launch paths (`xdg-open`, `open` through `LLProcess`) are written but have not been compiled or tried.
- **Untrusted files:** the web reader only unzips and tokenises XML (no DOMParser, no `innerHTML`; DTDs and entities beyond the five predefined ones refused; 20,000 parts, 64 MB per part, 256 MB unpacked, 5,000 rows, 200 columns, 500 slides).

Open:

- No preview of Word, Excel, PowerPoint or OpenDocument files in the native viewer (a system program opens them). A real renderer would need an embedded library.
- A document inside an object's contents opens in the native viewer by double-click; the web viewer's object-contents window still shows it as notecard text.
- The old binary formats `doc`, `xls`, `ppt` are neither previewed nor opened.

## PBR (glTF) materials (added 2026-12-15, v2.5.0)

- `bridge.py` reads material ids from extra param 0x80 and per-face overrides from `GenericStreamingMessage` (sent only because
  we request the `ModifyMaterialParams` capability), forwards them as `pbr` / `pbrOv`, and serves assets at `/material/<uuid>`.
- `assets/pbr_material.js` holds the pure parts (override merge, UV matrix, sky); `makePbrMaterial()` in `app.js` the rest.
- Texture ids with `#rgb` / `#lin` are the same asset without alpha, for colour and data maps, capped at 1024.
- Normal and ORM maps load only close by and never in VR (unless `?xrfull=1`). `?nopbr` turns PBR off.
- Not done: `doubleSided` is ignored (everything is drawn double-sided, as for ordinary prims); no reflection probes, surfaces
  reflect a small generated sky.

## Info bar, shortcuts, People/TP lures, C++-style voice, grid aliases & quick bar (2026-12-17, v2.6.0)

- **Top Info bar (`#hud` in `index.html`, `app.js`, `ui/windows.js`):** removed from the closable window list so it stays always visible in 2 compact rows on top once logged in (region, rounded coords, heading, `?` Controls drawer, `Tut` button, `⚙` Advanced drawer for Resolution/Detail/technical stats, Draw distance slider, and `3pm`/`Noon`/`Night`). Removed the redundant analog clock and compass tape canvases; technical telemetry rows only write DOM while Advanced is open.
- **Shortcuts (`app.js`, `index.html`):** `Ctrl+C` (with no text selection) opens Chat and focuses `#chat-input`; `Ctrl+F` opens **People** (`#nearby-av`); `Ctrl+M` / `M` opens the current-grid map; `Alt+T` opens the same-sim teleport modal (`#tp-prompt`); `Ctrl+B` returns to standard SL rear view (`resetCameraView`); `Alt+U` sends `/tut`.
- **Paged map & autocomplete (`ui/map.js`, `tests/map_pager.test.mjs`):** defaults to the current logged-in grid, paginates at 10 sims per page with Prev/Next, and autocompletes region names.
- **Nearby avatars & TP lure protocol (`bridge.py`, `app.js`, `tests/test_tp_lure.py`):** `StartLure` (`FREQ_LOW, 70`), `TeleportLureRequest` (`FREQ_LOW, 71`, `TELEPORT_FLAGS_VIA_LURE=4`), and `_handle_im` forwarding for dialogs 22/23/24/26 (`tp_offer`, `tp_request`, `tp_reply`). `#nearby-av` and `#tp-toast` support Send TP, Req/Accept TP, inline IM (with mic dictation), Voice IM, and See (live avatar camera orbit).
- **C++-style voice & bottom quick-action bar (`voice/voice_client.js`, `app.js`, `index.html`):** spatial voice auto-joins muted like `LLVoiceWebRTCConnection::mMuted(true)`, with an always-visible **Speak** button (live mic meter) on `#quick-bar` alongside Chat, Voice Roster, Map, TP, People, Rear, Fly, Inv, and Edit. Voice Roster adds per-peer 0–200% volume sliders (`setPeerVolume`), mute toggles, and Solo (`soloPeer`).
- **Login grid aliases & region autocomplete (`index.html`, `app.js`, `bridge.py`):** remembers the chosen grid in `localStorage`, resolves aliases (`craft` → `http://craft-world.org:8002/`, `craftsim` → `http://craft.edu3d.it:9203/`, `osgrid`, `kitely`, `wolf`) via quick chips or typing, and autocompletes region names from per-grid seeds, `localStorage`, and `GET /known_regions?grid=...`.
