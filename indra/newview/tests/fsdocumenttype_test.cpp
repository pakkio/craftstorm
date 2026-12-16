/**
 * @file fsdocumenttype_test.cpp
 * @brief Stand-alone test for FSDocumentType (it needs nothing from the viewer).
 *
 * Build and run (Visual Studio developer prompt, from indra/newview):
 *   cl /nologo /EHsc /std:c++17 /DFS_DOCUMENTTYPE_TEST tests\fsdocumenttype_test.cpp fsdocumenttype.cpp /I. /Fe:fsdocumenttype_test.exe
 *   fsdocumenttype_test.exe                    -> runs the checks
 *   fsdocumenttype_test.exe a.docx b.pdf ...   -> prints what each real file is
 *
 * It is not part of the CMake test list on purpose; the viewer's own tests need the whole viewer.
 */

#include "../fsdocumenttype.h"

#include <cstdio>
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>

using namespace FSDocumentType;

static int failures = 0;

#define CHECK(cond) do { if (!(cond)) { ++failures; std::printf("FAIL line %d: %s\n", __LINE__, #cond); } } while (0)

static std::string wrapped(const std::string& file)
{
    // What the grid's ViewerAsset handler returns for a notecard whose bytes are not a notecard.
    return "Linden text version 2\n{\nLLEmbeddedItems version 1\n{\ncount 0\n}\nText length " +
           std::to_string(file.size()) + "\n" + file + "}";
}

static std::string zipWith(const std::string& names)
{
    return std::string("PK\x03\x04", 4) + std::string(26, '\0') + names;
}

static std::string odf(const std::string& mime)
{
    // local header: signature, 22 bytes, name length 8, extra length 0, then "mimetype" and its content
    std::string h("PK\x03\x04", 4);
    h += std::string(22, '\0');
    h += std::string("\x08\x00", 2);   // name length at offset 26
    h += std::string("\x00\x00", 2);   // extra length at offset 28
    return h + "mimetype" + mime + "PK-rest";
}

