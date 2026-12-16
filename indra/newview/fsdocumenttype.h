/**
 * @file fsdocumenttype.h
 * @brief Documents kept in inventory as notecard-typed items: which kind a file is.
 *
 * CraftSim stores a PDF, Word, Excel, PowerPoint or OpenDocument file byte for byte as a Notecard-typed
 * asset and names the item with the file's extension ("report.pdf"). The grid's asset service wraps any
 * notecard that does not start with "Linden text version" in a notecard header when it is fetched, so the
 * viewer gets  header + file + "}"  and has to take the file out again.
 *
 * Nothing here touches viewer state, so it can be tested on its own (see fsdocumenttype_test.cpp).
 */

#ifndef FS_DOCUMENTTYPE_H
#define FS_DOCUMENTTYPE_H

#include <string>

namespace FSDocumentType
{
    enum class Kind
    {
        Unsupported,   // not "None": X11 defines that as a macro
        Pdf,
        Docx,   // Word
        Xlsx,   // Excel
        Pptx,   // PowerPoint
        Odt,    // OpenDocument text
        Ods,    // OpenDocument spreadsheet
        Odp     // OpenDocument presentation
    };

    // The kind an item name says it is, from its extension (case-insensitive), or Kind::Unsupported.
    Kind kindFromName(const std::string& name);

    // The kind the bytes really are, from their content, or Kind::Unsupported. Legacy binary Office files
    // (doc, xls, ppt) are not recognised on purpose: they can carry macros.
    Kind kindFromContent(const std::string& data);

    // The file inside the notecard header the grid adds, or the data unchanged when it is not wrapped.
    std::string unwrapNotecard(const std::string& data);

    // A name that is safe as a file name on every platform: no path separators or reserved characters,
    // no control characters, no trailing dots or spaces, at most 80 bytes, never empty.
    std::string safeFileName(const std::string& name);

    const char* label(Kind kind);      // "PDF", "Word document", ...
    const char* iconName(Kind kind);   // texture name for the inventory icon, "" for Kind::Unsupported
}

#endif // FS_DOCUMENTTYPE_H
