#include "linden_common.h"
#include "llfbxtoglb.h"
#include "ufbx.h"
#include <cstdio>
#include <cstring>
#include <cmath>
#include <vector>
#include <string>
#include <sstream>

namespace
{
struct Prim { size_t pos, nrm, uv, idx, count; int mat; float mn[3], mx[3]; };
struct MeshOut { std::string name; std::vector<Prim> prims; };

void put(std::vector<unsigned char>& b, const void* p, size_t n)
{
    const unsigned char* c = (const unsigned char*)p; b.insert(b.end(), c, c + n);
}
}

bool LLFbxToGlb(const std::string& fbx_path, const std::string& glb_path, std::string& error)
{
    ufbx_load_opts opts = {};
    opts.target_axes = ufbx_axes_right_handed_y_up;
    opts.target_unit_meters = 1.0f;
    opts.generate_missing_normals = true;
    ufbx_error err;
    ufbx_scene* scene = ufbx_load_file(fbx_path.c_str(), &opts, &err);
    if (!scene) { error = std::string(err.description.data, err.description.length); return false; }

    std::vector<unsigned char> bin;
    std::vector<MeshOut> meshes;
    std::vector<ufbx_material*> mats;
    std::vector<uint32_t> tri(64 * 3);

    for (ufbx_node* node : scene->nodes)
    {
        ufbx_mesh* mesh = node->mesh;
        if (!mesh) continue;
        MeshOut mo; mo.name = std::string(node->name.data, node->name.length);
        ufbx_matrix g2w = node->geometry_to_world;
        ufbx_matrix nm = ufbx_matrix_for_normals(&g2w);
        for (size_t pi = 0; pi < mesh->material_parts.count; ++pi)
        {
            const ufbx_mesh_part& part = mesh->material_parts[pi];
            if (part.num_triangles == 0) continue;
            std::vector<float> P, N, T;
            P.reserve(part.num_triangles * 9); N.reserve(part.num_triangles * 9); T.reserve(part.num_triangles * 6);
            Prim pr = {}; pr.mn[0] = pr.mn[1] = pr.mn[2] = 1e30f; pr.mx[0] = pr.mx[1] = pr.mx[2] = -1e30f;
            for (uint32_t fi : part.face_indices)
            {
                ufbx_face face = mesh->faces[fi];
                if (tri.size() < face.num_indices * 3) tri.resize(face.num_indices * 3);
                uint32_t nt = ufbx_triangulate_face(tri.data(), tri.size(), mesh, face);
                for (uint32_t k = 0; k < nt * 3; ++k)
                {
                    uint32_t ix = tri[k];
                    ufbx_vec3 p = ufbx_transform_position(&g2w, ufbx_get_vertex_vec3(&mesh->vertex_position, ix));
                    ufbx_vec3 n = mesh->vertex_normal.exists
                        ? ufbx_transform_direction(&nm, ufbx_get_vertex_vec3(&mesh->vertex_normal, ix)) : ufbx_vec3{0, 1, 0};
                    double l = std::sqrt(n.x * n.x + n.y * n.y + n.z * n.z); if (l > 0) { n.x /= l; n.y /= l; n.z /= l; }
                    ufbx_vec2 t = mesh->vertex_uv.exists ? ufbx_get_vertex_vec2(&mesh->vertex_uv, ix) : ufbx_vec2{0, 0};
                    float pf[3] = {(float)p.x, (float)p.y, (float)p.z};
                    for (int c = 0; c < 3; ++c) { P.push_back(pf[c]); if (pf[c] < pr.mn[c]) pr.mn[c] = pf[c]; if (pf[c] > pr.mx[c]) pr.mx[c] = pf[c]; }
                    N.push_back((float)n.x); N.push_back((float)n.y); N.push_back((float)n.z);
                    T.push_back((float)t.x); T.push_back(1.0f - (float)t.y);
                }
            }
            pr.count = P.size() / 3;
            if (pr.count == 0) continue;
            pr.pos = bin.size(); put(bin, P.data(), P.size() * 4);
            pr.nrm = bin.size(); put(bin, N.data(), N.size() * 4);
            pr.uv = bin.size(); put(bin, T.data(), T.size() * 4);
            std::vector<uint32_t> I(pr.count); for (size_t i = 0; i < pr.count; ++i) I[i] = (uint32_t)i;
            pr.idx = bin.size(); put(bin, I.data(), I.size() * 4);
            ufbx_material* m = (pi < mesh->materials.count) ? mesh->materials[pi] : nullptr;
            int mi = -1;
            if (m) { for (size_t i = 0; i < mats.size(); ++i) if (mats[i] == m) mi = (int)i; if (mi < 0) { mats.push_back(m); mi = (int)mats.size() - 1; } }
            pr.mat = mi;
            mo.prims.push_back(pr);
        }
        if (!mo.prims.empty()) meshes.push_back(mo);
    }
    if (meshes.empty()) { ufbx_free_scene(scene); error = "no triangle meshes in FBX"; return false; }

    std::ostringstream j;
    j.precision(9);
    j << "{\"asset\":{\"version\":\"2.0\"},\"scene\":0,\"scenes\":[{\"nodes\":[";
    for (size_t i = 0; i < meshes.size(); ++i) j << (i ? "," : "") << i;
    j << "]}],\"nodes\":[";
    for (size_t i = 0; i < meshes.size(); ++i) j << (i ? "," : "") << "{\"mesh\":" << i << "}";
    j << "],\"materials\":[";
    for (size_t i = 0; i < mats.size(); ++i)
    {
        ufbx_vec4 c = mats[i]->pbr.base_color.value_vec4;
        j << (i ? "," : "") << "{\"name\":\"" << std::string(mats[i]->name.data, mats[i]->name.length) << "\",\"pbrMetallicRoughness\":{\"baseColorFactor\":["
          << c.x << "," << c.y << "," << c.z << ",1],\"metallicFactor\":0,\"roughnessFactor\":1}}";
    }
    if (mats.empty()) j << "{\"pbrMetallicRoughness\":{\"metallicFactor\":0}}";
    j << "],\"meshes\":[";
    std::ostringstream acc, bv;
    int ai = 0, bi = 0;
    for (size_t mi = 0; mi < meshes.size(); ++mi)
    {
        j << (mi ? "," : "") << "{\"primitives\":[";
        for (size_t pi = 0; pi < meshes[mi].prims.size(); ++pi)
        {
            const Prim& p = meshes[mi].prims[pi];
            size_t off[4] = {p.pos, p.nrm, p.uv, p.idx};
            size_t len[4] = {p.count * 12, p.count * 12, p.count * 8, p.count * 4};
            const char* type[4] = {"VEC3", "VEC3", "VEC2", "SCALAR"};
            int comp[4] = {5126, 5126, 5126, 5125};
            for (int k = 0; k < 4; ++k)
            {
                bv << (bi ? "," : "") << "{\"buffer\":0,\"byteOffset\":" << off[k] << ",\"byteLength\":" << len[k] << "}";
                acc << (ai ? "," : "") << "{\"bufferView\":" << bi << ",\"componentType\":" << comp[k] << ",\"count\":" << p.count << ",\"type\":\"" << type[k] << "\"";
                if (k == 0) acc << ",\"min\":[" << p.mn[0] << "," << p.mn[1] << "," << p.mn[2] << "],\"max\":[" << p.mx[0] << "," << p.mx[1] << "," << p.mx[2] << "]";
                acc << "}";
                ++bi; ++ai;
            }
            j << (pi ? "," : "") << "{\"attributes\":{\"POSITION\":" << ai - 4 << ",\"NORMAL\":" << ai - 3 << ",\"TEXCOORD_0\":" << ai - 2
              << "},\"indices\":" << ai - 1 << ",\"material\":" << (p.mat >= 0 ? p.mat : 0) << "}";
        }
        j << "]}";
    }
    j << "],\"accessors\":[" << acc.str() << "],\"bufferViews\":[" << bv.str() << "],\"buffers\":[{\"byteLength\":" << bin.size() << "}]}";
    ufbx_free_scene(scene);

    std::string js = j.str(); while (js.size() % 4) js += ' ';
    while (bin.size() % 4) bin.push_back(0);
    uint32_t total = 12 + 8 + (uint32_t)js.size() + 8 + (uint32_t)bin.size();
    FILE* f = fopen(glb_path.c_str(), "wb");
    if (!f) { error = "cannot write " + glb_path; return false; }
    uint32_t h[3] = {0x46546C67, 2, total}; fwrite(h, 4, 3, f);
    uint32_t c1[2] = {(uint32_t)js.size(), 0x4E4F534A}; fwrite(c1, 4, 2, f); fwrite(js.data(), 1, js.size(), f);
    uint32_t c2[2] = {(uint32_t)bin.size(), 0x004E4942}; fwrite(c2, 4, 2, f); fwrite(bin.data(), 1, bin.size(), f);
    fclose(f);
    return true;
}