static void checks()
{
    CHECK(kindFromName("report.pdf") == Kind::Pdf);
    CHECK(kindFromName("Report.PDF") == Kind::Pdf);
    CHECK(kindFromName("a.b.docx") == Kind::Docx);
    CHECK(kindFromName("sheet.XLSX") == Kind::Xlsx);
    CHECK(kindFromName("deck.pptx") == Kind::Pptx);
    CHECK(kindFromName("n.odt") == Kind::Odt);
    CHECK(kindFromName("n.ods") == Kind::Ods);
    CHECK(kindFromName("n.odp") == Kind::Odp);
    CHECK(kindFromName("notes.txt") == Kind::Unsupported);
    CHECK(kindFromName("old.doc") == Kind::Unsupported);      // legacy binary format: not opened
    CHECK(kindFromName("noext") == Kind::Unsupported);
    CHECK(kindFromName("trailing.") == Kind::Unsupported);
    CHECK(kindFromName("") == Kind::Unsupported);

    CHECK(kindFromContent("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n") == Kind::Pdf);
    CHECK(kindFromContent("junk%PDF-1.4 and more bytes here") == Kind::Pdf);
    CHECK(kindFromContent(zipWith("[Content_Types].xml" "word/document.xml")) == Kind::Docx);
    CHECK(kindFromContent(zipWith("[Content_Types].xml" "xl/workbook.xml")) == Kind::Xlsx);
    CHECK(kindFromContent(zipWith("[Content_Types].xml" "ppt/presentation.xml")) == Kind::Pptx);
    CHECK(kindFromContent(odf("application/vnd.oasis.opendocument.text")) == Kind::Odt);
    CHECK(kindFromContent(odf("application/vnd.oasis.opendocument.spreadsheet")) == Kind::Ods);
    CHECK(kindFromContent(odf("application/vnd.oasis.opendocument.presentation")) == Kind::Odp);
    CHECK(kindFromContent(odf("application/zip")) == Kind::Unsupported);
    CHECK(kindFromContent(zipWith("readme.txt")) == Kind::Unsupported);
    CHECK(kindFromContent(zipWith("word/document.xml")) == Kind::Unsupported);   // no [Content_Types].xml
    CHECK(kindFromContent(std::string("\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1 legacy ole2 doc", 28)) == Kind::Unsupported);
    CHECK(kindFromContent("\x89PNG\r\n\x1a\n") == Kind::Unsupported);
    CHECK(kindFromContent("short") == Kind::Unsupported);
    CHECK(kindFromContent("") == Kind::Unsupported);

    // Unwrapping: exact bytes back, including a "}" and binary in the file.
    const std::string pdf = "%PDF-1.7\n}{}\n\x00\x01\xff end";
    CHECK(unwrapNotecard(wrapped(pdf)) == pdf);
    const std::string brace = "}";
    CHECK(unwrapNotecard(wrapped(brace)) == brace);
    CHECK(unwrapNotecard(pdf) == pdf);                                     // not wrapped: unchanged
    CHECK(unwrapNotecard("") == "");
    const std::string lie = "Linden text version 2\n{\nText length 999\nshort";
    CHECK(unwrapNotecard(lie) == lie);                                      // a length beyond the data
    const std::string none = "Linden text version 2\n{\nno length here}";
    CHECK(unwrapNotecard(none) == none);
    const std::string huge = "Linden text version 2\nText length 99999999999999\nx";
    CHECK(unwrapNotecard(huge) == huge);                                    // absurd number

    // A real notecard keeps its text; the file inside is what comes back.
    CHECK(kindFromContent(unwrapNotecard(wrapped(zipWith("[Content_Types].xml" "word/document.xml")))) == Kind::Docx);

    CHECK(safeFileName("report.pdf") == "report.pdf");
    CHECK(safeFileName("a/b\\c:d*e?f\"g<h>i|j.pdf") == "a_b_c_d_e_f_g_h_i_j.pdf");
    CHECK(safeFileName("..\\..\\evil.docx") == ".._.._evil.docx");
    CHECK(safeFileName("  spaced name.xlsx  ") == "spaced name.xlsx");
    CHECK(safeFileName("trailing dots...") == "trailing dots");
    CHECK(safeFileName("") == "document");
    CHECK(safeFileName("..") == "document");
    CHECK(safeFileName(std::string("ctl\x01\x1f.pdf")) == "ctl__.pdf");
    {
        std::string longName = std::string(200, 'x') + ".pdf";
        std::string out = safeFileName(longName);
        CHECK(out.size() <= 80);
        CHECK(out.size() > 4 && out.substr(out.size() - 4) == ".pdf");        // the extension survives
        std::string utf8 = std::string(79, 'a') + "\xC3\xA9\xC3\xA9.docx";    // a cut would split an e-acute
        std::string cut = safeFileName(utf8);
        CHECK(cut.size() <= 80);
        bool whole = true;
        for (size_t i = 0; i < cut.size(); ++i)
        {
            if ((static_cast<unsigned char>(cut[i]) & 0xC0) == 0x80 && (i == 0 || static_cast<unsigned char>(cut[i - 1]) < 0x80)) whole = false;
        }
        CHECK(whole);
    }

    CHECK(std::string(iconName(Kind::Pdf)) == "Inv_Document_Pdf");
    CHECK(std::string(iconName(Kind::Odt)) == std::string(iconName(Kind::Docx)));
    CHECK(std::string(iconName(Kind::Ods)) == std::string(iconName(Kind::Xlsx)));
    CHECK(std::string(iconName(Kind::Odp)) == std::string(iconName(Kind::Pptx)));
    CHECK(std::string(iconName(Kind::Unsupported)).empty());
    CHECK(std::string(label(Kind::Xlsx)) == "Excel workbook");
}

int main(int argc, char** argv)
{
    if (argc > 1)
    {
        for (int i = 1; i < argc; ++i)
        {
            std::ifstream in(argv[i], std::ios::binary);
            std::string data((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
            std::string inner = unwrapNotecard(data);
            std::printf("%-40s name:%-26s content:%-26s unwrapped:%s\n", argv[i],
                        label(kindFromName(argv[i])), label(kindFromContent(data)),
                        inner.size() == data.size() ? "no" : "yes");
        }
        return 0;
    }
    checks();
    if (failures == 0)
    {
        std::printf("all fsdocumenttype checks passed\n");
        return 0;
    }
    std::printf("%d check(s) failed\n", failures);
    return 1;
}
