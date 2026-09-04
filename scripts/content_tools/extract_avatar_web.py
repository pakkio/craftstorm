#!/usr/bin/env python3
"""
Extract real skinned avatar geometry + skeleton for the web/ viewer
(web/app.js, web/bridge.py) from the same source assets the C++ viewer
itself loads: indra/newview/character/avatar_{head,upper_body,lower_body}.llm
("Linden Binary Mesh") and avatar_skeleton.xml.

Binary layout of a Linden Binary Mesh v1.0 file, reverse-engineered from
LLPolyMeshSharedData::loadMesh() in indra/llappearance/llpolymesh.cpp
(the header is read as 128 bytes purely to check the "Linden Binary Mesh 1.0"
signature, then the read position is rewound to offset 24 -- so the real
record layout below starts at byte 24):

  u8      hasWeights
  u8      hasDetailTexCoords
  f32[3]  position          (translation, unused here -- verts are absolute)
  f32[3]  rotationAngles    (unused here)
  u8      rotationOrder
  f32[3]  scale             (unused here)
  u16     numVertices
  f32[3] * numVertices      coords
  f32[3] * numVertices      normals
  f32[3] * numVertices      binormals (skipped)
  f32[2] * numVertices      texCoords
  f32[2] * numVertices      detailTexCoords   (only if hasDetailTexCoords)
  f32    * numVertices      weights           (only if hasWeights)
  u16     numFaces
  u16[3] * numFaces         faces (triangle vertex indices)
  u16     numSkinJoints                        (only if hasWeights)
  char[64]* numSkinJoints   jointName (nul-padded, 64 bytes each)
  ... morph targets / remaps follow, not needed here ...

Each vertex's `weight` float encodes a 2-bone blend: joint = floor(weight),
frac = weight - joint, blended between render-list[joint] and
render-list[joint+1] with weight `frac` (see LLViewerJointMesh::updateGeometry
in indra/newview/llviewerjointmesh.cpp).

IMPORTANT: `render-list` here is NOT simply the mesh's own numSkinJoints
jointName list read out of the .llm file. It's a separate, longer list built
at load time by LLAvatarJointMesh::setupJoint() (indra/llappearance/
llavatarjointmesh.cpp), which walks the *entire* avatar skeleton depth-first
and, for every joint that mesh declares a skin weight for, inserts an extra
"filler" entry for that joint's nearest base-skeleton ancestor whenever an
extended (non-base-support) joint sits in between (e.g. mChest's declared
parent chain runs through mSpine1-4, all support="extended", so mChest's
filler ancestor is mPelvis, several joints further up) -- see SL-287 in that
file. Skipping this step and indexing the raw per-file joint list directly
is a real bug we hit here: weight values were observed up to 14.0 for a
mesh whose own numSkinJoints was only 12, and the resulting deformation
did not match the joints at all (verified by rotating a shoulder bone and
watching the wrong-looking arm move). build_render_list() below replicates
setupJoint()/getBaseSkeletonAncestor() to reconstruct the real per-mesh
index space weight values reference. Since we drive plain (non-hardware)
LBS skinning through THREE.SkinnedMesh rather than SL's own pivot-offset
GL upload path, the render list only needs to name the right bone at each
index -- THREE's own bind()-time inverse-bind-matrix computation already
gives "identity deformation at rest pose" for free, so SL's mSkinJoint
pivot/offset math (also in that function) doesn't need to be replicated.

Run from the repo root:  python3 scripts/content_tools/extract_avatar_web.py
"""
import json
import os
import struct
import sys

try:
    from lxml import etree
except ImportError:
    # Only parse/getroot/.get/.tag and child iteration are used below, all of
    # which the stdlib parser provides identically, so a missing lxml should
    # not stop anyone from regenerating the avatar data.
    import xml.etree.ElementTree as etree

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
CHARACTER_DIR = os.path.join(REPO_ROOT, "indra", "newview", "character")
OUT_DIR = os.path.join(REPO_ROOT, "web", "avatar_data")

PARTS = {
    "head": "avatar_head.llm",
    "upper_body": "avatar_upper_body.llm",
    "lower_body": "avatar_lower_body.llm",
}


