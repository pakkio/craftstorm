/**
 * @file fsfloaterconsole.cpp
 * @brief Admin-only sim console and cheap-LLM dialog (see fsfloaterconsole.h)
 *
 * Settings (debug settings, each falling back to an environment variable):
 *   FSConsoleMcpUrl       / CRAFTSIM_MCP_URL    sim MCP endpoint, e.g. http://127.0.0.1:9200/mcp-craftsim.
 *                                               Left empty it is built from the connected grid's host and:
 *   FSConsoleMcpPort                            MCP port on that host (9200 on the CraftStorm grid)
 *                           CRAFTSIM_MCP_PORT   same, from the environment/.env when the setting is 0
 *   FSConsoleMcpKey       / CRAFTSIM_MCP_KEY    SSH private key (path only) the JWT is minted with
 *                           CRAFTSIM_SSH_KEY    key for the ssh login of the tunnel only (default: the MCP key)
 *                           CRAFTSIM_SSH_PORT / CRAFTSIM_SSH_USER   sshd port and user, when the settings are unset
 *   The console asks for the port and the key when they are missing: type /port 9200 and /key <path>.
 *   FSConsoleMcpToken     / CRAFTSIM_MCP_TOKEN  static [Mcp] Token or a ready-made EdDSA JWT
 *   FSConsoleJwtCommand                         shell command whose last stdout line is a JWT, e.g.
 *                                               wsl -e node <craftsim>/scripts/mcp-craftsim-bridge.js --jwt -k ~/.ssh/github
 *   FSConsoleTunnelCommand                      optional command started once to open the ssh -L tunnel
 *                                               Default when empty: ssh -L <port> to the grid host (sshd on
 *   FSConsoleSshPort / FSConsoleSshUser         FSConsoleSshPort, default 55134) signed with the /key identity;
 *                                               the console then talks to http://127.0.0.1:<port>/mcp-craftsim
 *   FSConsoleLlmUrl       / LLM_BASE_URL        OpenAI-compatible base, default https://opencode.ai/zen/go/v1
 *   FSConsoleLlmModel     / LLM_MODEL           default glm-5.3-flash
 *   /show                                        prints the effective settings: endpoint, ssh tunnel and key names, JWT key
 *   (LLM key)               OPENCODEGO_API_KEY or LLM_API_KEY, environment/.env only: never stored in settings
 *
 * Environment variables are also looked up in a .env file: $CRAFTSTORM_ENV_FILE, else the first .env found
 * walking up from the viewer's executable folder (so the checkout's ../.env is found). Besides the names
 * above, CRAFTSIM_MCP_KEY (e.g. wsl:~/.ssh/github) and CRAFTSIM_MCP_SSH (e.g. craft) make the viewer build
 * the JWT and tunnel commands itself, running them through WSL like web/admin_console.py does.
 */

#include "llviewerprecompiledheaders.h"

#include "fsfloaterconsole.h"

#include <boost/bind/bind.hpp>
#include <boost/json.hpp>
#include <algorithm>
#include <cmath>
#include <vector>
#include <cstring>
#include <cctype>
#include <fstream>
#include <functional>
#include <map>

#include "llagent.h"
#include "llcorehttputil.h"
#include "llcoros.h"
#include "lldir.h"
#include "llfile.h"
#include "lleventcoro.h"
#include "llsdjson.h"
#include "lllineeditor.h"
#include "llloadingindicator.h"
#include "lltextbox.h"
#include "lltexteditor.h"
#include "llfontgl.h"
#include "llframetimer.h"
#include "llviewercontrol.h"
#include "llviewernetwork.h"
#include "llviewerregion.h"
#include "lluri.h"
#include "httpheaders.h"
#include "httpoptions.h"
#include "httprequest.h"

namespace
{
    // What the model may call. Console commands go to the sim unfiltered; the sim decides.
    const char* const LLM_TOOLS[] = { "run_console_command", "list_console_commands", "console_tail", "server_version", "largest_objects", "object_size" };
    const char* const WAIT_TOOL = "wait_seconds";   // handled locally, not a sim tool
    const F32 MAX_WAIT_SECS = 60.f;
    const S32 MAX_ROUNDS = 29;
    const S32 MAX_HISTORY = 40;
    const F64 JWT_LIFETIME_SECS = 55.0 * 60.0;  // minted for 60 minutes, renewed before expiry

    bool isLlmTool(const std::string& name)
    {
        for (const char* t : LLM_TOOLS)
        {
            if (name == t) return true;
        }
        return false;
    }

    std::string& envFileDir()
    {
        static std::string dir;
        return dir;
    }

    void readEnvFile(const std::string& path, std::map<std::string, std::string>& vars)
    {
        std::ifstream f(path);
        std::string line;
        while (std::getline(f, line))
        {
            LLStringUtil::trim(line);
            size_t eq = line.find('=');
            if (line.empty() || line[0] == '#' || eq == std::string::npos) continue;
            std::string k = line.substr(0, eq), v = line.substr(eq + 1);
            LLStringUtil::trim(k);
            LLStringUtil::trim(v);
            if (v.size() >= 2 && (v.front() == '"' || v.front() == '\'') && v.back() == v.front())
            {
                v = v.substr(1, v.size() - 2);
            }
            vars[k] = v;
        }
    }

    // Variables from the .env file, loaded once (see the file header for where it is searched).
    const std::map<std::string, std::string>& dotEnv()
    {
        static std::map<std::string, std::string> vars;
        static bool loaded = false;
        if (loaded) return vars;
        loaded = true;
        if (const char* explicit_file = std::getenv("CRAFTSTORM_ENV_FILE"))
        {
            readEnvFile(explicit_file, vars);
            size_t cut = std::string(explicit_file).find_last_of("\\/");
            if (cut != std::string::npos) envFileDir() = std::string(explicit_file).substr(0, cut);
            return vars;
        }
        std::string dir = gDirUtilp->getExecutableDir();
        for (S32 depth = 0; depth < 10 && !dir.empty(); ++depth)
        {
            std::string candidate = dir + "/.env";
            if (std::ifstream(candidate).good())
            {
                readEnvFile(candidate, vars);
                envFileDir() = dir;
                break;
            }
            size_t cut = dir.find_last_of("\\/");
            if (cut == std::string::npos) break;
            dir = dir.substr(0, cut);
        }
        return vars;
    }

    // Process environment first, then the .env file.
    std::string envVar(const char* name)
    {
        if (const char* e = std::getenv(name))
        {
            if (*e) return e;
        }
        auto it = dotEnv().find(name);
        return it == dotEnv().end() ? std::string() : it->second;
    }

    std::string cfg(const char* setting, const char* env, const char* fallback = "")
    {
        std::string v = gSavedSettings.getString(setting);
        if (v.empty()) v = envVar(env);
        return v.empty() ? std::string(fallback) : v;
    }

    // Integer setting, else the environment/.env variable, else 0.
    S32 cfgInt(const char* setting, const char* env)
    {
        S32 v = gSavedSettings.getS32(setting);
        if (v <= 0)
        {
            const std::string e = envVar(env);
            v = e.empty() ? 0 : std::atoi(e.c_str());
        }
        return v > 0 ? v : 0;
    }

    // Host of the connected grid; empty when not logged in to one.
    std::string gridHost()
    {
        std::vector<std::string> uris;
        LLGridManager::getInstance()->getLoginURIs(uris);
        return uris.empty() ? std::string() : LLURI(uris.front()).hostName();
    }

