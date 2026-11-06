<img align="left" width="100" height="100" src="doc/firestorm_256.png" alt="Logo of Firestorm viewer"/>

**[Firestorm](https://www.firestormviewer.org) is a free client for 3D virtual worlds such as Second Life and various OpenSim worlds where users can create, connect and chat with others from around the world.**

This repository contains the official source code for the Firestorm viewer.

## CraftStorm additions

- **Admin console** (viewer floater and web bridge) for a [craftsim](../craftsim) grid: see [doc/admin_console.md](doc/admin_console.md).
- **Web client** (`web/`): browser client with a Python bridge, touch controls, a PWA manifest and `SimulatorFeatures` forwarding, full-screen media and texture viewing, and script dialogs (`llDialog`, `llTextBox`, permissions, `llLoadURL`). Start with `npm start` (the Node bridge, `bridge.js`) or run `web/bridge.py` (the Python bridge the handover describes; which one is the supported runtime is still undecided, see item 15). Tests: `npm test` and `python -m pytest tests` in `web/`. See [web/HANDOVER_TODO.md](web/HANDOVER_TODO.md) for status and open work, and [doc/web_vs_desktop_comparison.md](doc/web_vs_desktop_comparison.md) for a first visual comparison.
- **Documents in inventory** (PDF, Word, Excel, PowerPoint, OpenDocument, text), kept on a craftsim grid as notecard-type items and read by scripts with `osOcr`: a document icon in both viewers, upload from the web viewer's inventory window, and double-click to read: a built-in viewer in the web client, the system's own program in the native viewer. See [web/HANDOVER_TODO.md](web/HANDOVER_TODO.md#documents-in-inventory-pdf-office-opendocument-text-status-2026-11-06).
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

## Community respect

This section is guided by the [TPV Policy](https://secondlife.com/corporate/third-party-viewers) and the [Second Life Code of Conduct](https://github.com/secondlife/viewer?tab=coc-ov-file).

Firestorm code is made available during ongoing development, with the **master** branch representing the current nightly build. Developers and self-compilers are encouraged to work on their own forks and contribute back via pull requests, as detailed in the [contributing guide](CONTRIBUTING.md).

If you intend to use our code for your own viewer beyond personal use, please only use code from official release branches (for example, `Firestorm_7.1.13`), rather than from pre-release/preview or nightly builds.
