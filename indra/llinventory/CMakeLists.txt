# -*- cmake -*-

project(llinventory)

include(00-Common)
include(LLCommon)
include(LLCoreHttp)

set(llinventory_SOURCE_FILES
    llcategory.cpp
    lleconomy.cpp #<FS:Ansariel> OpenSim legacy economy
    llfoldertype.cpp
    llinventory.cpp
    llinventorydefines.cpp
    llinventorygoose.cpp
    llinventorysettings.cpp
    llinventorytype.cpp
    lllandmark.cpp
    llnotecard.cpp
    llparcel.cpp
    llpermissions.cpp
    llsaleinfo.cpp
    llsettingsbase.cpp
    llsettingsdaycycle.cpp
    llsettingssky.cpp
    llsettingswater.cpp
    lltransactionflags.cpp
    lluserrelations.cpp
    )
    
set(llinventory_HEADER_FILES
    CMakeLists.txt

    llcategory.h
    lleconomy.h #<FS:Ansariel> OpenSim legacy economy
    llfoldertype.h
    llinventory.h
    llinventorydefines.h
    llinventoryflat.h
    llinventorygoose.h
    llinventorysettings.h
    llinventorytype.h
    llinvtranslationbrdg.h
    lllandmark.h
    llnotecard.h
    llparcel.h
    llparcelflags.h
    llpermissions.h
    llpermissionsflags.h
    llsaleinfo.h
    llsettingsbase.h
    llsettingsdaycycle.h
    llsettingssky.h
    llsettingswater.h
    lltransactionflags.h
    lltransactiontypes.h
    lluserrelations.h
    )

list(APPEND llinventory_SOURCE_FILES ${llinventory_HEADER_FILES})

# Optional Goose fast path for the inventory cache (goose/inventory/inv_decode.goose).
# Off by default; with -DUSE_GOOSE=ON the Goose compiler turns it into C that is built into
# this library. Callers fall back to the normal parser whenever the fast path declines.
option(USE_GOOSE "Build the Goose inventory-cache fast path" OFF)
set(GOOSE_EXECUTABLE "" CACHE FILEPATH "Path to the Goose compiler (used when USE_GOOSE=ON)")
if (USE_GOOSE)
    if (NOT GOOSE_EXECUTABLE)
        message(FATAL_ERROR "USE_GOOSE=ON needs -DGOOSE_EXECUTABLE=/path/to/goose")
    endif ()
    set(GOOSE_GEN_DIR ${CMAKE_CURRENT_BINARY_DIR}/goose_gen)
    file(MAKE_DIRECTORY ${GOOSE_GEN_DIR})
    set(GOOSE_INV_SRC ${CMAKE_SOURCE_DIR}/../goose/inventory/inv_decode.goose)
    add_custom_command(
        OUTPUT ${GOOSE_GEN_DIR}/goose_inv.c ${GOOSE_GEN_DIR}/goose_inv.h
        COMMAND ${GOOSE_EXECUTABLE} -O2 --standalone --header ${GOOSE_GEN_DIR}/goose_inv.h
                -o ${GOOSE_GEN_DIR}/goose_inv.c ${GOOSE_INV_SRC}
        DEPENDS ${GOOSE_INV_SRC}
        COMMENT "Goose: inv_decode.goose -> C")
    list(APPEND llinventory_SOURCE_FILES ${GOOSE_GEN_DIR}/goose_inv.c)
    set_source_files_properties(${GOOSE_GEN_DIR}/goose_inv.c PROPERTIES LANGUAGE C GENERATED TRUE SKIP_PRECOMPILE_HEADERS TRUE)
    if (WINDOWS)
        # Generated code redefines WIN32_LEAN_AND_MEAN/NOMINMAX; not ours to fix.
        set_source_files_properties(${GOOSE_GEN_DIR}/goose_inv.c PROPERTIES COMPILE_FLAGS "/wd4005 /WX-")
    endif ()
    set_source_files_properties(llinventorygoose.cpp PROPERTIES OBJECT_DEPENDS ${GOOSE_GEN_DIR}/goose_inv.h)
endif ()

add_library (llinventory ${llinventory_SOURCE_FILES})
if (USE_GOOSE)
    target_include_directories(llinventory PRIVATE ${GOOSE_GEN_DIR})
    target_compile_definitions(llinventory PUBLIC LL_GOOSE=1)
    if (NOT WINDOWS)
        target_link_libraries(llinventory pthread m)
    endif ()
endif ()

target_link_libraries( llinventory llcommon llmath llmessage llxml )
target_include_directories( llinventory  INTERFACE   ${CMAKE_CURRENT_SOURCE_DIR})

if (USE_PRECOMPILED_HEADERS)
    target_precompile_headers(llinventory REUSE_FROM llprecompiled)
endif ()

#add unit tests
if (LL_TESTS)
    INCLUDE(LLAddBuildTest)
    SET(llinventory_TEST_SOURCE_FILES
      # no real unit tests yet!
      )
    LL_ADD_PROJECT_UNIT_TESTS(llinventory "${llinventory_TEST_SOURCE_FILES}")

    #set(TEST_DEBUG on)
    set(test_libs llinventory llmath llcorehttp llfilesystem )
    LL_ADD_INTEGRATION_TEST(inventorymisc "" "${test_libs}")
    LL_ADD_INTEGRATION_TEST(llparcel "" "${test_libs}")
    LL_ADD_INTEGRATION_TEST(llpermissions "" "${test_libs}")
    LL_ADD_INTEGRATION_TEST(llsaleinfo "" "${test_libs}")
    LL_ADD_INTEGRATION_TEST(lluserrelations "" "${test_libs}")
endif (LL_TESTS)
