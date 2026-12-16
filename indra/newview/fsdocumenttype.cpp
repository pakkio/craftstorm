/**
 * @file fsdocumenttype.cpp
 * @brief Documents kept in inventory as notecard-typed items: which kind a file is.
 */

#ifndef FS_DOCUMENTTYPE_TEST
#include "llviewerprecompiledheaders.h"
#endif

#include "fsdocumenttype.h"

#include <algorithm>
#include <cctype>
#include <cstring>

namespace FSDocumentType
{

namespace
{
    bool contains(const std::string& data, const char* needle)
    {
        return data.find(needle) != std::string::npos;
    }

    unsigned u16(const std::string& d, size_t at)
    {
        return static_cast<unsigned char>(d[at]) | (static_cast<unsigned char>(d[at + 1]) << 8);
    }
}

Kind kindFromName(const std::string& name)
{
    size_t dot = name.rfind('.');
    if (dot == std::string::npos || dot + 1 >= name.size())
    {
        return Kind::Unsupported;
    }
    std::string ext = name.substr(dot + 1);
    std::transform(ext.begin(), ext.end(), ext.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });

    if (ext == "pdf")  return Kind::Pdf;
    if (ext == "docx") return Kind::Docx;
    if (ext == "xlsx") return Kind::Xlsx;
    if (ext == "pptx") return Kind::Pptx;
    if (ext == "odt")  return Kind::Odt;
    if (ext == "ods")  return Kind::Ods;
    if (ext == "odp")  return Kind::Odp;
    return Kind::Unsupported;
}

Kind kindFromContent(const std::string& data)
{
    if (data.size() < 8)
    {
        return Kind::Unsupported;
    }

    // The PDF specification allows a few bytes before the header; viewers accept it in the first KiB.
    if (data.substr(0, 1024).find("%PDF-") != std::string::npos)
    {
        return Kind::Pdf;
    }

    if (std::memcmp(data.data(), "PK\x03\x04", 4) != 0)
    {
        return Kind::Unsupported;   // includes the old OLE2 files (D0 CF 11 E0): doc, xls, ppt
    }

    // OpenDocument: the first part is an uncompressed "mimetype" file.
    if (data.size() > 30 + 8 && std::memcmp(data.data() + 30, "mimetype", 8) == 0)
    {
        size_t at = 30 + u16(data, 26) + u16(data, 28);
        if (at < data.size())
        {
            std::string mime = data.substr(at, 64);
            if (mime.rfind("application/vnd.oasis.opendocument.text", 0) == 0)         return Kind::Odt;
            if (mime.rfind("application/vnd.oasis.opendocument.spreadsheet", 0) == 0)  return Kind::Ods;
            if (mime.rfind("application/vnd.oasis.opendocument.presentation", 0) == 0) return Kind::Odp;
        }
        return Kind::Unsupported;
    }

    // Office Open XML: part names appear in the local headers and again in the central directory.
    if (contains(data, "[Content_Types].xml"))
    {
        if (contains(data, "word/document.xml"))      return Kind::Docx;
        if (contains(data, "xl/workbook.xml"))        return Kind::Xlsx;
        if (contains(data, "ppt/presentation.xml"))   return Kind::Pptx;
    }
    return Kind::Unsupported;
}

std::string unwrapNotecard(const std::string& data)
{
    static const char kHead[] = "Linden text version";
    static const char kLength[] = "Text length ";

    if (data.compare(0, sizeof(kHead) - 1, kHead) != 0)
    {
        return data;
    }
    size_t at = data.find(kLength);
    if (at == std::string::npos)
    {
        return data;
    }
    size_t p = at + sizeof(kLength) - 1, q = p;
    while (q < data.size() && data[q] >= '0' && data[q] <= '9')
    {
        ++q;
    }
    if (q == p || q - p > 9)
    {
        return data;
    }
    size_t length = static_cast<size_t>(std::stoul(data.substr(p, q - p)));
    size_t start = data.find('\n', q);
    if (start == std::string::npos)
    {
        return data;
    }
    ++start;
    if (length == 0 || start + length > data.size())
    {
        return data;   // a length beyond the data is not trusted
    }
    return data.substr(start, length);
}

std::string safeFileName(const std::string& name)
{
    std::string out;
    for (unsigned char c : name)
    {
        if (c < 0x20 || c == 0x7f || std::strchr("<>:\"/\\|?*", c))
        {
            out += '_';
        }
        else
        {
            out += static_cast<char>(c);
        }
    }
    while (!out.empty() && (out.back() == '.' || out.back() == ' '))
    {
        out.pop_back();
    }
    size_t start = 0;
    while (start < out.size() && out[start] == ' ')
    {
        ++start;
    }
    out.erase(0, start);

    const size_t limit = 80;
    if (out.size() > limit)
    {
        // Keep the extension: it is what opens the file in the right program.
        size_t dot = out.rfind('.');
        std::string ext = (dot != std::string::npos && out.size() - dot <= 6) ? out.substr(dot) : std::string();
        size_t keep = limit - ext.size();
        // Do not cut a UTF-8 sequence in half.
        while (keep > 0 && (static_cast<unsigned char>(out[keep]) & 0xC0) == 0x80)
        {
            --keep;
        }
        out = out.substr(0, keep) + ext;
    }
    if (out.empty() || out == "." || out == "..")
    {
        out = "document";
    }
    return out;
}

const char* label(Kind kind)
{
    switch (kind)
    {
    case Kind::Pdf:  return "PDF";
    case Kind::Docx: return "Word document";
    case Kind::Xlsx: return "Excel workbook";
    case Kind::Pptx: return "PowerPoint presentation";
    case Kind::Odt:  return "OpenDocument text";
    case Kind::Ods:  return "OpenDocument spreadsheet";
    case Kind::Odp:  return "OpenDocument presentation";
    default:         return "document";
    }
}

const char* iconName(Kind kind)
{
    switch (kind)
    {
    case Kind::Pdf:  return "Inv_Document_Pdf";
    case Kind::Docx:
    case Kind::Odt:  return "Inv_Document_Word";
    case Kind::Xlsx:
    case Kind::Ods:  return "Inv_Document_Excel";
    case Kind::Pptx:
    case Kind::Odp:  return "Inv_Document_Slides";
    default:         return "";
    }
}

} // namespace FSDocumentType
