"""Admin-only remote sim console for the bridge, plus a cheap-LLM dialog on top.

The sim already serves an MCP endpoint (OpenSim/ApplicationPlugins/McpServer in
craftsim) whose run_console_command tool is the server console. This module is
the bridge's client for it, and an OpenAI-compatible chat loop that lets a
cheap model drive those tools.

Config comes from the environment, falling back to ../.env (next to the repo):
  CRAFTSIM_MCP_URL     sim MCP endpoint, e.g. http://host:80/mcp-craftsim. Left out, it is
                       http://127.0.0.1:<CRAFTSIM_MCP_PORT>/mcp-craftsim (through the ssh tunnel below)
  CRAFTSIM_MCP_PORT    MCP port on the grid host (loopback there)
  CRAFTSIM_SSH_HOST    grid host to open the tunnel to; with CRAFTSIM_SSH_PORT (sshd), CRAFTSIM_SSH_USER
                       (default root) and CRAFTSIM_SSH_KEY (tunnel login; bare name = ~/.ssh/<name>)
                       ssh -L is run natively, the same settings the viewer's console reads
  CRAFTSIM_MCP_TOKEN   bearer: static [Mcp] Token, or a ready-made EdDSA JWT
  CRAFTSIM_MCP_KEY     alternative: SSH key (bare name = ~/.ssh/<name>); a JWT is minted with the
                       sim's scripts/mcp-craftsim-bridge.js --jwt (needs node).
                       Prefix with "wsl:" (wsl:~/.ssh/github) to mint inside WSL,
                       where the key and node live.
  CRAFTSIM_MCP_BRIDGE_JS  path to that script (default ../../craftsim/scripts/...)
  CRAFTSIM_MCP_SSH     optional ssh host (as known to WSL, e.g. craft): the sim's MCP
                       listens on its loopback, so an ssh -L tunnel from WSL to the
                       URL's port is opened on demand (URL then points at 127.0.0.1)
  LLM_API_KEY          key for the chat endpoint (OPENCODEGO_API_KEY also read)
  LLM_BASE_URL         default https://opencode.ai/zen/go/v1 (OpenCode Go)
  LLM_MODEL            default glm-5.3-flash
"""
import json
import os
import socket
import subprocess
import time
import urllib.parse
import uuid
import urllib.request

_ENV_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".env")

# What the model may call. Console commands go to the sim unfiltered; the sim decides.
WAIT_TOOL = {"type": "function", "function": {
    "name": "wait_seconds",
    "description": "Pause for N seconds (1-60) so a second measurement can be compared with a first one.",
    "parameters": {"type": "object", "properties": {"seconds": {"type": "number"}}, "required": ["seconds"]},
}}
LLM_TOOLS = ("run_console_command", "list_console_commands", "console_tail", "server_version",
             "largest_objects", "object_size")
MAX_ROUNDS = 5


def _load_env_file():
    out = {}
    try:
        with open(_ENV_FILE, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                out[k.strip()] = v.strip().strip("'\"")
    except OSError:
        pass
    return out


def _cfg(name, default=""):
    return os.environ.get(name) or _load_env_file().get(name) or default


JWT_MINUTES = 60
_jwt = {"token": "", "until": 0.0}


def _key_path(key):
    """A bare key name lives in ~/.ssh; anything with a separator or ~ is a path."""
    if key and not any(c in key for c in "/\\~"):
        key = "~/.ssh/" + key
    return os.path.expanduser(key)


def _mcp_url():
    url = _cfg("CRAFTSIM_MCP_URL")
    port = _cfg("CRAFTSIM_MCP_PORT")
    return url or (f"http://127.0.0.1:{port}/mcp-craftsim" if port else "")


def _bearer():
    key = _cfg("CRAFTSIM_MCP_KEY")
    if not key:
        return _cfg("CRAFTSIM_MCP_TOKEN")
    if time.time() < _jwt["until"]:
        return _jwt["token"]
    script = _cfg("CRAFTSIM_MCP_BRIDGE_JS") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "..", "..", "craftsim", "scripts", "mcp-craftsim-bridge.js")
    if key.startswith("wsl:"):
        wsl_script = subprocess.run(["wsl", "-e", "wslpath", "-a", os.path.abspath(script)],
                                    capture_output=True, text=True, timeout=30, check=True).stdout.strip()
        cmd = ["wsl", "-e", "node", wsl_script, "--jwt", "-k", key[4:], "-m", str(JWT_MINUTES)]
    else:
        cmd = ["node", script, "--jwt", "-k", _key_path(key), "-m", str(JWT_MINUTES)]
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=30, check=True)
    _jwt["token"] = out.stdout.strip().splitlines()[-1]
    _jwt["until"] = time.time() + (JWT_MINUTES - 5) * 60  # renew before the sim's expiry check
    return _jwt["token"]


