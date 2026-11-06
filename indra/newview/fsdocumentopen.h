/**
 * @file fsdocumentopen.h
 * @brief Open a document kept in inventory in the system's own program.
 *
 * A PDF, Word, Excel, PowerPoint or OpenDocument file is stored on a CraftSim grid as a Notecard-typed
 * item named with the file's extension. A notecard editor would show the file as noise, so double-clicking
 * such an item fetches the asset, takes the file out of the notecard header the grid adds, checks that the
 * content really is what the name says, saves it in the cache's "documents" folder and opens it with the
 * program the operating system uses for that kind of file (Acrobat, Word, Excel, PowerPoint, LibreOffice).
 *
 * The check matters: a legacy binary Office file renamed "x.docx" would open in Word with macros. Files are
 * also marked as coming from the internet on Windows, so Office opens them in Protected View.
 */

#ifndef FS_DOCUMENTOPEN_H
#define FS_DOCUMENTOPEN_H

#include "lluuid.h"

class LLInventoryItem;

namespace FSDocumentOpen
{
    // True for a notecard-typed item whose name ends in a document extension.
    bool isDocumentItem(const LLInventoryItem* item);

    // Open an item of the agent's own inventory (object_id null) or one inside an object's contents.
    void open(const LLInventoryItem* item, const LLUUID& object_id = LLUUID::null);

    // Upload a PDF, Word, Excel, PowerPoint or OpenDocument file from disk into the agent's inventory as a
    // notecard-typed item named like the file. The file is checked first: its extension must be one of
    // those and its content must really be that kind, and it must be at most 10 MB.
    void upload(const std::string& filename);
}

#endif // FS_DOCUMENTOPEN_H
