/**
 * @file llinventoryflat.h
 * @brief Flat per-item record produced by the Goose inventory-cache decoder
 *        (goose/inventory/inv_decode.goose). Must match its ItemRec exactly.
 */
#ifndef LL_LLINVENTORYFLAT_H
#define LL_LLINVENTORYFLAT_H

#include "stdtypes.h"

struct LLInventoryFlatItem
{
    enum : U32
    {
        P_BASE = 1, P_OWNER = 2, P_EVERYONE = 4, P_GROUP = 8, P_NEXT = 16,
        P_SALE_TYPE_INT = 32, P_SALE_PERM = 64, P_TYPE_INT = 128, P_INV_INT = 256,
        P_FLAGS = 512, P_NAME = 1024, P_DESC = 2048, P_CREATED = 4096,
        P_SALE = 8192, P_PERMS = 16384,
    };
    U32 status;              // 0 decoded; 1 = re-parse [begin, end) with LLSDBinaryParser + fromLLSD
    U32 begin, end;
    U32 present;
    U32 item_id, parent_id;  // offsets of 16 uuid bytes in the input; 0 = absent
    U32 asset_off, asset_kind;   // 1 asset_id, 2 linked_id, 3 shadow_id
    U32 creator, owner, last_owner, group;
    S32 base_mask, owner_mask, everyone_mask, group_mask, next_mask;
    U32 sale_type_off, sale_type_len; S32 sale_type_int;
    S32 sale_price; U32 sale_perm_mask;
    U32 type_off, type_len; S32 type_int;
    U32 inv_off, inv_len; S32 inv_int;
    U32 flags;
    U32 name_off, name_len, desc_off, desc_len;
    S32 created;
};

#endif
