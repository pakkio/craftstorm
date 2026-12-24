# Admin console and craftsim connection

Two clients talk to the MCP endpoint (`/mcp-craftsim`) of a craftsim (OpenSim fork) grid:

- the viewer's admin console floater (`indra/newview/fsfloaterconsole.cpp`)
- the web bridge, now in the separate, private craftweb repository (`admin_console.py`)

Both give you the server console (the `run_console_command` MCP tool) and a cheap-LLM chat that drives the other MCP tools. Both read the same `.env` settings.

## How it connects

The sim's MCP listens on `127.0.0.1` only, so the client opens `ssh -L` to the grid host and talks to `http://127.0.0.1:<port>/mcp-craftsim`. An explicit URL or tunnel command overrides this.

Two keys are involved. They can be the same key but usually are not:

| Purpose | Setting | Notes |
|---|---|---|
| ssh login for the tunnel | `CRAFTSIM_SSH_KEY` | Bare name = `~/.ssh/<name>`. |
| Signs the MCP JWT | `CRAFTSIM_MCP_KEY` | Its `.pub` line must be in the sim's `bin/mcp_authorized_keys`. ed25519, or `ssh-rsa` of 2048+ bits (RS256). A `wsl:` prefix mints the JWT inside WSL. |

The JWT is minted by the sim repo's `scripts/mcp-craftsim-bridge.js --jwt` (needs node). On Windows the viewer starts it via `CreateProcess`. It looks for the script in `~/.craftsim` or at `CRAFTSIM_MCP_BRIDGE_JS`.

## Settings

Copy `.env.example` to `../.env` (next to the checkout), or point `CRAFTSTORM_ENV_FILE` at it. Never commit real values.

| `.env` variable | Viewer setting | Default |
|---|---|---|
| `CRAFTSIM_MCP_PORT` | `FSConsoleMcpPort` | 9200 |
| `CRAFTSIM_SSH_PORT` | `FSConsoleSshPort` | 55134 |
| `CRAFTSIM_SSH_USER` | `FSConsoleSshUser` | root |
| `CRAFTSIM_SSH_KEY` | (from `.env`) | |
| `CRAFTSIM_MCP_KEY` | `FSConsoleMcpKey` | |
| `CRAFTSIM_MCP_URL` | `FSConsoleMcpUrl` | built from the port |
| `CRAFTSIM_MCP_TOKEN` | `FSConsoleMcpToken` | static `[Mcp] Token` or a ready JWT |
| `CRAFTSIM_MCP_BRIDGE_JS` | | |
| `OPENCODEGO_API_KEY` / `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | `FSConsoleLlmUrl`, `FSConsoleLlmModel` | OpenCode Go, `glm-5.3-flash` |

The web bridge also reads `CRAFTSIM_SSH_HOST` (the tunnel target) and `CRAFTSIM_MCP_SSH` (an ssh host known to WSL). The docstring of `admin_console.py` in the craftweb repository has the full list.

## Viewer console commands

- `/show` prints the effective settings as markdown: `.env` path, key names, ports and commands. The assistant gets the same report.
- `/port` and `/key` set the MCP port and the private key.
- Everything else goes to the server console unfiltered.

Answers stream token by token (through `curl`) and render as markdown: headings, bold, italic, code, links, bullets, quotes and tables. Each question gets up to 20 tool rounds.

## Useful server-side switches

The grid exposes runtime feature switches (`asset-dedup`, `display-names`, `ssb`, `guest-login`). From the console, run `features list` or `features disable guest-login`. From the LLM chat, ask it to use `feature_list` / `feature_set`. They are not written back to the ini. See craftsim's `README.md`, section "Runtime Feature Switches".
