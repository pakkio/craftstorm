<img align="left" width="100" height="100" src="doc/firestorm_256.png" alt="Logo of Firestorm viewer"/>

**[Firestorm](https://www.firestormviewer.org) is a free client for 3D virtual worlds such as Second Life and various OpenSim worlds where users can create, connect and chat with others from around the world.**

This repository contains the official source code for the Firestorm viewer.

## CraftStorm additions

- **Admin console** (viewer floater and web bridge) for a [craftsim](../craftsim) grid: see [doc/admin_console.md](doc/admin_console.md).
- **Web client** (`web/`): browser client with a Python bridge, touch controls, a PWA manifest and `SimulatorFeatures` forwarding, full-screen media and texture viewing, and script dialogs (`llDialog`, `llTextBox`, permissions, `llLoadURL`). Start with `npm start` (the Node bridge, `bridge.js`) or run `web/bridge.py` (the Python bridge the handover describes; which one is the supported runtime is still undecided, see item 15). Tests: `npm test` and `python -m pytest tests` in `web/`. See [web/HANDOVER_TODO.md](web/HANDOVER_TODO.md) for status and open work, and [doc/web_vs_desktop_comparison.md](doc/web_vs_desktop_comparison.md) for a first visual comparison.
- **VR in the web client** (Meta Quest and other WebXR headsets): open the viewer over **https** (WebXR is not offered on plain http; `web/bridge.py` serves https on 8443 when `BRIDGE_TLS_CERT` and `BRIDGE_TLS_KEY` are set), log in, press **Enter VR**. Left stick: forward/back, and left/right turns like A/D; right stick: turn in 30 degree steps, fly up/down; either trigger: touch or press; A: teleport to where you point; B: chat, typed on a keyboard in the panel; left grip: take off and fly up (PgUp); right grip: fly down (PgDn); right stick click: sit/stand; left stick click: menu (with Exit VR and frame statistics); X or Y: leave VR. Speed has three steps, walking or flying: push the left stick forward twice quickly to go one step faster, backward twice to go one step slower (slow is half speed and needs a CraftSim server that moves nudges at half speed). While in VR the picture is lighter (no shadows, fewer triangles), with a draw distance of at least 96 m; add `?xrfull=1` to the address to keep full quality. Not available in VR: instant message windows, inventory and the other page windows. A teleport to another region leaves VR. Code: `web/scene/xr_mode.js`; the lighter picture and the 96 m draw distance (`XR_FULL`, `XR_MIN_DRAW_DISTANCE`) are in `web/app.js`.
- **Documents in inventory** (PDF, Word, Excel, PowerPoint, OpenDocument, text), kept on a craftsim grid as notecard-type items and read by scripts with `osOcr`: a document icon in both viewers, upload from the web viewer's inventory window, and double-click to read: a built-in viewer in the web client, the system's own program in the native viewer. See [web/HANDOVER_TODO.md](web/HANDOVER_TODO.md#documents-in-inventory-pdf-office-opendocument-text-status-2026-11-06).
  Opening the same document twice works even while the first copy is still open in another program (Windows locks it): the
  viewer saves later copies under numbered names. `osOcr` on the grid reads images with PaddleOCR by default; see the craftsim README.
- **Startup splash** (native viewer, Windows): the first thing on screen is a 760 x 428 window with one of the splash
  photos (`skins/default/html/en-us/splash/bg/`, a random one that exists), the CRAFTSTORM mark and the live status line
  ("Initializing texture cache..."), drawn with GDI+ in `LLSplashScreenWin32` (`llwindow/llwindowwin32.cpp`); it replaces the
  plain white "Loading Firestorm ..." dialog. When the main window opens it shows the same picture full size instead of
  white (`paintStartupBackdrop`, from `WM_ERASEBKGND`). The viewer's own first frames are empty and would overwrite that
  picture with black, so `LLWindowWin32::swapBuffers` does not swap buffers while it is up (the frames are still
  rendered, only not shown); `FSPanelLogin::loadLoginPage` calls `ll_end_startup_backdrop()` when the login screen is up,
  and the swaps resume (a minute at the latest, and at once when no splash was shown, so nothing can freeze on the
  picture). The login screen's web panel waits in the splash's navy (`CraftstormLoginNavy` in `colors.xml`, used by
  `login_html` in `panel_login.xml`) until its first page paints.
- **Login screen** (native viewer): the panel shows the bundled splash (a photo and the CRAFTSTORM mark) at once, and after
  at least 6 seconds replaces it with a local page of the Craft-World calendar of next events. The viewer fetches the page
  named by the `CraftstormEventsUrl` setting itself (`https://www.craft-world.org/pages/en/events.php` by default; the site
  cannot be framed or read by a local page), keeps the event cards and writes `craftstorm_events.html` in its cache folder.
  An empty setting keeps the splash; a failed fetch leaves the splash too. Code: `FSPanelLogin::loadLoginPage` and
  `fetchEventsPage` in `fspanellogin.cpp`. The fetch finishes on a coroutine, so the page switch is queued with
  `doOnIdleOneTime`/`doAfterInterval` (driving the media control from that coroutine asserts `LLCoros::on_main_coro()`).
- **Clicking an object's name in chat** (native viewer): opens a small menu at the pointer: *Teleport to object*, *Show on
  map*, *Object details* (the old popup) and *Reset scripts* (the object must be loaded in the viewer and you must be allowed
  to modify it). The location comes from the chat itself: when the speaker is not loaded in the viewer, the position in the
  chat packet is used (before, the link said `Region/0/0/0`), and the server now sends the object's own position for
  owner-say and region-say chat instead of the region centre. *Show on map* calls `LLFloaterWorldMap::showSlurlPath`
  directly: going through `LLUrlAction::showLocationOnMap` silently did nothing for these links. `LLFloaterWorldMap` also
  logs `trackURL` / `trackLocation` lines (region, origin, size) to help with map problems on large regions. Code:
  `llinspectremoteobject.cpp` (`showObjectMenu`), `menu_object_name.xml`, the `objectim` handlers in `fschathistory.cpp` and
  `llchathistory.cpp`.
- **Web client login URL, grid aliases, region autocomplete, top Info bar, quick bar, and shortcuts (v2.6.0):**
  - The login form remembers the last chosen grid in `localStorage`, supports aliases and quick-pick chips (`craft` → `http://craft-world.org:8002/`, `craftsim` → `http://craft.edu3d.it:9203/`, `osgrid`, `kitely`, `wolf`), and provides live region-name autocompletion from per-grid seeds, browser history, and `GET /known_regions?grid=...`.
  - Query params `?grid=<alias or URI>&first=&last=&region=&x=&y=&z=` and `start=last|home|custom` pre-fill the login form (password is never read from the URL; `http://` is added automatically).
  - **Always-visible 2-row top Info bar:** shows region, rounded coordinates, heading, `?` (Controls/shortcuts), `Tut` (`/tut`), `⚙` (Resolution, Detail/LOD, and technical stats), Draw distance slider, and Time of day (`3pm` / `Noon` / `Night`).
  - **Bottom quick-action bar & C++-style spatial voice:** always-visible buttons for Chat, **Speak** (auto-joins spatial voice muted like the C++ viewer, click to talk with live mic level bar), Nearby Speakers (per-peer mute, 0–200% volume slider, and Solo), Map, TP, People, Rear camera, Fly, Inventory, and Edit.
  - **Shortcuts:** `Ctrl+C` (when no text is selected) opens Chat and focuses the input; `Ctrl+F` opens **People** (nearby avatars with Send TP / Req & Accept TP / IM / Voice IM / See camera focus); `Ctrl+M` or `M` opens the current-grid **Map** paged at 10 sims with Prev/Next and region autocomplete; `Alt+T` opens the same-sim Teleport prompt (`X Y [Z]` or landmark/avatar); `Ctrl+B` restores the standard SL rear camera view; `Alt+U` sends `/tut`. (Note: `Alt+T` / `Alt+U` avoid browsers' reserved `Ctrl+T` new-tab lock.)
- **Block mode for the create tool** (native viewer, off by default): with `CraftStormBlockMode` on, a cube from the create tool
  becomes a grid-aligned block of `CraftStormBlockSize` metres, placed in the cell next to the clicked face or on the ground.
  `CraftStormBlockAutoLink` (on by default) links each new block into the build it was placed against, keeping that build's
  root, then deselects everything. Linksets are limited to 10000 prims on OpenSim unless the region sends a lower
  `MaxLinkCount`; craftsim runs with `LinksetPrims = 0` (unlimited). When it was added it had been syntax-checked only and
  not yet run in the viewer. Code: `lltoolplacer.cpp`, `llviewerobjectlist.cpp`, settings in `settings.xml`.
- **Goose** (`goose/`): fast decoders for binary LLSD and the inventory cache. The inventory-cache decoder is wired into
  `LLInventoryModel::loadFromFile`; the LLSD one is not wired into the viewer. Measurements and the reasons are in
  [goose/FINDINGS.md](goose/FINDINGS.md).
- **Web client map and click menu:** a picture map (Map button, `Ctrl+M`, or `M`) defaults to the current grid, paginates 10 sims per page with Prev/Next, offers region-name autocomplete, serves map tiles via the bridge, and teleports between regions; double-clicking in the world or `Y` teleports to where you point. The click menu of an object has *TP here* (teleport to the clicked point); clicking terrain or water offers only *TP here*.
- **Windows installer:** needs NSIS 3 (`makensis` on the PATH or in `C:\Program Files (x86)\NSIS`) and the CMake option
  `PACKAGE=ON`; the `llpackage` target runs `viewer_manifest.py`, which copies the files and runs NSIS, and writes
  `newview/Release/*_Setup.exe` (unsigned unless signing is configured). The manifest must list every file the viewer
  loads next to the exe: the splash photos (`skins/default/html/en-us/splash/bg/*.jpg`) were missing from it until
  2026-12-16.
- **3D model import (7.2.6):** the model uploader also reads binary `.fbx` files (via the bundled single-file ufbx library, converted to glTF in memory), next to `.dae`, `.gltf` and `.glb`.
- **glTF PBR over MCP (craftsim):** `import_gltf_material`, `import_gltf_mesh`, `upload_texture`, `create_gltf_material`, `set_object_material` and `set_object_text` build PBR content from glTF/GLB/FBX files without a viewer. Materials are stored in the LLSD envelope viewers read.
- **Web PBR:** `web/bridge.py` parses the render-material extra parameter and serves `/material/<id>`; `web/app.js` applies it as a `MeshStandardMaterial` per face. Not yet reconciled with the server's own uncommitted web PBR work.
- **Tutorials (craftsim server):** `/tut` opens a menu of step-by-step lessons (`/tutcircuit`, `/tutchem`, `/tutturtle`, `/tutwater`, `/tutsurvival`, `/tutopensim`), English and Italian. `/n` skips a step, `/tutstop` cleans up. The chemistry lesson now refuses a wrong block with a hint.
- **Branches:** this fork's default branch is `main`. The line below about `master` is Firestorm's own convention, kept for reference.

## Open Source

Firestorm is a third party viewer derived from the official [Second Life](https://github.com/secondlife/viewer) client. The client codebase has been open source since 2007 and is available under the LGPL license.

## Download

Pre-built versions of the viewer releases for Windows, Mac and Linux can be downloaded from the [official website](https://www.firestormviewer.org/choose-your-platform/).

## Build Instructions

Build instructions for each operating system can be found using the links below and in the official [wiki](https://wiki.firestormviewer.org).

- [Windows](doc/building_windows.md)
- [Mac](doc/building_macos.md)
- [Linux](doc/building_linux.md)

> [!NOTE]
> We do not provide support for compiling the viewer or issues resulting from using a self-compiled viewer. However, there is a self-compilers group within Second Life that can be joined to ask questions related to compiling the viewer: [Firestorm Self Compilers](https://tinyurl.com/firestorm-self-compilers)

## Contribute

Help make Firestorm better! You can get involved with improvements by filing bugs and suggesting enhancements via [JIRA](https://jira.firestormviewer.org) or [creating pull requests](CONTRIBUTING.md).

## Community Respect

This section is guided by the [TPV Policy](https://secondlife.com/corporate/third-party-viewers) and the [Second Life Code of Conduct](https://github.com/secondlife/viewer?tab=coc-ov-file).

Firestorm code is made available during ongoing development, with the **master** branch representing the current nightly build. Developers and self-compilers are encouraged to work on their own forks and contribute back via pull requests, as detailed in the [contributing guide](CONTRIBUTING.md).

If you intend to use our code for your own viewer beyond personal use, please only use code from official release branches (for example, `Firestorm_7.1.13`), rather than from pre-release/preview or nightly builds.