def remap(x, y, z):
    """Sim (Z-up) -> three.js (Y-up), matching web/app.js's simToThree():
    three.js (x, z, -y). Applied identically to positions, normals, and
    joint offsets (all are vectors, so the same linear axis permutation is
    valid for each)."""
    return (x, z, -y)


def read_llm(path):
    HEADER_BINARY = b"Linden Binary Mesh 1.0"
    with open(path, "rb") as f:
        header = f.read(128)
        if not header.startswith(HEADER_BINARY):
            raise ValueError(f"{path}: not a Linden Binary Mesh 1.0 file")
        f.seek(24)

        has_weights, has_detail_tc = struct.unpack("<BB", f.read(2))
        f.read(3 * 4)  # position (translation)
        f.read(3 * 4)  # rotationAngles
        f.read(1)      # rotationOrder
        f.read(3 * 4)  # scale

        (num_verts,) = struct.unpack("<H", f.read(2))

        coords = [struct.unpack("<3f", f.read(12)) for _ in range(num_verts)]
        normals = [struct.unpack("<3f", f.read(12)) for _ in range(num_verts)]
        f.read(num_verts * 12)  # binormals, unused
        uvs = [struct.unpack("<2f", f.read(8)) for _ in range(num_verts)]
        if has_detail_tc:
            f.read(num_verts * 8)  # detail UVs, unused

        weights = None
        if has_weights:
            weights = list(struct.unpack(f"<{num_verts}f", f.read(num_verts * 4)))

        (num_faces,) = struct.unpack("<H", f.read(2))
        faces = [struct.unpack("<3H", f.read(6)) for _ in range(num_faces)]

        joint_names = []
        if has_weights:
            (num_skin_joints,) = struct.unpack("<H", f.read(2))
            for _ in range(num_skin_joints):
                raw = f.read(64)
                joint_names.append(raw.split(b"\x00", 1)[0].decode("ascii"))

    return {
        "coords": coords,
        "normals": normals,
        "uvs": uvs,
        "weights": weights,
        "faces": faces,
        "jointNames": joint_names,
    }


def get_base_skeleton_ancestor(name, joints):
    """Port of getBaseSkeletonAncestor() in llavatarjointmesh.cpp: climb
    parents, skipping non-base-support joints, until we hit a base-support
    joint or the root (whichever comes first)."""
    ancestor = joints[name]["parent"]
    while joints[ancestor]["parent"] is not None and joints[ancestor]["support"] != "base":
        ancestor = joints[ancestor]["parent"]
    return ancestor


def build_render_list(skeleton_order, joints, mesh_joint_names):
    """Port of LLAvatarJointMesh::setupJoint(): depth-first walk of the
    *whole* skeleton (skeleton_order is already a pre-order traversal --
    see parse_skeleton), inserting a filler ancestor entry whenever a
    mesh-declared joint's immediate parent chain isn't already the last
    thing pushed. The returned list's index is what vertex weight floats
    in this mesh actually reference -- NOT mesh_joint_names' own order."""
    declared = set(mesh_joint_names)
    render_list = []
    for name in skeleton_order:
        if name not in declared:
            continue
        ancestor = get_base_skeleton_ancestor(name, joints)
        if render_list and render_list[-1] == ancestor:
            render_list.append(name)
        else:
            render_list.append(ancestor)
            render_list.append(name)
    return render_list


def build_part_json(mesh, skeleton):
    position = []
    normal = []
    uv = []
    for c in mesh["coords"]:
        position.extend(remap(*c))
    for n in mesh["normals"]:
        normal.extend(remap(*n))
    for u in mesh["uvs"]:
        uv.extend(u)
    index = [i for tri in mesh["faces"] for i in tri]

    out = {
        "position": position,
        "normal": normal,
        "uv": uv,
        "index": index,
    }

    if mesh["weights"] is not None:
        render_list = build_render_list(skeleton["order"], skeleton["joints"], mesh["jointNames"])
        n_joints = len(render_list)
        skin_index = []
        skin_weight = []
        for w in mesh["weights"]:
            joint = int(w)  # truncation toward zero, matching the C++ (_mm_cvtt_ss2si)
            frac = w - joint
            joint = max(0, min(joint, n_joints - 1))
            joint2 = min(joint + 1, n_joints - 1)
            skin_index.extend([joint, joint2, 0, 0])
            skin_weight.extend([1.0 - frac, frac, 0.0, 0.0])
        out["jointNames"] = render_list
        out["skinIndex"] = skin_index
        out["skinWeight"] = skin_weight

    return out


