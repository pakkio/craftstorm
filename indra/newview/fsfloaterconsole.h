/**
 * @file fsfloaterconsole.h
 * @brief Admin-only sim console: plain-words dialog with a cheap LLM that drives
 *        the sim's MCP console tools, plus "/command" for console commands.
 *
 * The sim serves an MCP endpoint (craftsim, OpenSim/ApplicationPlugins/McpServer)
 * whose run_console_command tool is the server console. This floater is its client.
 * Everything is gated on the logged-in agent being an estate manager or god.
 */

#ifndef FS_FSFLOATERCONSOLE_H
#define FS_FSFLOATERCONSOLE_H

#include <string>
#include <vector>

#include "llfloater.h"
#include "llsd.h"
#include "v4color.h"

class LLLineEditor;
class LLLoadingIndicator;
class LLTextBox;
class LLTextEditor;

class FSFloaterConsole : public LLFloater
{
    friend class LLFloaterReg;

public:
    // True when the agent may use the console (estate manager or god).
    static bool isAdmin();

    bool postBuild() override;
    void onOpen(const LLSD& key) override;
    void draw() override;

private:
    FSFloaterConsole(const LLSD& key);
    ~FSFloaterConsole() override;

    void onSubmit();
    void addLine(const std::string& text, bool is_error = false);
    // Markdown subset (headings, **bold**, `code`, bullets, ``` fences) in ink colours
    void addMarkdown(const std::string& text);
    void addMarkdownLine(const std::string& line);
    void appendInline(const std::string& text, const LLColor4& base, U8 base_style);
    void flushTable();   // draws the buffered table rows
    // LLM tokens as they arrive: whole lines are rendered as markdown, the rest waits for its newline
    void streamText(const std::string& delta);
    void streamFlush();
    void setBusy(bool busy);

    // Coroutines hold only a handle: the floater may be closed mid-request.
    static void dialogCoro(LLHandle<LLFloater> handle, std::string question, LLSD history);
    static void commandCoro(LLHandle<LLFloater> handle, std::string command);
    static FSFloaterConsole* fromHandle(const LLHandle<LLFloater>& handle);

    LLTextEditor*   mLog;
    LLLineEditor*   mInput;
    LLLoadingIndicator* mBusyIndicator;   // spinner while a request is in flight
    LLTextBox*      mThinking;            // animated "thinking ..." label while busy
    std::string     mStreamBuf;           // streamed text not yet ended by a newline
    bool            mInCode;              // inside a ``` fence
    std::vector<std::string> mTableRows;   // markdown table lines waiting for the table to end
    bool            mBusy;
    LLSD            mHistory;   // OpenAI-style message array kept across turns
};

#endif // FS_FSFLOATERCONSOLE_H
