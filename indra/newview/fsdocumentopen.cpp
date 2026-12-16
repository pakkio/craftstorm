/**
 * @file fsdocumentopen.cpp
 * @brief Open a document kept in inventory in the system's own program.
 */

#include "llviewerprecompiledheaders.h"

#include "fsdocumentopen.h"
#include "fsdocumenttype.h"

#include "llagent.h"
#include "lldir.h"
#include "llfile.h"
#include "llfilesystem.h"
#include "llinventory.h"
#include "llnotificationsutil.h"
#include "llviewerassetstorage.h"
#include "llviewerassetupload.h"
#include "llviewermenufile.h"
#include "llfloaterperms.h"
#include "llfoldertype.h"
#include "llinventorytype.h"
#include "llviewerinventory.h"
#include "llviewerobject.h"
#include "llviewerobjectlist.h"
#include "llviewerregion.h"
#include "llstring.h"
#include "roles_constants.h"   // GP_OBJECT_MANIPULATE

#if LL_WINDOWS
#include <shellapi.h>
#else
#include "llprocess.h"
#endif

#include <memory>

namespace
{
    // A document is at most 10 MB on the grid; the notecard header adds a few dozen bytes.
    const S32 MAX_FETCH_BYTES = 11 * 1024 * 1024;

    struct Job
    {
        LLUUID mItemId;
        std::string mName;
    };

    void tip(const std::string& message)
    {
        LLSD args;
        args["MESSAGE"] = message;
        LLNotificationsUtil::add("SystemMessageTip", args);
    }

