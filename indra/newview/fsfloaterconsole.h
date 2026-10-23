/**
 * @file fsfloaterconsole.h
 * @brief Admin-only sim console: plain-words dialog with a cheap LLM that drives
 *        the sim's MCP console tools, plus "/command" for read-only console commands.
 *
 * The sim serves an MCP endpoint (craftsim, OpenSim/ApplicationPlugins/McpServer)
 * whose run_console_command tool is the server console. This floater is its client.
 * Everything is gated on the logged-in agent being an estate manager or god.
 */

#ifndef FS_FSFLOATERCONSOLE_H
#define FS_FSFLOATERCONSOLE_H

#include "llfloater.h"
#include "llsd.h"

class LLLineEditor;
class LLLoadingIndicator;
class LLTextEditor;

class FSFloaterConsole : public LLFloater
{
    friend class LLFloaterReg;

public:
    // True when the agent may use the console (estate manager or god).
    static bool isAdmin();

    bool postBuild() override;
    void onOpen(const LLSD& key) override;

private:
    FSFloaterConsole(const LLSD& key);
    ~FSFloaterConsole() override;

    void onSubmit();
    void addLine(const std::string& text, bool is_error = false);
    void setBusy(bool busy);

    // Coroutines hold only a handle: the floater may be closed mid-request.
    static void dialogCoro(LLHandle<LLFloater> handle, std::string question, LLSD history);
    static void commandCoro(LLHandle<LLFloater> handle, std::string command);
    static FSFloaterConsole* fromHandle(const LLHandle<LLFloater>& handle);

    LLTextEditor*   mLog;
    LLLineEditor*   mInput;
    LLLoadingIndicator* mBusyIndicator;   // spinner while a request is in flight
    bool            mBusy;
    LLSD            mHistory;   // OpenAI-style message array kept across turns
};

#endif // FS_FSFLOATERCONSOLE_H
