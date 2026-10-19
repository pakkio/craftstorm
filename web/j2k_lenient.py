"""Lenient JPEG2000 decode through OpenJPEG's own library (ctypes).

The grid holds texture assets whose codestream stops mid-tile. The viewer
decodes them anyway -- llimagej2coj.cpp calls
opj_decoder_set_strict_mode(OPJ_FALSE), so missing packets become zero
coefficients and the picture comes out at lower detail instead of not at all.
imagecodecs has no switch for that, and the old fallback shelled out to
opj_decompress, which nobody has on Windows -- every such texture rendered
white (birdbath, fountain, ...).

This loads openjp2 (the viewer build ships openjp2.dll; the Linux imagecodecs
and Pillow wheels bundle libopenjp2; CRAFTSTORM_OPENJP2 can point anywhere
else) and runs the same lenient decode in-process.

It is also the reduced-resolution decoder: with max_edge it stops at the
coarsest wavelet level that still covers the size the browser gets, the way
the viewer decodes at a discard level, instead of decoding every level and
throwing most of the pixels away in the resize.
"""
import ctypes
import glob
import importlib.util
import os

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
_CANDIDATES = [
    os.environ.get("CRAFTSTORM_OPENJP2", ""),
    os.path.join(_HERE, "..", "build-vc170-64", "newview", "Release", "openjp2.dll"),
    os.path.join(_HERE, "..", "build-vc170-64", "newview", "RelWithDebInfo", "openjp2.dll"),
    "openjp2.dll", "libopenjp2.so.7", "libopenjp2.dylib",
]

OPJ_CODEC_J2K = 0
OPJ_CODEC_JP2 = 2


class _Comp(ctypes.Structure):
    _fields_ = [("dx", ctypes.c_uint32), ("dy", ctypes.c_uint32),
                ("w", ctypes.c_uint32), ("h", ctypes.c_uint32),
                ("x0", ctypes.c_uint32), ("y0", ctypes.c_uint32),
                ("prec", ctypes.c_uint32), ("bpp", ctypes.c_uint32),
                ("sgnd", ctypes.c_uint32), ("resno_decoded", ctypes.c_uint32),
                ("factor", ctypes.c_uint32), ("data", ctypes.POINTER(ctypes.c_int32)),
                ("alpha", ctypes.c_uint16)]


class _Image(ctypes.Structure):
    _fields_ = [("x0", ctypes.c_uint32), ("y0", ctypes.c_uint32),
                ("x1", ctypes.c_uint32), ("y1", ctypes.c_uint32),
                ("numcomps", ctypes.c_uint32), ("color_space", ctypes.c_int),
                ("comps", ctypes.POINTER(_Comp)),
                ("icc_profile_buf", ctypes.c_void_p), ("icc_profile_len", ctypes.c_uint32)]


_READ_FN = ctypes.CFUNCTYPE(ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p)
_SKIP_FN = ctypes.CFUNCTYPE(ctypes.c_int64, ctypes.c_int64, ctypes.c_void_p)
_SEEK_FN = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_int64, ctypes.c_void_p)

_lib = None
_lib_error = None


def _wheel_copies():
    """libopenjp2 as the imagecodecs / Pillow manylinux wheels bundle it
    (auditwheel renames it <pkg>.libs/libopenjp2-<hash>.so.<ver>)."""
    out = []
    for pkg, libs in (("imagecodecs", "imagecodecs.libs"), ("PIL", "pillow.libs")):
        try:
            spec = importlib.util.find_spec(pkg)
        except (ImportError, ValueError):
            continue
        if spec and spec.origin:
            site = os.path.dirname(os.path.dirname(spec.origin))
            out += sorted(glob.glob(os.path.join(site, libs, "libopenjp2*")))
    return out


def _load():
    global _lib, _lib_error
    if _lib or _lib_error:
        return _lib
    for path in _CANDIDATES + _wheel_copies():
        if not path:
            continue
        try:
            lib = ctypes.CDLL(os.path.normpath(path) if os.sep in path else path)
        except OSError:
            continue
        if not hasattr(lib, "opj_decoder_set_strict_mode"):
            continue   # older than 2.5: cannot be lenient, no point using it
        lib.opj_create_decompress.restype = ctypes.c_void_p
        lib.opj_create_decompress.argtypes = [ctypes.c_int]
        lib.opj_set_default_decoder_parameters.argtypes = [ctypes.c_void_p]
        lib.opj_setup_decoder.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        lib.opj_decoder_set_strict_mode.argtypes = [ctypes.c_void_p, ctypes.c_int]
        lib.opj_set_decoded_resolution_factor.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        lib.opj_stream_create.restype = ctypes.c_void_p
        lib.opj_stream_create.argtypes = [ctypes.c_size_t, ctypes.c_int]
        lib.opj_stream_set_read_function.argtypes = [ctypes.c_void_p, _READ_FN]
        lib.opj_stream_set_skip_function.argtypes = [ctypes.c_void_p, _SKIP_FN]
        lib.opj_stream_set_seek_function.argtypes = [ctypes.c_void_p, _SEEK_FN]
        lib.opj_stream_set_user_data.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
        lib.opj_stream_set_user_data_length.argtypes = [ctypes.c_void_p, ctypes.c_uint64]
        lib.opj_read_header.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.POINTER(_Image))]
        lib.opj_decode.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(_Image)]
        lib.opj_end_decompress.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        lib.opj_image_destroy.argtypes = [ctypes.POINTER(_Image)]
        lib.opj_stream_destroy.argtypes = [ctypes.c_void_p]
        lib.opj_destroy_codec.argtypes = [ctypes.c_void_p]
        _lib = lib
        return _lib
    _lib_error = "openjp2 >= 2.5 not found (set CRAFTSTORM_OPENJP2 to its path)"
    return None