_tunnel = {"proc": None}


def _ensure_tunnel():
    host = _cfg("CRAFTSIM_MCP_SSH")           # legacy: a host alias known to WSL
    native_host = _cfg("CRAFTSIM_SSH_HOST")
    if not host and not native_host:
        return
    u = urllib.parse.urlparse(_mcp_url())
    port = u.port or 80
    try:
        socket.create_connection(("127.0.0.1", port), 1).close()
        return
    except OSError:
        pass
    p = _tunnel["proc"]
    if p is None or p.poll() is not None:
        fwd = f"127.0.0.1:{port}:127.0.0.1:{port}"
        if host:
            cmd = ["wsl", "-e", "ssh", "-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-L", fwd, host]
        else:
            host = native_host
            cmd = ["ssh", "-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
                   "-o", "ServerAliveInterval=30", "-o", "StrictHostKeyChecking=accept-new",
                   "-p", _cfg("CRAFTSIM_SSH_PORT", "22"), "-L", fwd]
            if _cfg("CRAFTSIM_SSH_KEY"):
                cmd += ["-i", _key_path(_cfg("CRAFTSIM_SSH_KEY"))]
            cmd.append(_cfg("CRAFTSIM_SSH_USER", "root") + "@" + host)
        _tunnel["proc"] = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    for _ in range(40):
        if _tunnel["proc"].poll() is not None:
            raise RuntimeError(f"ssh tunnel to {host} exited; try 'ssh {host}' by hand")
        try:
            socket.create_connection(("127.0.0.1", port), 0.5).close()
            return
        except OSError:
            time.sleep(0.25)
    raise RuntimeError(f"ssh tunnel to {host} did not open port {port}")


def configured():
    return bool(_mcp_url() and (_cfg("CRAFTSIM_MCP_TOKEN") or _cfg("CRAFTSIM_MCP_KEY")))


def _post(url, body, headers, timeout=60):
    req = urllib.request.Request(url, json.dumps(body).encode(), headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        raw = r.read()
    return json.loads(raw) if raw else None


def mcp_rpc(method, params=None):
    _ensure_tunnel()
    msg = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}
    resp = _post(_mcp_url(), msg, {
        "Content-Type": "application/json",
        "Accept": "application/json",  # with text/event-stream the sim streams and never closes
        "Authorization": "Bearer " + _bearer(),
    })
    if resp and "error" in resp:
        raise RuntimeError(resp["error"].get("message", "mcp error"))
    return (resp or {}).get("result", {})


def call_tool(name, args):
    """Run one sim MCP tool. Returns (text, is_error). Blocking: call via an executor."""
    result = mcp_rpc("tools/call", {"name": name, "arguments": args})
    text = "\n".join(c.get("text", "") for c in result.get("content", []) if c.get("type") == "text")
    return text, bool(result.get("isError"))


def run_command(command):
    return call_tool("run_console_command", {"command": command})