    // Sim MCP endpoint: the explicit URL, else the local end of the ssh tunnel to the connected grid
    // (the sim listens on 127.0.0.1 only, see defaultTunnelCommand). Empty while the port is still
    // unknown (the console then asks for it).
    std::string mcpUrl()
    {
        std::string url = cfg("FSConsoleMcpUrl", "CRAFTSIM_MCP_URL");
        if (!url.empty()) return url;
        const S32 port = cfgInt("FSConsoleMcpPort", "CRAFTSIM_MCP_PORT");
        if (port <= 0 || gridHost().empty()) return std::string();
        return "http://127.0.0.1:" + std::to_string(port) + "/mcp-craftsim";
    }

    // C: -> /mnt/c/a/b, for handing a Windows path to a command run inside WSL.
    std::string toWslPath(std::string p)
    {
        std::replace(p.begin(), p.end(), '\\', '/');
        if (p.size() > 1 && p[1] == ':')
        {
            p = "/mnt/" + std::string(1, (char)tolower((unsigned char)p[0])) + p.substr(2);
        }
        return p;
    }

    // A key setting as a path for node or ssh: a "wsl:" prefix sets `wsl`, a bare name such as
    // "craft_ed25519" is looked up in ~/.ssh. Empty when no key is configured.
    std::string keyPath(std::string key, bool& wsl)
    {
        wsl = key.compare(0, 4, "wsl:") == 0;
        if (wsl) key = key.substr(4);
        else if (!key.empty() && key.find_first_of("/\\~") == std::string::npos) key = "~/.ssh/" + key;
        return key;
    }

    // FSConsoleMcpKey / CRAFTSIM_MCP_KEY: the key the JWT is minted with.
    std::string resolvedKey(bool& wsl)
    {
        return keyPath(cfg("FSConsoleMcpKey", "CRAFTSIM_MCP_KEY"), wsl);
    }

    // Shell command printing a JWT: FSConsoleJwtCommand, else built from FSConsoleMcpKey / CRAFTSIM_MCP_KEY.
    std::string jwtCommand()
    {
        std::string cmd = gSavedSettings.getString("FSConsoleJwtCommand");
        if (!cmd.empty()) return cmd;
        bool wsl = false;
        const std::string key = resolvedKey(wsl);
        if (key.empty()) return std::string();
        std::string script = envVar("CRAFTSIM_MCP_BRIDGE_JS");
        if (script.empty() && !envFileDir().empty())
        {
            // Only when the craftsim checkout actually has it; otherwise fall through to ~/.craftsim
            std::string candidate = envFileDir() + "/craftsim/scripts/mcp-craftsim-bridge.js";
            if (std::ifstream(candidate).good()) script = candidate;
        }
        if (script.empty())
        {
            // Default location of the bridge script next to the user's SSH keys
            const std::string home = envVar("USERPROFILE").empty() ? envVar("HOME") : envVar("USERPROFILE");
            std::string candidate = home + "/.craftsim/mcp-craftsim-bridge.js";
            if (!home.empty() && std::ifstream(candidate).good()) script = candidate;
        }
        if (script.empty()) return std::string();
        return wsl ? "wsl -e node " + toWslPath(script) + " --jwt -k " + key + " -m 60"
                   : "node \"" + script + "\" --jwt -k " + key + " -m 60";
    }

    // Default tunnel: ssh -L <port> to the connected grid's host (sshd listens on FSConsoleSshPort, not 22),
    // signed with the /key identity. Skipped when the endpoint is an explicit URL, which the user manages.
    std::string defaultTunnelCommand()
    {
        const S32 port = cfgInt("FSConsoleMcpPort", "CRAFTSIM_MCP_PORT");
        const std::string host = gridHost();
        bool wsl = false;
        const std::string mintKey = resolvedKey(wsl);
        // The tunnel may log in with a different key than the one the JWT is minted with
        const std::string sshKeySetting = envVar("CRAFTSIM_SSH_KEY");
        const std::string key = sshKeySetting.empty() ? mintKey : keyPath(sshKeySetting, wsl);
        const S32 sshPort = cfgInt("FSConsoleSshPort", "CRAFTSIM_SSH_PORT");
        const std::string sshUser = cfg("FSConsoleSshUser", "CRAFTSIM_SSH_USER", "root");
        if (port <= 0 || host.empty() || key.empty() || !cfg("FSConsoleMcpUrl", "CRAFTSIM_MCP_URL").empty()) return std::string();
        const std::string p = std::to_string(port);
        // BatchMode: no stdin for a passphrase, so an encrypted key must be in ssh-agent
        return std::string(wsl ? "wsl -e ssh" : "ssh") + " -N -o BatchMode=yes -o ExitOnForwardFailure=yes"
               " -o ServerAliveInterval=30 -o StrictHostKeyChecking=accept-new -p " + std::to_string(sshPort > 0 ? sshPort : 55134) +
               " -i \"" + key + "\" -L 127.0.0.1:" + p + ":127.0.0.1:" + p + " " + sshUser + "@" + host;
    }

    // Shell command opening the ssh -L tunnel: FSConsoleTunnelCommand, else from CRAFTSIM_MCP_SSH, else the default.
    std::string tunnelCommand()
    {
        std::string cmd = gSavedSettings.getString("FSConsoleTunnelCommand");
        if (!cmd.empty()) return cmd;
        std::string host = envVar("CRAFTSIM_MCP_SSH");
        if (host.empty()) return defaultTunnelCommand();
        std::string url = mcpUrl();
        size_t colon = url.find(':', url.find("//") == std::string::npos ? 0 : url.find("//") + 2);
        std::string port = colon == std::string::npos ? "80" : url.substr(colon + 1, url.find_first_not_of("0123456789", colon + 1) - colon - 1);
        return "wsl -e ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:" + port + ":127.0.0.1:" + port + " " + host;
    }