def available():
    return _load() is not None


def reduce_factor(long_edge, max_edge):
    """Wavelet levels to skip: the most that keep the long edge >= max_edge
    (each level halves it, rounding up). 0 when max_edge is 0 or not smaller."""
    factor = 0
    while max_edge and (long_edge + (2 << factor) - 1) >> (factor + 1) >= max_edge:
        factor += 1
    return factor


def decode(raw, max_edge=0):
    """Decode JPEG2000 bytes leniently. Returns an HxWxC uint8 array, at the
    coarsest resolution whose long edge is still >= max_edge when one is given."""
    lib = _load()
    if lib is None:
        raise RuntimeError(_lib_error)
    is_j2k = raw[:4] == b"\xff\x4f\xff\x51"
    data = bytes(raw)
    state = {"pos": 0}

    def _read(buf, n, _user):
        left = len(data) - state["pos"]
        if left <= 0:
            return ctypes.c_size_t(-1).value     # (OPJ_SIZE_T)-1: end of stream
        n = min(n, left)
        ctypes.memmove(buf, data[state["pos"]:state["pos"] + n], n)
        state["pos"] += n
        return n

    def _skip(n, _user):
        n = max(min(n, len(data) - state["pos"]), -state["pos"])
        state["pos"] += n
        return n

    def _seek(n, _user):
        if n < 0 or n > len(data):
            return 0
        state["pos"] = n
        return 1

    read_cb, skip_cb, seek_cb = _READ_FN(_read), _SKIP_FN(_skip), _SEEK_FN(_seek)
    codec = lib.opj_create_decompress(OPJ_CODEC_J2K if is_j2k else OPJ_CODEC_JP2)
    stream = lib.opj_stream_create(1 << 16, 1)
    image = ctypes.POINTER(_Image)()
    try:
        params = ctypes.create_string_buffer(1 << 16)   # opj_dparameters_t, generously sized
        lib.opj_set_default_decoder_parameters(params)
        if not lib.opj_setup_decoder(codec, params):
            raise RuntimeError("opj_setup_decoder failed")
        lib.opj_decoder_set_strict_mode(codec, 0)
        lib.opj_stream_set_read_function(stream, read_cb)
        lib.opj_stream_set_skip_function(stream, skip_cb)
        lib.opj_stream_set_seek_function(stream, seek_cb)
        lib.opj_stream_set_user_data(stream, None, None)
        lib.opj_stream_set_user_data_length(stream, len(data))
        if not lib.opj_read_header(stream, codec, ctypes.byref(image)):
            raise RuntimeError("opj_read_header failed")
        if max_edge:
            hdr = image.contents
            factor = reduce_factor(max(hdr.x1 - hdr.x0, hdr.y1 - hdr.y0), max_edge)
            # Refused past the codestream's own decomposition levels: take fewer.
            while factor and not lib.opj_set_decoded_resolution_factor(codec, factor):
                factor -= 1
        if not lib.opj_decode(codec, stream, image):
            raise RuntimeError("opj_decode failed even in lenient mode")
        lib.opj_end_decompress(codec, stream)
        img = image.contents
        n = img.numcomps
        c0 = img.comps[0]
        w, h = c0.w, c0.h
        planes = []
        for i in range(n):
            c = img.comps[i]
            if c.w != w or c.h != h or not c.data:
                continue   # subsampled/odd planes are not used for avatar or prim textures
            arr = np.ctypeslib.as_array(c.data, shape=(h * w,)).astype(np.int64)
            if c.sgnd:
                arr = arr + (1 << (c.prec - 1))
            if c.prec > 8:
                arr = arr >> (c.prec - 8)
            elif c.prec < 8:
                arr = arr << (8 - c.prec)
            planes.append(np.clip(arr, 0, 255).astype(np.uint8).reshape(h, w))
        if not planes:
            raise RuntimeError("no decodable components")
        return np.stack(planes, axis=2)
    finally:
        if image:
            lib.opj_image_destroy(image)
        lib.opj_stream_destroy(stream)
        lib.opj_destroy_codec(codec)
