<img align="left" width="100" height="100" src="doc/firestorm_256.png" alt="Logo of Firestorm viewer"/>

**[Firestorm](https://www.firestormviewer.org) is a free client for 3D virtual worlds such as Second Life and various OpenSim worlds where users can create, connect and chat with others from around the world.**

This repository contains the source code of **CraftStorm**, a viewer based on Firestorm for OpenSim worlds, with [Craft-World](https://www.craft-world.org) as its default grid. It is not an official Firestorm release.

## CraftStorm additions

- **Admin console** (viewer floater and web bridge) for a craftsim (OpenSim fork) grid: see [doc/admin_console.md](doc/admin_console.md).
- **Web client:** the browser viewer (with VR for WebXR headsets) and its Python bridge are now developed in a separate, private repository (craftweb). A first visual comparison with this viewer is in [doc/web_vs_desktop_comparison.md](doc/web_vs_desktop_comparison.md).
- **Documents in inventory** (PDF, Word, Excel, PowerPoint, OpenDocument, text), kept on a craftsim grid as notecard-type items and read by scripts with `osOcr`: a document icon in both viewers, upload from the web viewer's inventory window, and double-click to read: a built-in viewer in the web client, the system's own program in the native viewer.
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
- **Block mode for the create tool** (native viewer, off by default): with `CraftStormBlockMode` on, a cube from the create tool
  becomes a grid-aligned block of `CraftStormBlockSize` metres, placed in the cell next to the clicked face or on the ground.
  `CraftStormBlockAutoLink` (on by default) links each new block into the build it was placed against, keeping that build's
  root, then deselects everything. Linksets are limited to 10000 prims on OpenSim unless the region sends a lower
  `MaxLinkCount`; craftsim runs with `LinksetPrims = 0` (unlimited). When it was added it had been syntax-checked only and
  not yet run in the viewer. Code: `lltoolplacer.cpp`, `llviewerobjectlist.cpp`, settings in `settings.xml`.
- **Goose** (`goose/`): fast decoders for binary LLSD and the inventory cache. The inventory-cache decoder is wired into
  `LLInventoryModel::loadFromFile`; the LLSD one is not wired into the viewer. Measurements and the reasons are in
  [goose/FINDINGS.md](goose/FINDINGS.md).
- **Windows installer:** needs NSIS 3 (`makensis` on the PATH or in `C:\Program Files (x86)\NSIS`) and the CMake option
  `PACKAGE=ON`; the `llpackage` target runs `viewer_manifest.py`, which copies the files and runs NSIS, and writes
  `newview/Release/*_Setup.exe` (unsigned unless signing is configured). The manifest must list every file the viewer
  loads next to the exe: the splash photos (`skins/default/html/en-us/splash/bg/*.jpg`) were missing from it until
  2026-12-16.
- **3D model import (7.2.6):** the model uploader also reads binary `.fbx` files (via the bundled single-file ufbx library, converted to glTF in memory), next to `.dae`, `.gltf` and `.glb`.
- **glTF PBR over MCP (craftsim):** `import_gltf_material`, `import_gltf_mesh`, `upload_texture`, `create_gltf_material`, `set_object_material` and `set_object_text` build PBR content from glTF/GLB/FBX files without a viewer. Materials are stored in the LLSD envelope viewers read.
- **Tutorials (craftsim server):** `/tut` opens a menu of step-by-step lessons (`/tutcircuit`, `/tutchem`, `/tutturtle`, `/tutwater`, `/tutsurvival`, `/tutopensim`), English and Italian. `/n` skips a step, `/tutstop` cleans up. The chemistry lesson now refuses a wrong block with a hint.
- **Branches:** this fork's default branch is `main`. The line below about `master` is Firestorm's own convention, kept for reference.

## Open Source

Firestorm is a third party viewer derived from the official [Second Life](https://github.com/secondlife/viewer) client. The client codebase has been open source since 2007 and is available under the LGPL license.

## Download

CraftStorm for Windows (installer, unsigned) and Linux (x86_64 archive) can be downloaded from the [latest release](https://github.com/pakkio/craftstorm/releases/latest).

The original Firestorm viewer is on the [Firestorm website](https://www.firestormviewer.org/choose-your-platform/).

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
