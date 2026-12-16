#pragma once
#include <string>
// Converts an FBX file (binary or ASCII) to a temporary GLB (geometry, normals, uv0, base colours).
// Returns false and fills error on failure.
bool LLFbxToGlb(const std::string& fbx_path, const std::string& glb_path, std::string& error);