def _llm_tool_defs():
    tools = mcp_rpc("tools/list").get("tools", [])
    defs = [{"type": "function", "function": {
        "name": t["name"], "description": t.get("description", "")[:600],
        "parameters": t.get("inputSchema") or {"type": "object", "properties": {}},
    }} for t in tools if t["name"] in LLM_TOOLS]
    return defs + [WAIT_TOOL]


def ask(question, history=None):
    """One dialog turn with the cheap model. Returns (reply, history)."""
    key = _cfg("LLM_API_KEY") or _cfg("OPENCODEGO_API_KEY")
    if not key:
        raise RuntimeError("LLM_API_KEY (or OPENCODEGO_API_KEY) missing in env/../.env")
    base = _cfg("LLM_BASE_URL", "https://opencode.ai/zen/go/v1").rstrip("/")
    model = _cfg("LLM_MODEL", "glm-5.3-flash")
    session = str(uuid.uuid4())
    msgs = list(history or [])
    if not msgs:
        msgs.append({"role": "system", "content": (
            "You administer an OpenSim region through its server console tools. "
            "Prefer read-only 'show ...' commands, keep answers short, and say what you ran. "
            "This sim runs ZEngine. For script load use 'zengine top 20' (CPU time in handlers), '--events', '--collisions', '--sleep', 'zengine top --status' or 'zengine top 20 --status <state>'; times are cumulative since script start, so for who is heavy NOW run it twice a minute apart and compare. Name every script with script name, prim name and region, not just the UUID; 'zengine vars <uuid>' gives these. For object size use the tools largest_objects (regionName, top, rankBy 'prims' fast or 'bytes' heavy; bytes only measures the top 'candidates' linksets by prim count, so a 1-prim object with a huge mesh can be missed: then use object_size on the suspect) and object_size (regionName, objectId: total bytes by asset type, shared assets counted in full in each object). To measure over an interval take sample A, call wait_seconds (1-60), then take sample B; never use other tools as a delay. Quote SCRIPT ERROR log lines whole, not just the UUID. Division-by-zero errors from 'Animesh - Cycle Animations' seen around startup were a ZEngine bug, now fixed: do not blame the script unless they recur in fresh log lines after that. To read a script's source use 'zengine include show <prim-uuid> <item-name>'. Known sim limitation: it looks the prim up in an arbitrary region and ignores 'change region', so 'No prim found in region X' means this limitation, not a wrong UUID: report that once instead of retrying; the item name must be one word. Region-bound commands (show scene...) print nothing unless a region is selected: "
            "run 'change region <name>' first (see 'show regions'), and 'change region root' when done, "
            "since the console context is shared with the server operator."
        )})
    msgs.append({"role": "user", "content": question})
    tools = _llm_tool_defs()
    for _ in range(MAX_ROUNDS):
        resp = _post(base + "/chat/completions",
                     {"model": model, "messages": msgs, "tools": tools},
                     {"Content-Type": "application/json", "Authorization": "Bearer " + key,
                      # Cloudflare 1010 blocks Python's default UA; Go routes on the session header
                      "User-Agent": "craftstorm-admin/1.0", "x-opencode-session": session})
        m = resp["choices"][0]["message"]
        msgs.append(m)
        calls = m.get("tool_calls") or []
        if not calls:
            return m.get("content") or "", msgs
        for c in calls:
            name = c["function"]["name"]
            try:
                args = json.loads(c["function"].get("arguments") or "{}")
            except ValueError:
                args = {}
            if name == "wait_seconds":
                secs = max(1, min(60, int(float(args.get("seconds", 1)))))
                time.sleep(secs)
                out = f"waited {secs} seconds"
            elif name not in LLM_TOOLS:
                out = f"unknown tool {name}"
            elif name == "run_console_command":
                out, _err = run_command(str(args.get("command", "")))
            else:
                out, _err = call_tool(name, args)
            msgs.append({"role": "tool", "tool_call_id": c["id"], "content": out[:8000]})
    return "stopped: tool loop limit reached", msgs