def parse_skeleton(path):
    """Every joint a rigged mesh can name, which is NOT just the <bone> tree.

    avatar_skeleton.xml nests <collision_volume> elements inside the bones --
    PELVIS, BELLY, CHEST, L_UPPER_ARM, LEFT_PEC and friends. They are ordinary
    joints as far as skinning is concerned, and they are exactly what "fitted
    mesh" rigs to so a garment follows the wearer's shape sliders. Walking
    only <bone> dropped all 26 of them, so any fitted-mesh attachment had most
    of its weight land on joints the viewer had never heard of; those vertices
    fell back to the avatar root and the garment sprayed out over the avatar
    at the wrong size. Measured on a real worn asset: 70% of its total skin
    weight was on collision volumes.

    Collision volumes, unlike the bones, carry a non-identity rot and a
    per-volume scale, so both are recorded; a bone's own rot is always zero
    in this file (asserted below), which is why only positions were ever
    needed for them.
    """
    tree = etree.parse(path)
    joints = {"mRoot": {"parent": None, "pos": [0.0, 0.0, 0.0], "support": "base"}}
    order = ["mRoot"]

    def walk(element, parent_name):
        name = element.get("name")
        pos_str = element.get("pos")
        if name and pos_str:
            x, y, z = (float(v) for v in pos_str.split())
            rot = [float(v) for v in (element.get("rot") or "0 0 0").split()]
            if element.tag == "bone" and any(abs(v) > 1e-6 for v in rot):
                raise SystemExit(f"bone {name} has a non-zero rot {rot}; "
                                 "buildBoneHierarchy in app.js assumes bones are "
                                 "rotation-free at rest and would need updating")
            entry = {
                "parent": parent_name,
                "pos": list(remap(x, y, z)),
                "support": element.get("support", "base"),
            }
            if element.tag == "collision_volume":
                # Kept in SL's own frame/units; app.js converts them with the
                # same helpers it uses for every other SL rotation.
                entry["collision"] = True
                entry["rotDeg"] = rot
                entry["scale"] = [float(v) for v in
                                  (element.get("scale") or "1 1 1").split()]
            joints[name] = entry
            order.append(name)
            child_parent = name
        else:
            child_parent = parent_name
        for child in element:
            if child.tag in ("bone", "collision_volume"):
                walk(child, child_parent)

    root = tree.getroot()
    for child in root:
        if child.tag == "bone":
            # mPelvis (the skeleton file's own top-level bone) is not
            # actually the LLJoint root at runtime -- it hangs off a
            # synthetic "mRoot" above it (see LLAvatarAppearance). Without
            # this, getBaseSkeletonAncestor()'s parent-chain walk for
            # mPelvis-rooted lookups has nothing to terminate on.
            walk(child, "mRoot")

    return {"order": order, "joints": joints}


def main():
    os.makedirs(OUT_DIR, exist_ok=True)

    skeleton_path = os.path.join(CHARACTER_DIR, "avatar_skeleton.xml")
    skeleton = parse_skeleton(skeleton_path)
    with open(os.path.join(OUT_DIR, "skeleton.json"), "w") as f:
        json.dump(skeleton, f)
    print(f"skeleton.json: {len(skeleton['order'])} joints")

    for part, filename in PARTS.items():
        llm_path = os.path.join(CHARACTER_DIR, filename)
        mesh = read_llm(llm_path)
        out = build_part_json(mesh, skeleton)
        out_path = os.path.join(OUT_DIR, f"{part}.json")
        with open(out_path, "w") as f:
            json.dump(out, f)
        n_verts = len(out["position"]) // 3
        has_skin = "skinIndex" in out
        print(f"{part}.json: {n_verts} verts, {len(out['index'])//3} tris, "
              f"skinned={has_skin}" +
              (f", {len(out['jointNames'])} joints" if has_skin else ""))


if __name__ == "__main__":
    sys.exit(main())