    std::string documentsDir()
    {
        std::string dir = gDirUtilp->getExpandedFilename(LL_PATH_CACHE, "documents");
        LLFile::mkdir(dir);
        return dir;
    }

#if LL_WINDOWS
    // The mark Windows puts on a download ("Zone.Identifier" stream, zone 3 = internet) is what makes Office
    // open a file in Protected View.
    void markFromInternet(const std::string& path)
    {
        std::wstring stream = ll_convert<std::wstring>(path) + L":Zone.Identifier";
        HANDLE h = CreateFileW(stream.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (h != INVALID_HANDLE_VALUE)
        {
            const char zone[] = "[ZoneTransfer]\r\nZoneId=3\r\n";
            DWORD written = 0;
            WriteFile(h, zone, static_cast<DWORD>(sizeof(zone) - 1), &written, nullptr);
            CloseHandle(h);
        }
    }

    bool launch(const std::string& path)
    {
        std::wstring file = ll_convert<std::wstring>(path);
        SHELLEXECUTEINFOW sei = { sizeof(sei) };
        sei.fMask = SEE_MASK_ASYNCOK;
        sei.nShow = SW_SHOWNORMAL;
        sei.lpVerb = L"open";
        sei.lpFile = file.c_str();
        return ShellExecuteExW(&sei) != FALSE;
    }
#else
    void markFromInternet(const std::string&) {}

    bool launch(const std::string& path)
    {
        LLProcess::Params params;
#if LL_DARWIN
        params.executable = "/usr/bin/open";
#else
        params.executable = "xdg-open";
#endif
        params.args.add(path);
        params.autokill = false;
        return LLProcess::create(params) != nullptr;
    }
#endif

    void onLoaded(const LLUUID& asset_uuid, LLAssetType::EType type, void* user_data, S32 status, LLExtStat ext_status)
    {
        std::unique_ptr<Job> job(static_cast<Job*>(user_data));
        if (status != 0)
        {
            tip("Could not fetch " + job->mName + " from the grid.");
            return;
        }

        LLFileSystem file(asset_uuid, type, LLFileSystem::READ);
        S32 size = file.getSize();
        if (size <= 0 || size > MAX_FETCH_BYTES)
        {
            tip(job->mName + " is empty or too large to open.");
            return;
        }
        std::string raw(static_cast<size_t>(size), '\0');
        file.read(reinterpret_cast<U8*>(&raw[0]), size);

        std::string bytes = FSDocumentType::unwrapNotecard(raw);
        FSDocumentType::Kind byName = FSDocumentType::kindFromName(job->mName);
        FSDocumentType::Kind byContent = FSDocumentType::kindFromContent(bytes);
        if (byContent == FSDocumentType::Kind::Unsupported || byContent != byName)
        {
            tip(job->mName + " is not a genuine " + FSDocumentType::label(byName) +
                " (its content does not match its name), so it was not opened.");
            return;
        }

        // Earlier copies go first; one that is still open in another program is locked and stays.
        std::string dir = documentsDir();
        gDirUtilp->deleteFilesInDir(dir, "*");

        // The usual name, then numbered ones: a copy still open in the PDF reader (or Office) is locked and can
        // neither be deleted nor overwritten, and opening the same document twice must still work.
        const std::string stem = dir + gDirUtilp->getDirDelimiter() + job->mItemId.asString().substr(0, 8);
        const std::string safe = FSDocumentType::safeFileName(job->mName);
        std::string path;
        bool saved = false;
        for (int attempt = 0; attempt < 20 && !saved; ++attempt)
        {
            path = stem + (attempt ? "_" + std::to_string(attempt) : std::string()) + "_" + safe;
            llofstream out(path.c_str(), std::ios::binary | std::ios::trunc);
            saved = out.good() && out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
        }
        if (!saved)
        {
            tip("Could not save " + job->mName + " to open it.");
            return;
        }
        markFromInternet(path);

        if (!launch(path))
        {
            tip("Could not open " + job->mName + ": no program is set up for this kind of file.");
        }
    }
}

namespace FSDocumentOpen
{

bool isDocumentItem(const LLInventoryItem* item)
{
    return item
        && item->getType() == LLAssetType::AT_NOTECARD
        && FSDocumentType::kindFromName(item->getName()) != FSDocumentType::Kind::Unsupported;
}

void open(const LLInventoryItem* item, const LLUUID& object_id)
{
    if (!item)
    {
        return;
    }
    if (!gAgent.allowOperation(PERM_COPY, item->getPermissions(), GP_OBJECT_MANIPULATE) && !gAgent.isGodlike())
    {
        tip("You need copy permission to open " + item->getName() + ".");
        return;
    }
    if (item->getAssetUUID().isNull())
    {
        tip(item->getName() + " has no content.");
        return;
    }

    LLHost source_sim = LLHost();
    if (object_id.notNull())
    {
        LLViewerObject* object = gObjectList.findObject(object_id);
        if (!object || !object->getRegion())
        {
            tip("The object holding " + item->getName() + " is no longer here.");
            return;
        }
        source_sim = object->getRegion()->getHost();
    }

    Job* job = new Job();
    job->mItemId = item->getUUID();
    job->mName = item->getName();

    tip("Fetching " + item->getName() + "...");
    gAssetStorage->getInvItemAsset(source_sim,
                                   gAgent.getID(),
                                   gAgent.getSessionID(),
                                   item->getPermissions().getOwner(),
                                   object_id,
                                   item->getUUID(),
                                   item->getAssetUUID(),
                                   item->getType(),
                                   &onLoaded,
                                   static_cast<void*>(job),
                                   true);
}

void upload(const std::string& filename)
{
    if (filename.empty())
    {
        return;
    }
    const std::string name = gDirUtilp->getBaseFileName(filename, false);

    FSDocumentType::Kind byName = FSDocumentType::kindFromName(name);
    if (byName == FSDocumentType::Kind::Unsupported)
    {
        tip("Pick a PDF, Word, Excel, PowerPoint or OpenDocument file (pdf, docx, xlsx, pptx, odt, ods, odp).");
        return;
    }

    const size_t max_bytes = 10 * 1024 * 1024;   // the grid's limit for a document
    std::string bytes;
    {
        llifstream in(filename.c_str(), std::ios::binary | std::ios::ate);
        if (!in)
        {
            tip("Could not read " + name + ".");
            return;
        }
        std::streamoff size = in.tellg();
        if (size <= 0 || static_cast<size_t>(size) > max_bytes)
        {
            tip(name + " is empty or larger than 10 MB, the limit for a document.");
            return;
        }
        bytes.resize(static_cast<size_t>(size));
        in.seekg(0);
        if (!in.read(&bytes[0], size))
        {
            tip("Could not read " + name + ".");
            return;
        }
    }

    FSDocumentType::Kind byContent = FSDocumentType::kindFromContent(bytes);
    if (byContent == FSDocumentType::Kind::Unsupported || byContent != byName)
    {
        tip(name + " is not a genuine " + FSDocumentType::label(byName) +
            " (its content does not match its name), so it was not uploaded.");
        return;
    }

    // The grid stores it byte for byte as a Notecard-typed asset: asset_type and inventory_type "notecard"
    // on NewFileAgentInventory. It is free.
    LLResourceUploadInfo::ptr_t info = std::make_shared<LLNewBufferedResourceUploadInfo>(
        bytes,
        LLAssetID::null,
        name,
        std::string(),
        0,
        LLFolderType::FT_NOTECARD,
        LLInventoryType::IT_NOTECARD,
        LLAssetType::AT_NOTECARD,
        LLFloaterPerms::getNextOwnerPerms("Uploads"),
        LLFloaterPerms::getGroupPerms("Uploads"),
        LLFloaterPerms::getEveryonePerms("Uploads"),
        0,
        LLUUID::null,
        true,
        [name](LLUUID, LLSD) { tip("Uploaded " + name + "."); },
        [](LLUUID, LLSD, std::string) { return false; });   // not handled here: the viewer shows the grid's reason

    tip("Uploading " + name + "...");
    upload_new_resource(info);
}

} // namespace FSDocumentOpen