    // Last non-empty stdout line of a shell command (the JWT). Blocks for the
    // length of the command, which is why the result is cached below.
    std::string lastLineOf(const std::string& command)
    {
#if LL_WINDOWS
        // _popen fails in a GUI process (no console handles), so run cmd.exe with
        // stdout going to a temp file instead.
        const std::string out_path = gDirUtilp->getExpandedFilename(LL_PATH_TEMP, "craftstorm_console_out.txt");
        SECURITY_ATTRIBUTES sa = { sizeof(sa), nullptr, TRUE };
        HANDLE out = CreateFileA(out_path.c_str(), GENERIC_WRITE, FILE_SHARE_READ, &sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (out == INVALID_HANDLE_VALUE) return std::string();
        STARTUPINFOA si = {};
        si.cb = sizeof(si);
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdOutput = out;
        si.hStdError = out;
        // node can fail on an invalid stdin, so hand it NUL
        SECURITY_ATTRIBUTES sa_in = { sizeof(sa_in), nullptr, TRUE };
        HANDLE nul_in = CreateFileA("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa_in, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        si.hStdInput = nul_in;
        PROCESS_INFORMATION pi = {};
        std::string cmdline = "cmd.exe /d /s /c \"" + command + "\"";
        const BOOL ok = CreateProcessA(nullptr, &cmdline[0], nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
        CloseHandle(out);
        if (nul_in != INVALID_HANDLE_VALUE) CloseHandle(nul_in);
        if (!ok) return "CreateProcess failed, error " + std::to_string(GetLastError());
        WaitForSingleObject(pi.hProcess, 30000);
        CloseHandle(pi.hProcess);
        CloseHandle(pi.hThread);
        std::ifstream in(out_path);
        std::string last, all, line;
        while (std::getline(in, line))
        {
            LLStringUtil::trim(line);
            if (line.empty()) continue;
            // stderr is merged in: the token is the single dot-separated line, not "[mcp-bridge] ..." notes
            if (line[0] != '[') last = line;
            all += (all.empty() ? "" : " | ") + line;
        }
        in.close();
        LLFile::remove(out_path);
        // No token-looking line: hand back everything the command printed so the error is readable
        return last.compare(0, 3, "eyJ") == 0 ? last : all;
#else
        FILE* pipe = popen(command.c_str(), "r");
        if (!pipe) return std::string();
        std::string last, line;
        char buf[512];
        while (fgets(buf, sizeof(buf), pipe))
        {
            line += buf;
            if (!line.empty() && line.back() == '\n')
            {
                LLStringUtil::trim(line);
                if (!line.empty()) last = line;
                line.clear();
            }
        }
        LLStringUtil::trim(line);
        if (!line.empty()) last = line;
        pclose(pipe);
        return last;
#endif
    }

    std::string& mJwtFailure()
    {
        static std::string failure;
        return failure;
    }

    std::string mcpBearer()
    {
        static std::string jwt;
        static std::string jwtCmd;
        static F64 until = 0.0;
        std::string cmd = jwtCommand();
        if (cmd.empty()) return cfg("FSConsoleMcpToken", "CRAFTSIM_MCP_TOKEN");
        F64 now = LLTimer::getTotalSeconds();
        // A different command (e.g. after /key) must not reuse the token minted by the old one
        if (cmd != jwtCmd) { jwt.clear(); jwtCmd = cmd; }
        if (jwt.empty() || now >= until)
        {
            jwt = lastLineOf(cmd);
            until = now + JWT_LIFETIME_SECS;
            // A JWT is three base64url parts starting with {"alg"...; anything else is the
            // command's error text (e.g. node not on PATH): report it instead of sending it as a token.
            if (jwt.compare(0, 3, "eyJ") != 0 || std::count(jwt.begin(), jwt.end(), '.') != 2)
            {
                mJwtFailure() = jwt.empty() ? "the command printed nothing: " + cmd : jwt.substr(0, 400);
                jwt.clear();
                until = 0.0;
            }
        }
        return jwt;
    }

    bool& tunnelStarted()
    {
        static bool started = false;
        return started;
    }

    void ensureTunnel()
    {
        bool& started = tunnelStarted();
        std::string cmd = tunnelCommand();
        if (started || cmd.empty()) return;
        started = true;
#if LL_WINDOWS
        std::system(("start \"\" /B " + cmd).c_str());
#else
        std::system((cmd + " &").c_str());
#endif
        llcoro::suspendUntilTimeout(3.0f);   // let ssh open the forward
    }

    // File name of a key path, for display ("C:/x/.ssh/mcpkey" -> "mcpkey"); no key material is ever shown.
    std::string keyName(const std::string& path)
    {
        size_t cut = path.find_last_of("\\/");
        return cut == std::string::npos ? path : path.substr(cut + 1);
    }

    // "-i <key>" argument of a command line, empty when there is none.
    std::string identityOf(const std::string& cmd)
    {
        size_t at = cmd.find(" -i \"");
        if (at == std::string::npos) return std::string();
        size_t from = at + 5;
        size_t to = cmd.find('"', from);
        return to == std::string::npos ? std::string() : cmd.substr(from, to - from);
    }

    // Text for the console's /show, as markdown (rendered by addMarkdown, also given to the assistant).
    std::string describeConfig()
    {
        std::string out;
        auto line = [&out](const std::string& l) { out += l + "\n"; };
        auto yesno = [](bool b) { return b ? "yes" : "no"; };
        auto code = [](const std::string& t) { return "`" + t + "`"; };

        const std::map<std::string, std::string>& env = dotEnv();   // loads it, sets envFileDir()
        std::string env_path = envFileDir().empty() ? std::string() : envFileDir() + "/.env";
#if LL_WINDOWS
        std::replace(env_path.begin(), env_path.end(), '/', '\\');
#endif
        line("## Console connection");
        line("- **.env file:** " + (env_path.empty() ? std::string("none found") : code(env_path)));
        if (!env.empty())
        {
            std::string names;
            for (const auto& kv : env) names += (names.empty() ? "" : ", ") + code(kv.first);
            line("- **variables read from it:** " + names);
        }
        line("- **grid host:** " + (gridHost().empty() ? std::string("not logged in to a grid") : code(gridHost())));

        const std::string explicit_url = cfg("FSConsoleMcpUrl", "CRAFTSIM_MCP_URL");
        const S32 port = cfgInt("FSConsoleMcpPort", "CRAFTSIM_MCP_PORT");
        line("- **MCP endpoint:** " + (mcpUrl().empty() ? std::string("unset (`/port 9200` or `CRAFTSIM_MCP_PORT`)") : code(mcpUrl())) +
             (explicit_url.empty() ? " (built from MCP port " + std::to_string(port) + ")" : " (explicit URL)"));

        line("");
        line("### ssh tunnel");
        const std::string tunnel = tunnelCommand();
        if (tunnel.empty())
        {
            line("- **none:** direct connection" + std::string(explicit_url.empty() ? ", or the MCP port, key or grid host is missing" : ""));
        }
        else
        {
            const bool wsl = tunnel.compare(0, 3, "wsl") == 0;
            const std::string ident = identityOf(tunnel);
            const S32 ssh_port = cfgInt("FSConsoleSshPort", "CRAFTSIM_SSH_PORT") > 0 ? cfgInt("FSConsoleSshPort", "CRAFTSIM_SSH_PORT") : 55134;
            line(std::string("- **status:** ") + (tunnelStarted() ? "started" : "not started yet (opens on the first request)") +
                 (wsl ? ", through WSL" : ", native ssh"));
            line("- **login key:** " + (ident.empty() ? std::string("default ssh keys") : code(keyName(ident)) + " (" + code(ident) + ")"));
            line("- **sshd:** port " + code(std::to_string(ssh_port)) + ", user " + code(cfg("FSConsoleSshUser", "CRAFTSIM_SSH_USER", "root")) +
                 ", forwards " + code("127.0.0.1:" + std::to_string(port)));
            line("- **command:** " + code(tunnel));
        }

        line("");
        line("### JWT");
        const std::string jwt = jwtCommand();
        bool wsl = false;
        const std::string mint_key = resolvedKey(wsl);
        if (jwt.empty())
        {
            line(std::string("- **not minted:** ") + (cfg("FSConsoleMcpToken", "CRAFTSIM_MCP_TOKEN").empty() ?
                 "no key (`/key <name>` or `CRAFTSIM_MCP_KEY`) and no static token" : "using the static token"));
        }
        else
        {
            line("- **signed with key:** " + code(keyName(mint_key)) + " (" + code(mint_key) + ")" + (wsl ? ", minted in WSL" : ", minted natively"));
            line("- **command:** " + code(jwt));
        }
        if (!mJwtFailure().empty()) line("- **last JWT error:** " + mJwtFailure());

        line("");
        line("### assistant (LLM)");
        line("- **endpoint:** " + code(cfg("FSConsoleLlmUrl", "LLM_BASE_URL", "https://opencode.ai/zen/go/v1")) + ", model " +
             code(cfg("FSConsoleLlmModel", "LLM_MODEL", "glm-5.3-flash")));
        line(std::string("- **API key set:** ") + yesno(!envVar("OPENCODEGO_API_KEY").empty() || !envVar("LLM_API_KEY").empty()) +
             ", tool rounds per question: " + std::to_string(MAX_ROUNDS));
        return out;
    }

    // Streamed chat completion through curl.exe: the viewer's HTTP layer only hands back whole bodies, so curl
    // writes the SSE stream to a temp file that is tailed here, and content tokens go to on_text as they arrive.
    // msg is the assembled assistant message (content and tool_calls). False + err when it cannot run or the
    // server did not stream, so the caller can fall back to a plain request.
    bool streamCompletion(const std::string& url, const std::string& key, const std::string& session, const LLSD& request,
                          const std::function<void(const std::string&)>& on_text, const std::function<bool()>& alive,
                          LLSD& msg, std::string& err)
    {
#if LL_WINDOWS
        const std::string req_path = gDirUtilp->getExpandedFilename(LL_PATH_TEMP, "craftstorm_llm_req.json");
        const std::string hdr_path = gDirUtilp->getExpandedFilename(LL_PATH_TEMP, "craftstorm_llm_hdr.txt");
        const std::string out_path = gDirUtilp->getExpandedFilename(LL_PATH_TEMP, "craftstorm_llm_out.txt");
        LLSD body = request;
        body["stream"] = true;
        {
            std::ofstream f(req_path, std::ios::binary);
            f << boost::json::serialize(LlsdToJson(body));
        }
        {
            // The key goes in a file (deleted below), not on the command line where any process could read it
            std::ofstream f(hdr_path, std::ios::binary);
            f << "Authorization: Bearer " << key << "\r\nUser-Agent: craftstorm-admin/1.0\r\nx-opencode-session: " << session
              << "\r\nContent-Type: application/json\r\nAccept: text/event-stream\r\n";
        }
        LLFile::remove(out_path);
        STARTUPINFOA si = {};
        si.cb = sizeof(si);
        PROCESS_INFORMATION pi = {};
        std::string cmdline = "cmd.exe /d /s /c \"curl.exe -sS -N --max-time 300 -H \"@" + hdr_path + "\" --data-binary \"@" + req_path +
                              "\" \"" + url + "\" > \"" + out_path + "\" 2>&1\"";
        const BOOL ok = CreateProcessA(nullptr, &cmdline[0], nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
        if (!ok)
        {
            LLFile::remove(hdr_path);
            LLFile::remove(req_path);
            err = "cannot start curl, error " + std::to_string(GetLastError());
            return false;
        }

        std::streamoff pos = 0;
        std::string pending, content, raw_head;
        bool saw_data = false, cancelled = false;
        LLSD calls = LLSD::emptyArray();
        for (;;)
        {
            if (!alive())
            {
                TerminateProcess(pi.hProcess, 1);
                cancelled = true;
                break;
            }
            const bool done = WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0;   // checked before the read: all output is in
            {
                std::ifstream in(out_path, std::ios::binary);
                if (in)
                {
                    in.seekg(0, std::ios::end);
                    const std::streamoff size = in.tellg();
                    if (size > pos)
                    {
                        std::string chunk((size_t)(size - pos), '\0');
                        in.seekg(pos);
                        in.read(&chunk[0], size - pos);
                        pos = size;
                        pending += chunk;
                    }
                }
            }
            size_t nlpos;
            while ((nlpos = pending.find('\n')) != std::string::npos)
            {
                std::string l = pending.substr(0, nlpos);
                pending.erase(0, nlpos + 1);
                while (!l.empty() && l.back() == '\r') l.pop_back();
                if (l.compare(0, 5, "data:") != 0)
                {
                    if (raw_head.size() < 600 && !l.empty() && l[0] != ':') raw_head += l + " ";
                    continue;
                }
                std::string payload = l.substr(5);
                LLStringUtil::trim(payload);
                if (payload.empty() || payload == "[DONE]") continue;
                boost::system::error_code ec;
                boost::json::value parsed = boost::json::parse(payload, ec);
                if (ec) continue;
                saw_data = true;
                LLSD chunk_sd = LlsdFromJson(parsed);
                const LLSD& delta = chunk_sd["choices"][0]["delta"];
                if (delta["content"].isString() && !delta["content"].asString().empty())
                {
                    content += delta["content"].asString();
                    on_text(delta["content"].asString());
                }
                const LLSD& tcs = delta["tool_calls"];
                if (tcs.isArray())
                {
                    for (LLSD::array_const_iterator it = tcs.beginArray(); it != tcs.endArray(); ++it)
                    {
                        const S32 idx = (*it).has("index") ? (*it)["index"].asInteger() : 0;
                        while (calls.size() <= idx) calls.append(LLSD::emptyMap());
                        LLSD& c = calls[idx];
                        if ((*it)["id"].isString()) c["id"] = (*it)["id"].asString();
                        if ((*it)["function"]["name"].isString()) c["name"] = c["name"].asString() + (*it)["function"]["name"].asString();
                        if ((*it)["function"]["arguments"].isString()) c["arguments"] = c["arguments"].asString() + (*it)["function"]["arguments"].asString();
                    }
                }
            }
            if (done) break;
            llcoro::suspendUntilTimeout(0.08f);
        }
        CloseHandle(pi.hProcess);
        CloseHandle(pi.hThread);
        LLFile::remove(hdr_path);
        LLFile::remove(req_path);
        LLFile::remove(out_path);
        if (cancelled)
        {
            err = "cancelled";
            return false;
        }
        if (!saw_data)
        {
            err = raw_head.empty() ? "no streamed reply from the server" : raw_head;
            return false;
        }
        msg = LLSD::emptyMap();
        msg["role"] = "assistant";
        msg["content"] = content;
        if (calls.size() > 0)
        {
            LLSD tool_calls = LLSD::emptyArray();
            for (LLSD::array_const_iterator it = calls.beginArray(); it != calls.endArray(); ++it)
            {
                LLSD tc;
                tc["id"] = (*it)["id"].asString();
                tc["type"] = "function";
                tc["function"]["name"] = (*it)["name"].asString();
                tc["function"]["arguments"] = (*it)["arguments"].asString();
                tool_calls.append(tc);
            }
            msg["tool_calls"] = tool_calls;
        }
        return true;
#else
        err = "streaming is only implemented on Windows";
        return false;
#endif
    }

    struct Http
    {
        LLCoreHttpUtil::HttpCoroutineAdapter::ptr_t adapter;
        LLCore::HttpRequest::ptr_t request;

        explicit Http(const std::string& name)
            : adapter(std::make_shared<LLCoreHttpUtil::HttpCoroutineAdapter>(name, LLCore::HttpRequest::DEFAULT_POLICY_ID))
            , request(std::make_shared<LLCore::HttpRequest>())
        {}

        // POST a JSON body; false + err on transport failure. `out` is the parsed JSON reply.
        bool post(const std::string& url, const LLSD& body, LLCore::HttpHeaders::ptr_t headers, LLSD& out, std::string& err)
        {
            LLCore::HttpOptions::ptr_t opts = std::make_shared<LLCore::HttpOptions>();
            opts->setTimeout(60);
            opts->setRetries(0);
            LLSD result = adapter->postJsonAndSuspend(request, url, body, opts, headers);
            LLSD http = result[LLCoreHttpUtil::HttpCoroutineAdapter::HTTP_RESULTS];
            LLCore::HttpStatus status = LLCoreHttpUtil::HttpCoroutineAdapter::getStatusFromLLSD(http);
            if (!status)
            {
                err = status.toString();
                return false;
            }
            out = result;
            return true;
        }
    };

    // One JSON-RPC call to the sim's MCP endpoint.
    bool mcpRpc(Http& http, const std::string& method, const LLSD& params, LLSD& out, std::string& err)
    {
        std::string url = mcpUrl();
        if (url.empty())
        {
            err = "MCP port not set. Type /port 9200 (the sim's MCP port on the grid you are connected to), "
                  "or set FSConsoleMcpUrl / CRAFTSIM_MCP_URL";
            return false;
        }
        ensureTunnel();
        std::string token = mcpBearer();
        if (token.empty())
        {
            err = "could not get an MCP token (" + mJwtFailure().substr(0, 300) + "). Check that /key names an ed25519 private key listed in the sim's "
                  "mcp_authorized_keys (e.g. /key craft_ed25519) and that mcp-craftsim-bridge.js is at "
                  "~/.craftsim/ (or set CRAFTSIM_MCP_BRIDGE_JS), or set FSConsoleJwtCommand / FSConsoleMcpToken / CRAFTSIM_MCP_TOKEN";
            return false;
        }
        LLSD body;
        body["jsonrpc"] = "2.0";
        body["id"] = 1;
        body["method"] = method;
        body["params"] = params.isDefined() ? params : LLSD::emptyMap();

        LLCore::HttpHeaders::ptr_t headers = std::make_shared<LLCore::HttpHeaders>();
        headers->append("Authorization", "Bearer " + token);
        // Plain JSON only: asking for text/event-stream makes the sim stream and never close.
        headers->append("Accept", "application/json");

        LLSD reply;
        if (!http.post(url, body, headers, reply, err)) return false;
        if (reply.has("error"))
        {
            err = reply["error"]["message"].asString();
            return false;
        }
        out = reply["result"];
        return true;
    }

    // Run one sim tool. Returns its text; is_error set for tool-level failures too.
    std::string callTool(Http& http, const std::string& name, const LLSD& args, bool& is_error)
    {
        LLSD params;
        params["name"] = name;
        params["arguments"] = args.isDefined() ? args : LLSD::emptyMap();
        LLSD result;
        std::string err;
        if (!mcpRpc(http, "tools/call", params, result, err))
        {
            is_error = true;
            return err;
        }
        is_error = result["isError"].asBoolean();
        std::string text;
        for (LLSD::array_const_iterator it = result["content"].beginArray(); it != result["content"].endArray(); ++it)
        {
            if ((*it)["type"].asString() == "text")
            {
                if (!text.empty()) text += "\n";
                text += (*it)["text"].asString();
            }
        }
        return text;
    }

    std::string runCommand(Http& http, const std::string& command, bool& is_error)
    {
        LLSD args;
        args["command"] = command;
        return callTool(http, "run_console_command", args, is_error);
    }

    // OpenAI-style tool definitions for the subset of sim tools the model may use.
    bool llmToolDefs(Http& http, LLSD& defs, std::string& err)
    {
        LLSD listed;
        if (!mcpRpc(http, "tools/list", LLSD(), listed, err)) return false;
        defs = LLSD::emptyArray();
        for (LLSD::array_const_iterator it = listed["tools"].beginArray(); it != listed["tools"].endArray(); ++it)
        {
            const std::string name = (*it)["name"].asString();
            if (!isLlmTool(name)) continue;
            LLSD fn;
            fn["name"] = name;
            fn["description"] = (*it)["description"].asString().substr(0, 600);
            if ((*it)["inputSchema"].isDefined())
            {
                fn["parameters"] = (*it)["inputSchema"];
            }
            else
            {
                fn["parameters"]["type"] = "object";
                fn["parameters"]["properties"] = LLSD::emptyMap();
            }
            LLSD def;
            def["type"] = "function";
            def["function"] = fn;
            defs.append(def);
        }
        LLSD wait_fn;
        wait_fn["name"] = WAIT_TOOL;
        wait_fn["description"] = "Pause for N seconds (1-60) so a second measurement can be compared with a first one.";
        wait_fn["parameters"]["type"] = "object";
        wait_fn["parameters"]["properties"]["seconds"]["type"] = "number";
        wait_fn["parameters"]["required"].append("seconds");
        LLSD wait_def;
        wait_def["type"] = "function";
        wait_def["function"] = wait_fn;
        defs.append(wait_def);
        return true;
    }

    // Keep the dialog bounded without orphaning tool messages: drop whole turns from
    // the front (after the system message) until the next entry is a user message.
    void trimHistory(LLSD& history)
    {
        while (history.size() > MAX_HISTORY)
        {
            LLSD trimmed = LLSD::emptyArray();
            S32 i = 1;   // history[0] is the system message
            while (i < history.size() && (i == 1 || history[i]["role"].asString() != "user")) ++i;
            if (i >= history.size()) return;   // single huge turn: leave it
            trimmed.append(history[0]);
            for (; i < history.size(); ++i) trimmed.append(history[i]);
            history = trimmed;
        }
    }

    LLSD message(const std::string& role, const std::string& content)
    {
        LLSD m;
        m["role"] = role;
        m["content"] = content;
        return m;
    }
}

FSFloaterConsole::FSFloaterConsole(const LLSD& key)
:   LLFloater(key),
    mLog(nullptr),
    mInput(nullptr),
    mBusyIndicator(nullptr),
    mThinking(nullptr),
    mInCode(false),
    mBusy(false)
{
}

FSFloaterConsole::~FSFloaterConsole()
{
}

// static
bool FSFloaterConsole::isAdmin()
{
    LLViewerRegion* region = gAgent.getRegion();
    return gAgent.isGodlike() || (region && region->canManageEstate());
}

// static
FSFloaterConsole* FSFloaterConsole::fromHandle(const LLHandle<LLFloater>& handle)
{
    return dynamic_cast<FSFloaterConsole*>(handle.get());
}

bool FSFloaterConsole::postBuild()
{
    mLog = getChild<LLTextEditor>("log");
    mInput = getChild<LLLineEditor>("input");
    mBusyIndicator = getChild<LLLoadingIndicator>("busy");
    mThinking = getChild<LLTextBox>("thinking");
    mInput->setCommitCallback(boost::bind(&FSFloaterConsole::onSubmit, this));
    addLine("Ask in plain words, or start with / to run a console command (e.g. /show uptime).");
    return true;
}

void FSFloaterConsole::onOpen(const LLSD& key)
{
    if (!isAdmin())
    {
        // Admin only; the sim's MCP credential is what really protects it, this just hides the UI.
        closeFloater();
        return;
    }
    mInput->setFocus(true);
}

void FSFloaterConsole::addLine(const std::string& text, bool is_error)
{
    LLStyle::Params style;
    // Ink on parchment (floater_fs_console.xml): errors in wax red, the rest in sepia
    style.color(is_error ? LLColor4(0.60f, 0.08f, 0.05f, 1.f) : LLColor4(0.24f, 0.15f, 0.07f, 1.f));
    mLog->appendText(text + "\n", false, style);
    mLog->setCursorAndScrollToEnd();
}

// Vibrant while the assistant works: the label cycles through the rainbow and its dots run.
void FSFloaterConsole::draw()
{
    if (mThinking)
    {
        mThinking->setVisible(mBusy);
        if (mBusy)
        {
            // Seconds since the viewer started (getTotalSeconds() is since 1970 and overflows an S32 once scaled)
            const F64 t = LLFrameTimer::getElapsedSeconds();
            const F32 h = (F32)std::fmod(t * 0.4, 1.0) * 6.f;
            const F32 x = 1.f - std::fabs(std::fmod(h, 2.f) - 1.f);
            const F32 v = 0.85f;
            F32 r = 0.f, g = 0.f, b = 0.f;
            if (h < 1.f)      { r = v; g = v * x; }
            else if (h < 2.f) { r = v * x; g = v; }
            else if (h < 3.f) { g = v; b = v * x; }
            else if (h < 4.f) { g = v * x; b = v; }
            else if (h < 5.f) { r = v * x; b = v; }
            else              { r = v; b = v * x; }
            // Only when the dots change: rebuilding the label layout every frame churns the text widget
            const std::string label = "thinking " + std::string(1 + (size_t)std::fmod(t * 3.0, 3.0), '.');
            if (mThinking->getText() != label) mThinking->setText(label);
            // setColor marks the widget's style dirty, so step the colour ~8 times a second, not every frame
            static F64 last_color_t = 0.0;
            if (t - last_color_t > 0.12 || t < last_color_t)
            {
                last_color_t = t;
                mThinking->setColor(LLColor4(r, g, b, 1.f));
            }
        }
    }
    LLFloater::draw();
}

// ---- markdown ---------------------------------------------------------------------------------------------

namespace
{
    const LLColor4 MD_INK(0.24f, 0.15f, 0.07f, 1.f);       // body text
    const LLColor4 MD_HEAD(0.50f, 0.12f, 0.05f, 1.f);      // headings and bold: wax red
    const LLColor4 MD_MONO(0.05f, 0.32f, 0.38f, 1.f);      // code: blue-green ink
    const LLColor4 MD_LINK(0.10f, 0.25f, 0.65f, 1.f);      // links: indigo

    const LLFontGL* mdFont(U8 style)
    {
        return LLFontGL::getFont(LLFontDescriptor("SansSerif", "Medium", style));
    }

    void mdPut(LLTextEditor* log, const std::string& t, const LLColor4& c, const LLFontGL* f, const std::string& href = std::string())
    {
        if (t.empty()) return;
        LLStyle::Params style;
        style.color(c);
        if (f) style.font(f);
        if (!href.empty())
        {
            style.link_href(href);
            style.is_link(true);
        }
        log->appendText(t, false, style);
    }

    bool isAlnum(char c) { return std::isalnum((unsigned char)c) != 0; }

    // Code points in a UTF-8 string, for aligning table columns.
    size_t utf8Len(const std::string& s)
    {
        size_t n = 0;
        for (unsigned char c : s) if ((c & 0xC0) != 0x80) ++n;
        return n;
    }

    // A table cell without its inline markers: tables are drawn in the monospace font, as plain text.
    std::string stripInline(std::string s)
    {
        for (const char* mark : { "**", "`" })
        {
            size_t at;
            const size_t len = std::strlen(mark);
            while ((at = s.find(mark)) != std::string::npos) s.erase(at, len);
        }
        return s;
    }

    std::vector<std::string> splitRow(const std::string& line)
    {
        std::string t = line;
        LLStringUtil::trim(t);
        if (!t.empty() && t.front() == '|') t.erase(0, 1);
        if (!t.empty() && t.back() == '|') t.pop_back();
        std::vector<std::string> cells;
        size_t from = 0;
        for (;;)
        {
            const size_t bar = t.find('|', from);
            std::string cell = t.substr(from, bar == std::string::npos ? std::string::npos : bar - from);
            LLStringUtil::trim(cell);
            cells.push_back(stripInline(cell));
            if (bar == std::string::npos) break;
            from = bar + 1;
        }
        return cells;
    }

    bool isSeparatorRow(const std::vector<std::string>& cells)
    {
        if (cells.empty()) return false;
        for (const std::string& c : cells)
        {
            if (c.empty() || c.find_first_not_of(":-") != std::string::npos || c.find('-') == std::string::npos) return false;
        }
        return true;
    }
}

// Text with inline markup: **bold**, *italic* / _italic_, `code`, [text](url) and bare http(s) URLs.
void FSFloaterConsole::appendInline(const std::string& text, const LLColor4& base, U8 base_style)
{
    std::string plain;
    auto flush_plain = [&]()
    {
        mdPut(mLog, plain, base, mdFont(base_style));
        plain.clear();
    };
    size_t i = 0;
    while (i < text.size())
    {
        const char c = text[i];
        if (text.compare(i, 2, "**") == 0)
        {
            const size_t end = text.find("**", i + 2);
            if (end != std::string::npos && end > i + 2)
            {
                flush_plain();
                mdPut(mLog, text.substr(i + 2, end - i - 2), MD_HEAD, mdFont(base_style | LLFontGL::BOLD));
                i = end + 2;
                continue;
            }
        }
        else if (c == '`')
        {
            const size_t end = text.find('`', i + 1);
            if (end != std::string::npos && end > i + 1)
            {
                flush_plain();
                mdPut(mLog, text.substr(i + 1, end - i - 1), MD_MONO, LLFontGL::getFontMonospace());
                i = end + 1;
                continue;
            }
        }
        else if (c == '[')
        {
            const size_t mid = text.find("](", i + 1);
            const size_t end = mid == std::string::npos ? std::string::npos : text.find(')', mid + 2);
            if (end != std::string::npos && mid > i + 1 && end > mid + 2)
            {
                flush_plain();
                mdPut(mLog, text.substr(i + 1, mid - i - 1), MD_LINK, mdFont(base_style | LLFontGL::UNDERLINE), text.substr(mid + 2, end - mid - 2));
                i = end + 1;
                continue;
            }
        }
        else if ((c == 'h' && (text.compare(i, 7, "http://") == 0 || text.compare(i, 8, "https://") == 0)) && (i == 0 || !isAlnum(text[i - 1])))
        {
            size_t end = i;
            while (end < text.size() && !std::isspace((unsigned char)text[end]) && text[end] != ')' && text[end] != '>') ++end;
            while (end > i && std::strchr(".,;:!?", text[end - 1])) --end;   // trailing punctuation belongs to the sentence
            flush_plain();
            const std::string url = text.substr(i, end - i);
            mdPut(mLog, url, MD_LINK, mdFont(base_style | LLFontGL::UNDERLINE), url);
            i = end;
            continue;
        }
        else if ((c == '*' || c == '_') && i + 1 < text.size() && !std::isspace((unsigned char)text[i + 1]) && text[i + 1] != c &&
                 (c == '*' || i == 0 || !isAlnum(text[i - 1])))
        {
            // closing marker: not preceded by a space, and for _ not followed by a letter or digit (snake_case stays plain)
            size_t end = i + 1;
            for (;;)
            {
                end = text.find(c, end);
                if (end == std::string::npos) break;
                const bool ok = !std::isspace((unsigned char)text[end - 1]) && (c == '*' ? (end + 1 >= text.size() || text[end + 1] != '*')
                                                                                         : (end + 1 >= text.size() || !isAlnum(text[end + 1])));
                if (ok) break;
                ++end;
            }
            if (end != std::string::npos)
            {
                flush_plain();
                mdPut(mLog, text.substr(i + 1, end - i - 1), base, mdFont(base_style | LLFontGL::ITALIC));
                i = end + 1;
                continue;
            }
        }
        plain += c;
        ++i;
    }
    flush_plain();
}

// A buffered markdown table, drawn in the monospace font with aligned columns.
void FSFloaterConsole::flushTable()
{
    if (mTableRows.empty()) return;
    std::vector<std::vector<std::string>> rows;
    std::vector<std::string> align;   // "l", "c" or "r" per column
    bool header_seen = false;
    size_t header_rows = 0;
    for (const std::string& r : mTableRows)
    {
        std::vector<std::string> cells = splitRow(r);
        if (!header_seen && rows.size() == 1 && isSeparatorRow(cells))
        {
            header_seen = true;
            header_rows = 1;
            for (const std::string& c : cells) align.push_back(c.back() == ':' ? (c.front() == ':' ? "c" : "r") : "l");
            continue;
        }
        rows.push_back(cells);
    }
    mTableRows.clear();

    size_t cols = 0;
    for (const auto& r : rows) cols = std::max(cols, r.size());
    std::vector<size_t> width(cols, 1);
    for (const auto& r : rows)
    {
        for (size_t k = 0; k < r.size(); ++k) width[k] = std::max(width[k], utf8Len(r[k]));
    }
    auto draw_row = [&](const std::vector<std::string>& r, const LLColor4& color)
    {
        std::string out = "  ";
        for (size_t k = 0; k < cols; ++k)
        {
            const std::string cell = k < r.size() ? r[k] : std::string();
            const size_t pad = width[k] - utf8Len(cell);
            const std::string a = k < align.size() ? align[k] : "l";
            const size_t left = a == "r" ? pad : (a == "c" ? pad / 2 : 0);
            out += std::string(left, ' ') + cell + std::string(pad - left, ' ');
            if (k + 1 < cols) out += " | ";
        }
        mdPut(mLog, out + "\n", color, LLFontGL::getFontMonospace());
    };
    for (size_t k = 0; k < rows.size(); ++k)
    {
        draw_row(rows[k], k < header_rows ? MD_HEAD : MD_INK);
        if (k + 1 == header_rows)
        {
            std::string rule = "  ";
            for (size_t c = 0; c < cols; ++c)
            {
                for (size_t n = 0; n < width[c]; ++n) rule += "-";
                if (c + 1 < cols) rule += "-+-";
            }
            mdPut(mLog, rule + "\n", MD_HEAD, LLFontGL::getFontMonospace());
        }
    }
    mLog->setCursorAndScrollToEnd();
}

void FSFloaterConsole::addMarkdownLine(const std::string& raw)
{
    std::string line = raw;
    while (!line.empty() && (line.back() == '\r')) line.pop_back();

    const size_t first = line.find_first_not_of(" \t");
    std::string text = first == std::string::npos ? std::string() : line.substr(first);

    // Table rows are buffered until the table ends
    if (!mInCode && !text.empty() && text[0] == '|')
    {
        mTableRows.push_back(text);
        return;
    }
    flushTable();

    if (text.compare(0, 3, "```") == 0)
    {
        mInCode = !mInCode;
        return;
    }
    if (mInCode)
    {
        mdPut(mLog, "  " + line + "\n", MD_MONO, LLFontGL::getFontMonospace());
        mLog->setCursorAndScrollToEnd();
        return;
    }
    // Horizontal rule
    if (text.size() >= 3 && text.find_first_not_of('-') == std::string::npos)
    {
        mdPut(mLog, "  ------------\n", MD_HEAD, nullptr);
        mLog->setCursorAndScrollToEnd();
        return;
    }
    // Headings
    size_t level = 0;
    while (level < text.size() && text[level] == '#') ++level;
    if (level > 0 && level <= 6 && level < text.size() && text[level] == ' ')
    {
        mdPut(mLog, text.substr(level + 1) + "\n", MD_HEAD, level <= 2 ? LLFontGL::getFontSansSerifBig() : LLFontGL::getFontSansSerifBold());
        mLog->setCursorAndScrollToEnd();
        return;
    }
    // Block quote
    U8 style = LLFontGL::NORMAL;
    if (text.compare(0, 2, "> ") == 0)
    {
        mdPut(mLog, "  | ", MD_HEAD, nullptr);
        text = text.substr(2);
        style = LLFontGL::ITALIC;
    }
    // Bullets and numbered items
    const std::string indent = first != std::string::npos && first > 0 ? std::string(first, ' ') : std::string();
    if (text.compare(0, 2, "- ") == 0 || text.compare(0, 2, "* ") == 0)
    {
        mdPut(mLog, indent + "  \xE2\x80\xA2 ", MD_HEAD, nullptr);
        text = text.substr(2);
    }
    else
    {
        mdPut(mLog, indent, MD_INK, nullptr);
    }
    appendInline(text, MD_INK, style);
    mdPut(mLog, "\n", MD_INK, nullptr);
    mLog->setCursorAndScrollToEnd();
}

void FSFloaterConsole::addMarkdown(const std::string& text)
{
    size_t from = 0;
    while (from <= text.size())
    {
        const size_t nl = text.find('\n', from);
        if (nl == std::string::npos)
        {
            if (from < text.size()) addMarkdownLine(text.substr(from));
            break;
        }
        addMarkdownLine(text.substr(from, nl - from));
        from = nl + 1;
    }
    flushTable();
    mInCode = false;
}

void FSFloaterConsole::streamText(const std::string& delta)
{
    mStreamBuf += delta;
    size_t nl;
    while ((nl = mStreamBuf.find('\n')) != std::string::npos)
    {
        addMarkdownLine(mStreamBuf.substr(0, nl));
        mStreamBuf.erase(0, nl + 1);
    }
}

void FSFloaterConsole::streamFlush()
{
    if (!mStreamBuf.empty()) addMarkdownLine(mStreamBuf);
    mStreamBuf.clear();
    flushTable();
    mInCode = false;
}

void FSFloaterConsole::setBusy(bool busy)
{
    mBusy = busy;
    mInput->setEnabled(!busy);
    mBusyIndicator->setVisible(busy);
    if (busy) mBusyIndicator->start();
    else mBusyIndicator->stop();
    if (!busy) mInput->setFocus(true);
}

void FSFloaterConsole::onSubmit()
{
    if (mBusy) return;
    std::string text = mInput->getText();
    LLStringUtil::trim(text);
    if (text.empty()) return;
    mInput->clear();
    if (!isAdmin())
    {
        addLine("admin only: log in as an estate manager first", true);
        return;
    }
    addLine("> " + text);
    if (text == "/show")
    {
        std::string report = describeConfig();
        LLStringUtil::trim(report);
        addMarkdown(report);
        return;
    }
    // Settings the error messages ask for; handled here, never sent to the sim.
    if (text.compare(0, 6, "/port ") == 0 || text.compare(0, 5, "/key ") == 0 || text.compare(0, 5, "/url ") == 0)
    {
        std::string value = text.substr(text.find(' ') + 1);
        LLStringUtil::trim(value);
        if (text[1] == 'u')
        {
            // Full endpoint, e.g. http://127.0.0.1:9200/mcp-craftsim for an ssh -L tunnel
            gSavedSettings.setString("FSConsoleMcpUrl", value);
            addLine("MCP url set to " + value);
        }
        else if (text[1] == 'p')
        {
            S32 port = 0;
            if (!LLStringUtil::convertToS32(value, port) || port < 1 || port > 65535)
            {
                addLine("port must be a number from 1 to 65535, e.g. /port 9200", true);
                return;
            }
            gSavedSettings.setS32("FSConsoleMcpPort", port);
            addLine("MCP port set to " + value);
        }
        else
        {
            gSavedSettings.setString("FSConsoleMcpKey", value);
            addLine("MCP private key path set to " + value);
        }
        return;
    }
    setBusy(true);
    if (text[0] == '/')
    {
        std::string command = text.substr(1);
        LLCoros::instance().launch("FSConsoleCommand",
            boost::bind(&FSFloaterConsole::commandCoro, getHandle(), command));
    }
    else
    {
        LLCoros::instance().launch("FSConsoleDialog",
            boost::bind(&FSFloaterConsole::dialogCoro, getHandle(), text, mHistory));
    }
}

// static
void FSFloaterConsole::commandCoro(LLHandle<LLFloater> handle, std::string command)
{
    Http http("FSConsoleCommand");
    bool is_error = false;
    std::string text = runCommand(http, command, is_error);
    if (FSFloaterConsole* self = fromHandle(handle))
    {
        self->addLine(text.empty() ? "(no output)" : text, is_error);
        self->setBusy(false);
    }
}

// static
void FSFloaterConsole::dialogCoro(LLHandle<LLFloater> handle, std::string question, LLSD history)
{
    Http http("FSConsoleDialog");

    // Report the outcome to the floater if it is still open and stop.
    const F64 started = LLTimer::getTotalSeconds();
    auto finish = [&handle, started](const std::string& text, bool is_error, const LLSD* history_out, bool already_shown = false)
    {
        if (FSFloaterConsole* self = fromHandle(handle))
        {
            if (history_out) self->mHistory = *history_out;
            if (is_error) self->addLine(text.empty() ? "(no output)" : text, true);
            else
            {
                if (!already_shown) self->addMarkdown(text.empty() ? "(no output)" : text);
                const S32 tenths = ll_round((F32)(LLTimer::getTotalSeconds() - started) * 10.f);
                self->addLine("  (answered in " + std::to_string(tenths / 10) + "." + std::to_string(tenths % 10) + " seconds)");
            }
            self->setBusy(false);
        }
    };

    std::string key = envVar("OPENCODEGO_API_KEY");
    if (key.empty()) key = envVar("LLM_API_KEY");
    if (key.empty())
    {
        finish("LLM key missing: set OPENCODEGO_API_KEY (or LLM_API_KEY) in the environment or the .env file", true, nullptr);
        return;
    }
    // Live feedback in the log: which round, and which tool with what arguments.
    auto progress = [&handle](const std::string& text)
    {
        if (FSFloaterConsole* self = fromHandle(handle)) self->addLine(text);
    };
    const std::string rounds = std::to_string(MAX_ROUNDS);

    const std::string base = cfg("FSConsoleLlmUrl", "LLM_BASE_URL", "https://opencode.ai/zen/go/v1");
    const std::string model = cfg("FSConsoleLlmModel", "LLM_MODEL", "glm-5.3-flash");

    if (!history.isArray() || history.size() == 0)
    {
        history = LLSD::emptyArray();
        history.append(message("system",
            "You administer an OpenSim region through its server console tools. "
            "Prefer read-only 'show ...' commands, keep answers short, and say what you ran. "
            "If you do not know a command, call list_console_commands once to discover it instead of guessing. "
            "This sim runs ZEngine. For script load use 'zengine top 20' (CPU time in handlers), '--events', '--collisions', '--sleep', 'zengine top --status' or 'zengine top 20 --status <state>'; times are cumulative since script start, so for who is heavy NOW run it twice a minute apart and compare. Name every script with script name, prim name and region, not just the UUID; 'zengine vars <uuid>' gives these. For object size use the tools largest_objects (regionName, top, rankBy 'prims' fast or 'bytes' heavy; bytes only measures the top 'candidates' linksets by prim count, so a 1-prim object with a huge mesh can be missed: then use object_size on the suspect) and object_size (regionName, objectId: total bytes by asset type, shared assets counted in full in each object). To measure over an interval take sample A, call wait_seconds (1-60), then take sample B; never use other tools as a delay. Quote SCRIPT ERROR log lines whole, not just the UUID. Division-by-zero errors from 'Animesh - Cycle Animations' seen around startup were a ZEngine bug, now fixed: do not blame the script unless they recur in fresh log lines after that. To read a script's source use 'zengine include show <prim-uuid> <item-name>'. Known sim limitation: it looks the prim up in an arbitrary region and ignores 'change region', so 'No prim found in region X' means this limitation, not a wrong UUID: report that once instead of retrying; the item name must be one word. Region-bound commands (show scene...) print nothing unless a region is selected: run 'change region <name>' first (see 'show regions'), "
            "and 'change region root' when done, since the console context is shared with the server operator. "
            "Give the best answer you can within a few tool calls. "
            "State-changing commands are blocked; tell the admin the exact command to confirm. "
            "The admin's viewer (not you, not the sim) opens the ssh tunnel and mints the JWT. If asked which key signs the JWT, "
            "which key logs in over ssh, or about the ports and endpoint, answer from this report and do not run console commands for it:\n" +
            describeConfig()));
    }
    history.append(message("user", question));

    LLSD tool_defs;
    std::string err;
    if (!llmToolDefs(http, tool_defs, err))
    {
        finish("console unavailable: " + err, true, nullptr);
        return;
    }

    // Cloudflare (error 1010) rejects default client user agents; Go also routes on a session id.
    LLCore::HttpHeaders::ptr_t llm_headers = std::make_shared<LLCore::HttpHeaders>();
    llm_headers->append("Authorization", "Bearer " + key);
    llm_headers->append("User-Agent", "craftstorm-admin/1.0");
    const std::string llm_session = LLUUID::generateNewID().asString();
    llm_headers->append("x-opencode-session", llm_session);

    for (S32 round = 0; round < MAX_ROUNDS; ++round)
    {
        if (!fromHandle(handle)) return;   // floater closed meanwhile
        progress("  [round " + std::to_string(round + 1) + "/" + rounds + "] thinking...");

        LLSD request;
        request["model"] = model;
        request["messages"] = history;
        request["tools"] = tool_defs;

        // Tokens are shown as they arrive; a plain request is the fallback when streaming is unavailable
        LLSD msg;
        bool streamed = false;
        {
            std::string stream_err;
            auto on_text = [&handle](const std::string& d) { if (FSFloaterConsole* self = fromHandle(handle)) self->streamText(d); };
            auto alive = [&handle]() { return fromHandle(handle) != nullptr; };
            streamed = streamCompletion(base + "/chat/completions", key, llm_session, request, on_text, alive, msg, stream_err);
            if (FSFloaterConsole* self = fromHandle(handle)) self->streamFlush();
            if (!streamed && stream_err == "cancelled") return;
        }
        if (!streamed)
        {
            LLSD reply;
            if (!http.post(base + "/chat/completions", request, llm_headers, reply, err))
            {
                finish("LLM request failed: " + err, true, nullptr);
                return;
            }
            msg = reply["choices"][0]["message"];
        }
        if (!msg.isMap())
        {
            finish("LLM returned no message", true, nullptr);
            return;
        }
        history.append(msg);

        const LLSD& calls = msg["tool_calls"];
        if (!calls.isArray() || calls.size() == 0)
        {
            trimHistory(history);
            finish(msg["content"].asString(), false, &history, streamed && !msg["content"].asString().empty());
            return;
        }
        for (LLSD::array_const_iterator it = calls.beginArray(); it != calls.endArray(); ++it)
        {
            const std::string name = (*it)["function"]["name"].asString();
            LLSD args = LLSD::emptyMap();
            boost::system::error_code ec;
            boost::json::value parsed = boost::json::parse((*it)["function"]["arguments"].asString(), ec);
            if (!ec) args = LlsdFromJson(parsed);

            bool is_error = false;
            std::string out;
            if (name == WAIT_TOOL)
            {
                F32 secs = llclamp((F32)args["seconds"].asReal(), 1.f, MAX_WAIT_SECS);
                progress("  [round " + std::to_string(round + 1) + "/" + rounds + "] waiting " + std::to_string((S32)secs) + " s...");
                llcoro::suspendUntilTimeout(secs);
                out = "waited " + std::to_string((S32)secs) + " seconds";
            }
            else if (!isLlmTool(name))
            {
                out = "unknown tool " + name;
            }
            else if (name == "run_console_command")
            {
                out = runCommand(http, args["command"].asString(), is_error);
            }
            else
            {
                out = callTool(http, name, args, is_error);
            }
            std::string shown = args.has("command") ? args["command"].asString() : std::string();
            progress("  [round " + std::to_string(round + 1) + "/" + rounds + "] tool: " + name
                     + (shown.empty() ? "" : "  " + shown) + (is_error ? "  (failed)" : ""));
            LLSD tool_msg = message("tool", out.substr(0, 8000));
            tool_msg["tool_call_id"] = (*it)["id"].asString();
            history.append(tool_msg);
        }
    }

    // Out of rounds: one last call without tools so the admin gets a summary, not an error.
    if (!fromHandle(handle)) return;
    progress("  [limit " + rounds + "/" + rounds + "] summarizing without tools...");
    history.append(message("user", "Tool call limit reached. Answer now with what you have found so far, without calling more tools."));
    LLSD final_request;
    final_request["model"] = model;
    final_request["messages"] = history;
    LLSD final_reply;
    if (!http.post(base + "/chat/completions", final_request, llm_headers, final_reply, err))
    {
        finish("stopped: tool loop limit reached (" + err + ")", true, nullptr);
        return;
    }
    LLSD final_msg = final_reply["choices"][0]["message"];
    history.append(final_msg);
    trimHistory(history);
    finish(final_msg["content"].asString(), false, &history);
}
