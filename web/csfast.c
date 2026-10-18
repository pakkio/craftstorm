/*
 * csfast -- C versions of the bridge's hottest byte-level functions.
 *
 * Every function here has a pure-Python twin in bridge.py that defines its
 * behaviour; tests/test_csfast.py fuzzes both against each other. bridge.py
 * imports this module if it is built and silently keeps the Python versions
 * if not.   Build: make build-fast   (needs gcc and the Python headers)
 *
 *   bytes_to_uuid(b)                  16 bytes -> "xxxxxxxx-xxxx-..." (lowercase)
 *   terse_parse(data, pos, count)     ImprovedTerseObjectUpdate object blocks
 *   pack_transform(obj)               {localId,pos,rot} -> [id,x,y,z,qx,qy,qz,qw] (rounded)
 *   te_extract / volume_params        TextureEntry and path/profile decoding of compressed updates
 *   abs_pos / rebuild_cells / drop_scan / release_scan   the visibility loop's per-object scans
 */
#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include <stdint.h>
#include <string.h>
#include <math.h>

#if !defined(__BYTE_ORDER__) || __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "csfast assumes a little-endian host (the wire format is little-endian)"
#endif

static const char HEXD[] = "0123456789abcdef";

/* ---------------------------------------------------------------- uuid */
static PyObject *
cs_bytes_to_uuid(PyObject *self, PyObject *arg)
{
    Py_buffer view;
    if (PyObject_GetBuffer(arg, &view, PyBUF_SIMPLE) < 0)
        return NULL;
    if (view.len != 16) {
        PyBuffer_Release(&view);
        PyErr_SetString(PyExc_ValueError, "bytes is not a 16-char string");
        return NULL;
    }
    const unsigned char *b = (const unsigned char *)view.buf;
    char out[36];
    int o = 0;
    for (int i = 0; i < 16; i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10)
            out[o++] = '-';
        out[o++] = HEXD[b[i] >> 4];
        out[o++] = HEXD[b[i] & 15];
    }
    PyBuffer_Release(&view);
    return PyUnicode_FromStringAndSize(out, 36);
}

/* --------------------------------------------------------------- terse */
static inline uint16_t rd_u16(const unsigned char *p) { uint16_t v; memcpy(&v, p, 2); return v; }
static inline uint32_t rd_u32(const unsigned char *p) { uint32_t v; memcpy(&v, p, 4); return v; }
static inline double   rd_f32(const unsigned char *p) { float v; memcpy(&v, p, 4); return (double)v; }
/* Same operation order as Session._u16_to_f32: ival / 65535.0 * (upper - lower) + lower */
static inline double   u16_to_f32(uint16_t i, double lo, double hi) { return i / 65535.0 * (hi - lo) + lo; }

/*
 * terse_parse(data, pos, count) -> (entries, new_pos, err)
 *
 * Mirrors the object loop of Session._handle_terse_update: per object a
 * 1-byte-length blob, then a 2-byte-length TextureEntry that is skipped.
 *   entries : one item per object read, in order -- None where the blob was
 *             too short to hold a transform (the Python loop `continue`s),
 *             else (local_id, x, y, z, qx, qy, qz, qw)
 *   err     : 0 ok; 1 ran off the end reading a blob length (Python: IndexError);
 *             2 ran off the end reading a TextureEntry length (struct.error).
 *             Objects parsed before the error are still returned.
 */
static PyObject *
cs_terse_parse(PyObject *self, PyObject *args)
{
    Py_buffer view;
    Py_ssize_t pos, count;
    if (!PyArg_ParseTuple(args, "y*nn", &view, &pos, &count))
        return NULL;
    const unsigned char *d = (const unsigned char *)view.buf;
    Py_ssize_t len = view.len;
    PyObject *list = PyList_New(0);
    int err = 0;
    if (!list) { PyBuffer_Release(&view); return NULL; }

    for (Py_ssize_t k = 0; k < count; k++) {
        if (pos >= len) { err = 1; break; }
        Py_ssize_t n = d[pos]; pos += 1;
        Py_ssize_t bstart = pos;
        Py_ssize_t bend = pos + n < len ? pos + n : len;      /* a slice clips at the end */
        Py_ssize_t blen = bend > bstart ? bend - bstart : 0;
        pos += n;
        if (pos + 2 > len) { err = 2; break; }
        Py_ssize_t m = rd_u16(d + pos); pos += 2 + m;

        PyObject *item = NULL;
        const unsigned char *b = d + bstart;
        if (blen >= 6) {
            Py_ssize_t p = 4 + 1;                              /* local id, state */
            int agent = b[p]; p += 1;
            if (agent) p += 16;                                /* collision plane */
            if (blen >= p + 12 + 6 + 6 + 8) {
                double x = rd_f32(b + p), y = rd_f32(b + p + 4), z = rd_f32(b + p + 8);
                p += 12 + 6 + 6;
                double qx = u16_to_f32(rd_u16(b + p), -1.0, 1.0);
                double qy = u16_to_f32(rd_u16(b + p + 2), -1.0, 1.0);
                double qz = u16_to_f32(rd_u16(b + p + 4), -1.0, 1.0);
                double qw = u16_to_f32(rd_u16(b + p + 6), -1.0, 1.0);
                item = Py_BuildValue("(Iddddddd)", (unsigned int)rd_u32(b), x, y, z, qx, qy, qz, qw);
                if (!item) { Py_DECREF(list); PyBuffer_Release(&view); return NULL; }
            }
        }
        if (item == NULL) { item = Py_None; Py_INCREF(item); }
        int rc = PyList_Append(list, item);
        Py_DECREF(item);
        if (rc < 0) { Py_DECREF(list); PyBuffer_Release(&view); return NULL; }
    }
    PyBuffer_Release(&view);
    return Py_BuildValue("(Nni)", list, pos, err);
}

/* ------------------------------------------------------ pack_transform */
/* round(x, nd) exactly as Python does it: correctly rounded decimal, via the
 * same dtoa routines float.__round__ uses. Slow; kept for the hard cases. */
static PyObject *
round_float_slow(double x, int nd)
{
    char *s = PyOS_double_to_string(x, 'f', nd, 0, NULL);
    if (!s) return NULL;
    double r = PyOS_string_to_double(s, NULL, NULL);
    PyMem_Free(s);
    if (r == -1.0 && PyErr_Occurred()) return NULL;
    return PyFloat_FromDouble(r);
}

static const double POW10[] = {1.0, 10.0, 100.0, 1e3, 1e4, 1e5, 1e6};

/*
 * Fast path with the same result: for |x * 10^nd| well inside 2^52 and not
 * within a hair of a .5 boundary, the nearest integer to x * 10^nd is the
 * correctly rounded one, and r / 10^nd (exact integer over an exact power of
 * ten, one IEEE division) is the double nearest the decimal r * 10^-nd -- the
 * value the string round trip yields. Anything close to a tie, huge, NaN or
 * infinite goes to the slow routine.
 */
static int
round_d(double x, int nd, double *out)
{
    double p = POW10[nd];
    double y = x * p;
    double ay = fabs(y);
    if (ay < 4.0e15) {
        double fl = floor(y);
        double diff = fabs((y - fl) - 0.5);
        if (diff > 1e-6 + ay * 1e-12) {
            *out = nearbyint(y) / p;
            return 1;
        }
    }
    PyObject *o = round_float_slow(x, nd);
    if (!o) return 0;
    *out = PyFloat_AS_DOUBLE(o);
    Py_DECREF(o);
    return 1;
}

static PyObject *
round_float(double x, int nd)
{
    double r;
    if (!round_d(x, nd, &r)) return NULL;
    return PyFloat_FromDouble(r);
}

static int
as_double(PyObject *o, double *out)
{
    if (PyFloat_CheckExact(o)) { *out = PyFloat_AS_DOUBLE(o); return 1; }
    if (PyLong_CheckExact(o)) {
        double v = PyLong_AsDouble(o);
        if (v == -1.0 && PyErr_Occurred()) { PyErr_Clear(); return 0; }
        *out = v; return 1;
    }
    return 0;
}

/*
 * pack_transform(obj): the common case only -- an exact dict whose "pos" and
 * "rot" (or their defaults) are lists/tuples of plain floats/ints and whose
 * "localId" is a plain int. Anything else returns NotImplemented and the
 * caller uses the Python function, so odd inputs keep their exact semantics.
 */
static PyObject *
cs_pack_transform(PyObject *self, PyObject *obj)
{
    if (!PyDict_CheckExact(obj)) Py_RETURN_NOTIMPLEMENTED;
    PyObject *lid = PyDict_GetItemString(obj, "localId");           /* borrowed */
    if (!lid || !PyLong_CheckExact(lid)) Py_RETURN_NOTIMPLEMENTED;
    PyObject *pos = PyDict_GetItemString(obj, "pos");
    PyObject *rot = PyDict_GetItemString(obj, "rot");
    double v[7];
    int have_pos = pos && PyObject_IsTrue(pos) == 1;
    int have_rot = rot && PyObject_IsTrue(rot) == 1;
    if (pos && !have_pos && pos != Py_None && !PyList_CheckExact(pos) && !PyTuple_CheckExact(pos)) Py_RETURN_NOTIMPLEMENTED;
    if (rot && !have_rot && rot != Py_None && !PyList_CheckExact(rot) && !PyTuple_CheckExact(rot)) Py_RETURN_NOTIMPLEMENTED;
    if (have_pos) {
        if (!(PyList_CheckExact(pos) || PyTuple_CheckExact(pos)) || PySequence_Fast_GET_SIZE(pos) < 3) Py_RETURN_NOTIMPLEMENTED;
        for (int i = 0; i < 3; i++)
            if (!as_double(PySequence_Fast_GET_ITEM(pos, i), &v[i])) Py_RETURN_NOTIMPLEMENTED;
    } else { v[0] = v[1] = v[2] = 0.0; }
    double q[4];
    if (have_rot) {
        if (!(PyList_CheckExact(rot) || PyTuple_CheckExact(rot)) || PySequence_Fast_GET_SIZE(rot) < 4) Py_RETURN_NOTIMPLEMENTED;
        for (int i = 0; i < 4; i++)
            if (!as_double(PySequence_Fast_GET_ITEM(rot, i), &q[i])) Py_RETURN_NOTIMPLEMENTED;
    } else { q[0] = q[1] = q[2] = 0.0; q[3] = 1.0; }

    PyObject *out = PyList_New(8);
    if (!out) return NULL;
    Py_INCREF(lid);
    PyList_SET_ITEM(out, 0, lid);
    for (int i = 0; i < 3; i++) {
        PyObject *f = round_float(v[i], 3);
        if (!f) { Py_DECREF(out); return NULL; }
        PyList_SET_ITEM(out, 1 + i, f);
    }
    for (int i = 0; i < 4; i++) {
        PyObject *f = round_float(q[i], 4);
        if (!f) { Py_DECREF(out); return NULL; }
        PyList_SET_ITEM(out, 4 + i, f);
    }
    return out;
}


/* ------------------------------------------------------ TextureEntry */
/*
 * Shared walk of the TextureEntry field chain (Session._unpack_te_field):
 * a default value, then (face-bitmask, override) pairs ended by a zero mask.
 * Instead of slices, fills off[count] with the buffer offset of each face's
 * value. Returns 0 when the default does not fit (Python: values None).
 */
static int
te_field(const unsigned char *buf, Py_ssize_t n, Py_ssize_t *pos, int size, int count, Py_ssize_t *off)
{
    Py_ssize_t p = *pos;
    if (p + size > n) return 0;
    for (int i = 0; i < count; i++) off[i] = p;
    p += size;
    while (p < n) {
        uint64_t flags = 0;
        unsigned nonzero = 0;
        for (;;) {
            if (p >= n) { *pos = p; return 1; }
            unsigned sbit = buf[p++];
            flags = (flags << 7) | (sbit & 0x7F);
            nonzero |= (sbit & 0x7F);              /* Python ints do not overflow; keep "was it zero" apart */
            if (!(sbit & 0x80)) break;
        }
        if (!nonzero) break;
        if (p + size > n) { *pos = p; return 1; }
        Py_ssize_t v = p;
        p += size;
        for (int i = 0; i < count; i++)
            if ((flags >> i) & 1) off[i] = v;
    }
    *pos = p;
    return 1;
}

#define TE_MAXF 32

/*
 * te_extract(blob) -> (texture_ids, face_colors, face_tex_transforms)
 *
 * One pass for what Session._extract_texture_ids / _extract_face_colors /
 * _extract_face_tex_transforms (max_faces=32) each re-walked separately.
 */
static PyObject *
cs_te_extract(PyObject *self, PyObject *arg)
{
    Py_buffer view;
    if (PyObject_GetBuffer(arg, &view, PyBUF_SIMPLE) < 0) return NULL;
    const unsigned char *b = (const unsigned char *)view.buf;
    Py_ssize_t n = view.len;
    PyObject *ids = NULL, *cols = NULL, *tex = NULL;
    Py_ssize_t o_id[TE_MAXF], o_col[TE_MAXF], o_ss[TE_MAXF], o_st[TE_MAXF], o_os[TE_MAXF], o_ot[TE_MAXF], o_rot[TE_MAXF];
    Py_ssize_t pos = 0;

    ids = PyList_New(0); cols = PyList_New(0); tex = PyList_New(0);
    if (!ids || !cols || !tex) goto fail;
    if (n < 16 || !te_field(b, n, &pos, 16, TE_MAXF, o_id)) goto done;

    /* texture ids: zero uuid -> None, trailing Nones trimmed */
    {
        PyObject *cache[TE_MAXF]; Py_ssize_t cache_off[TE_MAXF]; int nc = 0;
        PyObject *items[TE_MAXF]; int last = -1;
        for (int i = 0; i < TE_MAXF; i++) {
            PyObject *u = NULL;
            for (int k = 0; k < nc; k++) if (cache_off[k] == o_id[i]) { u = cache[k]; break; }
            if (!u) {
                const unsigned char *q = b + o_id[i];
                int zero = 1;
                for (int k = 0; k < 16; k++) if (q[k]) { zero = 0; break; }
                if (zero) u = Py_None, Py_INCREF(u);
                else {
                    char out[36]; int o = 0;
                    for (int k = 0; k < 16; k++) {
                        if (k == 4 || k == 6 || k == 8 || k == 10) out[o++] = '-';
                        out[o++] = HEXD[q[k] >> 4]; out[o++] = HEXD[q[k] & 15];
                    }
                    u = PyUnicode_FromStringAndSize(out, 36);
                    if (!u) { for (int k = 0; k < i; k++) Py_DECREF(items[k]); goto fail; }
                }
                cache[nc] = u; cache_off[nc] = o_id[i]; nc++;    /* cache owns the first ref */
            }
            Py_INCREF(u);
            items[i] = u;
            if (u != Py_None) last = i;
        }
        for (int i = 0; i < TE_MAXF; i++) {
            if (i <= last) { if (PyList_Append(ids, items[i]) < 0) { for (int k = i; k < TE_MAXF; k++) Py_DECREF(items[k]); for (int k = 0; k < nc; k++) Py_DECREF(cache[k]); goto fail; } }
            Py_DECREF(items[i]);
        }
        for (int k = 0; k < nc; k++) Py_DECREF(cache[k]);
    }

    /* colours */
    if (!te_field(b, n, &pos, 4, TE_MAXF, o_col)) goto done;
    {
        double v[TE_MAXF][4]; int last = -1;
        for (int i = 0; i < TE_MAXF; i++) {
            int plain = 1;
            for (int k = 0; k < 4; k++) {
                if (!round_d((255 - b[o_col[i] + k]) / 255.0, 4, &v[i][k])) goto fail;
                if (v[i][k] != 1.0) plain = 0;
            }
            if (!plain) last = i;
        }
        for (int i = 0; i <= last; i++) {
            PyObject *c = Py_BuildValue("[dddd]", v[i][0], v[i][1], v[i][2], v[i][3]);
            if (!c || PyList_Append(cols, c) < 0) { Py_XDECREF(c); goto fail; }
            Py_DECREF(c);
        }
    }

    /* texture transforms */
    if (!te_field(b, n, &pos, 4, TE_MAXF, o_ss) || !te_field(b, n, &pos, 4, TE_MAXF, o_st) ||
        !te_field(b, n, &pos, 2, TE_MAXF, o_os) || !te_field(b, n, &pos, 2, TE_MAXF, o_ot) ||
        !te_field(b, n, &pos, 2, TE_MAXF, o_rot))
        goto done_tex_empty;
    {
        double v[TE_MAXF][5]; int last = -1;
        for (int i = 0; i < TE_MAXF; i++) {
            float fu, fv; int16_t su, sv, sr;
            memcpy(&fu, b + o_ss[i], 4); memcpy(&fv, b + o_st[i], 4);
            memcpy(&su, b + o_os[i], 2); memcpy(&sv, b + o_ot[i], 2); memcpy(&sr, b + o_rot[i], 2);
            double ou = su / 32767.0, ov = sv / 32767.0;
            double rot = sr / 32768.0 * 3.141592653589793 * 2.0;
            if (!round_d((double)fu, 5, &v[i][0]) || !round_d((double)fv, 5, &v[i][1]) ||
                !round_d(ou, 5, &v[i][2]) || !round_d(ov, 5, &v[i][3]) || !round_d(rot, 5, &v[i][4]))
                goto fail;
            if (!(v[i][0] == 1.0 && v[i][1] == 1.0 && v[i][2] == 0.0 && v[i][3] == 0.0 && v[i][4] == 0.0)) last = i;
        }
        for (int i = 0; i <= last; i++) {
            PyObject *c = Py_BuildValue("[ddddd]", v[i][0], v[i][1], v[i][2], v[i][3], v[i][4]);
            if (!c || PyList_Append(tex, c) < 0) { Py_XDECREF(c); goto fail; }
            Py_DECREF(c);
        }
    }
done_tex_empty:
done:
    PyBuffer_Release(&view);
    return Py_BuildValue("(NNN)", ids, cols, tex);
fail:
    PyBuffer_Release(&view);
    Py_XDECREF(ids); Py_XDECREF(cols); Py_XDECREF(tex);
    return NULL;
}

/* -------------------------------------------------------- volume params */
static double q_cut = 0.00002, q_scale = 0.01, q_shear = 0.01, q_taper = 0.01, q_hollow = 0.00002, q_rev = 0.015;

static PyObject *
cs_configure_quanta(PyObject *self, PyObject *args)
{
    if (!PyArg_ParseTuple(args, "dddddd", &q_cut, &q_scale, &q_shear, &q_taper, &q_hollow, &q_rev)) return NULL;
    Py_RETURN_NONE;
}

static inline double minf1(double a) { return 1.0 < a ? 1.0 : a; }   /* Python min(a, 1.0) */

/*
 * volume_params(b, p) -> dict   the 23-byte path/profile block at b[p:p+23]
 * (caller has checked it fits); mirrors the dict built in
 * Session._extract_compressed_extras.
 */
static PyObject *
cs_volume_params(PyObject *self, PyObject *args)
{
    Py_buffer view; Py_ssize_t p;
    if (!PyArg_ParseTuple(args, "y*n", &view, &p)) return NULL;
    if (p < 0 || p + 23 > view.len) { PyBuffer_Release(&view); PyErr_SetString(PyExc_ValueError, "block does not fit"); return NULL; }
    const unsigned char *b = (const unsigned char *)view.buf + p;
#define U16(o) ((double)rd_u16(b + (o)))
#define S8(o)  ((double)(int8_t)b[(o)])
    double beg = minf1(U16(1) * q_cut);
    double end = minf1((50000 - U16(3)) * q_cut);
    double psx = (200 - b[5]) * q_scale, psy = (200 - b[6]) * q_scale;
    double shx = S8(7) * q_shear, shy = S8(8) * q_shear;
    double tw = S8(9) * q_scale, twb = S8(10) * q_scale, ro = S8(11) * q_scale;
    double tx = S8(12) * q_taper, ty = S8(13) * q_taper;
    double rev = b[14] * q_rev + 1.0;
    double skew = S8(15) * q_scale;
    double pb = minf1(U16(17) * q_cut);
    double pe = 1.0 - minf1(U16(19) * q_cut);
    double ph = minf1(U16(21) * q_hollow);
#undef U16
#undef S8
    PyObject *d = PyDict_New();
    int ok = d != NULL;
    long pc = b[0], prc = b[16];
    PyBuffer_Release(&view);
    if (!ok) return NULL;
    struct { const char *k; double v; int nd; } f[] = {
        {"pathBegin", beg, 5}, {"pathEnd", end, 5}, {"pathScaleX", psx, 4}, {"pathScaleY", psy, 4},
        {"pathTwist", tw, 4}, {"pathTwistBegin", twb, 4}, {"shearX", shx, 4}, {"shearY", shy, 4},
        {"radiusOffset", ro, 4}, {"taperX", tx, 4}, {"taperY", ty, 4}, {"revolutions", rev, 4}, {"skew", skew, 4},
        {"profileBegin", pb, 5}, {"profileEnd", pe, 5}, {"profileHollow", ph, 5},
    };
    PyObject *x = PyLong_FromLong(pc), *y = PyLong_FromLong(prc);
    if (!x || !y || PyDict_SetItemString(d, "pathCurve", x) < 0 || PyDict_SetItemString(d, "profileCurve", y) < 0) {
        Py_XDECREF(x); Py_XDECREF(y); Py_DECREF(d); return NULL;
    }
    Py_DECREF(x); Py_DECREF(y);
    for (size_t i = 0; i < sizeof f / sizeof f[0]; i++) {
        PyObject *r = round_float(f[i].v, f[i].nd);
        if (!r || PyDict_SetItemString(d, f[i].k, r) < 0) { Py_XDECREF(r); Py_DECREF(d); return NULL; }
        Py_DECREF(r);
    }
    return d;
}

/* ----------------------------------------------------------- visibility */
/*
 * C twins of Session._abs_pos / _rebuild_visibility_cells and the two scans in
 * _visibility_loop. They handle exact dicts/lists of plain numbers; anything
 * else (or a NaN/inf where Python would raise) returns NotImplemented and the
 * Python code runs. Distances use sqrt of the squared sum, which can differ
 * from math.dist in the last bit -- harmless for threshold tests and sorting.
 */
static PyObject *s_pos, *s_parentId, *s_rot, *s_isAvatar;

static int
read_n(PyObject *seq, int n, int exact, double *out)
{
    if (!(PyList_CheckExact(seq) || PyTuple_CheckExact(seq))) return 0;
    Py_ssize_t sz = PySequence_Fast_GET_SIZE(seq);
    if (exact ? sz != n : sz < n) return 0;
    for (int i = 0; i < n; i++)
        if (!as_double(PySequence_Fast_GET_ITEM(seq, i), &out[i])) return 0;
    return 1;
}

/* truthiness of a dict value that is expected to be an int or None: 1/0, or -1 unsupported */
static int
int_truth(PyObject *v)
{
    if (!v || v == Py_None) return 0;
    if (!PyLong_CheckExact(v)) return -1;
    int ovf;
    long x = PyLong_AsLongAndOverflow(v, &ovf);
    if (ovf) return 1;
    return x != 0;
}

/* 1 = out filled, 0 = Python would return None, -1 = unsupported (use Python) */
static int
abs_pos_c(PyObject *objects, PyObject *obj, int depth, double out[3], PyObject **raw)
{
    if (!PyDict_CheckExact(obj)) return -1;
    PyObject *pos = PyDict_GetItemWithError(obj, s_pos);
    if (!pos) return PyErr_Occurred() ? (PyErr_Clear(), -1) : 0;
    int t = PyObject_IsTrue(pos);
    if (t < 0) { PyErr_Clear(); return -1; }
    if (!t) return 0;
    PyObject *pid = PyDict_GetItemWithError(obj, s_parentId);
    if (!pid && PyErr_Occurred()) { PyErr_Clear(); return -1; }
    int hp = int_truth(pid);
    if (hp < 0) return -1;
    if (!hp || depth > 4) {
        if (raw) *raw = pos;
        return read_n(pos, 3, 0, out) ? 1 : -1;
    }
    PyObject *parent = PyDict_GetItemWithError(objects, pid);
    if (!parent) return PyErr_Occurred() ? (PyErr_Clear(), -1) : 0;
    if (!PyDict_CheckExact(parent)) return -1;
    if (PyDict_GET_SIZE(parent) == 0) return 0;
    double pp[3];
    int r = abs_pos_c(objects, parent, depth + 1, pp, NULL);
    if (r != 1) return r;
    double q[4] = {0.0, 0.0, 0.0, 1.0};
    PyObject *prot = PyDict_GetItemWithError(parent, s_rot);
    if (!prot && PyErr_Occurred()) { PyErr_Clear(); return -1; }
    if (prot) {
        int tr = PyObject_IsTrue(prot);
        if (tr < 0) { PyErr_Clear(); return -1; }
        if (tr && !read_n(prot, 4, 1, q)) return -1;
    }
    double v[3];
    if (!read_n(pos, 3, 0, v)) return -1;
    double qx = q[0], qy = q[1], qz = q[2], qw = q[3];
    double tx = 2.0 * (qy * v[2] - qz * v[1]);
    double ty = 2.0 * (qz * v[0] - qx * v[2]);
    double tz = 2.0 * (qx * v[1] - qy * v[0]);
    double ox = v[0] + qw * tx + (qy * tz - qz * ty);
    double oy = v[1] + qw * ty + (qz * tx - qx * tz);
    double oz = v[2] + qw * tz + (qx * ty - qy * tx);
    out[0] = pp[0] + ox; out[1] = pp[1] + oy; out[2] = pp[2] + oz;
    if (raw) *raw = NULL;
    return 1;
}

static PyObject *
cs_abs_pos(PyObject *self, PyObject *args)
{
    PyObject *objects, *obj;
    if (!PyArg_ParseTuple(args, "OO", &objects, &obj)) return NULL;
    if (!PyDict_CheckExact(objects)) Py_RETURN_NOTIMPLEMENTED;
    double o[3]; PyObject *raw = NULL;
    int r = abs_pos_c(objects, obj, 0, o, &raw);
    if (r < 0) Py_RETURN_NOTIMPLEMENTED;
    if (r == 0) Py_RETURN_NONE;
    if (raw) { Py_INCREF(raw); return raw; }              /* a root prim: the stored list itself */
    return Py_BuildValue("[ddd]", o[0], o[1], o[2]);
}

static PyObject *
cs_rebuild_cells(PyObject *self, PyObject *args)
{
    PyObject *objects; double cs;
    if (!PyArg_ParseTuple(args, "Od", &objects, &cs)) return NULL;
    if (!PyDict_CheckExact(objects) || cs == 0.0) Py_RETURN_NOTIMPLEMENTED;
    PyObject *cells = PyDict_New();
    if (!cells) return NULL;
    Py_ssize_t i = 0; PyObject *lid, *obj;
    while (PyDict_Next(objects, &i, &lid, &obj)) {
        if (!PyDict_CheckExact(obj)) goto unsupported;
        PyObject *av = PyDict_GetItemWithError(obj, s_isAvatar);
        if (av) { int t = PyObject_IsTrue(av); if (t < 0) { PyErr_Clear(); goto unsupported; } if (t) continue; }
        else if (PyErr_Occurred()) { PyErr_Clear(); goto unsupported; }
        double p[3];
        int r = abs_pos_c(objects, obj, 0, p, NULL);
        if (r < 0) goto unsupported;
        if (r == 0) continue;
        double fx = floor(p[0] / cs), fy = floor(p[1] / cs);
        if (!isfinite(fx) || !isfinite(fy)) goto unsupported;
        PyObject *kx = PyLong_FromDouble(fx), *ky = PyLong_FromDouble(fy);
        PyObject *key = (kx && ky) ? PyTuple_Pack(2, kx, ky) : NULL;
        Py_XDECREF(kx); Py_XDECREF(ky);
        if (!key) { Py_DECREF(cells); return NULL; }
        PyObject *lst = PyDict_GetItemWithError(cells, key);
        if (!lst) {
            if (PyErr_Occurred()) { Py_DECREF(key); Py_DECREF(cells); return NULL; }
            lst = PyList_New(0);
            if (!lst || PyDict_SetItem(cells, key, lst) < 0) { Py_XDECREF(lst); Py_DECREF(key); Py_DECREF(cells); return NULL; }
            Py_DECREF(lst);                                 /* the dict holds it now */
        }
        Py_DECREF(key);
        if (PyList_Append(lst, lid) < 0) { Py_DECREF(cells); return NULL; }
    }
    return cells;
unsupported:
    Py_DECREF(cells);
    Py_RETURN_NOTIMPLEMENTED;
}

static inline double dist3(const double a[3], const double b[3])
{
    double dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
    return sqrt(dx * dx + dy * dy + dz * dz);
}

/*
 * drop_scan(objects, sent, ref, drop_distance) -> (to_kill, stale)
 * to_kill: sent local ids farther than drop_distance that no sent child holds
 * in place; stale: sent ids with no entry in objects any more.
 */
static PyObject *
cs_drop_scan(PyObject *self, PyObject *args)
{
    PyObject *objects, *sent, *refo; double drop;
    if (!PyArg_ParseTuple(args, "OOOd", &objects, &sent, &refo, &drop)) return NULL;
    double ref[3];
    if (!PyDict_CheckExact(objects) || !PyAnySet_Check(sent) || !read_n(refo, 3, 0, ref)) Py_RETURN_NOTIMPLEMENTED;
    PyObject *snap = PySequence_Tuple(sent);
    PyObject *kill = PyList_New(0), *stale = PyList_New(0), *held = PySet_New(NULL);
    if (!snap || !kill || !stale || !held) goto error;
    Py_ssize_t n = PyTuple_GET_SIZE(snap);
    for (Py_ssize_t k = 0; k < n; k++) {
        PyObject *lid = PyTuple_GET_ITEM(snap, k);
        PyObject *o = PyDict_GetItemWithError(objects, lid);
        if (!o) { if (PyErr_Occurred()) goto error; if (PyList_Append(stale, lid) < 0) goto error; continue; }
        if (!PyDict_CheckExact(o)) goto unsupported;
        PyObject *pid = PyDict_GetItemWithError(o, s_parentId);
        if (!pid && PyErr_Occurred()) goto error;
        int t = int_truth(pid);
        if (t < 0) goto unsupported;
        if (t && PySet_Add(held, pid) < 0) goto error;
    }
    for (Py_ssize_t k = 0; k < n; k++) {
        PyObject *lid = PyTuple_GET_ITEM(snap, k);
        PyObject *o = PyDict_GetItemWithError(objects, lid);
        if (!o) { if (PyErr_Occurred()) goto error; continue; }
        PyObject *av = PyDict_GetItemWithError(o, s_isAvatar);
        if (av) { int t = PyObject_IsTrue(av); if (t < 0) goto error; if (t) continue; }
        else if (PyErr_Occurred()) goto error;
        double p[3];
        int r = abs_pos_c(objects, o, 0, p, NULL);
        if (r < 0) goto unsupported;
        if (r == 0) continue;
        if (dist3(p, ref) > drop) {
            int h = PySet_Contains(held, lid);
            if (h < 0) goto error;
            if (!h && PyList_Append(kill, lid) < 0) goto error;
        }
    }
    Py_DECREF(snap); Py_DECREF(held);
    return Py_BuildValue("(NN)", kill, stale);
unsupported:
    Py_XDECREF(snap); Py_XDECREF(kill); Py_XDECREF(stale); Py_XDECREF(held);
    Py_RETURN_NOTIMPLEMENTED;
error:
    Py_XDECREF(snap); Py_XDECREF(kill); Py_XDECREF(stale); Py_XDECREF(held);
    return NULL;
}

/*
 * release_scan(objects, ids, sent, ref, draw_distance) -> [(d, local_id), ...]
 * the not-yet-sent objects of `ids` within draw_distance, unsorted.
 */
static PyObject *
cs_release_scan(PyObject *self, PyObject *args)
{
    PyObject *objects, *ids, *sent, *refo; double draw;
    if (!PyArg_ParseTuple(args, "OOOOd", &objects, &ids, &sent, &refo, &draw)) return NULL;
    double ref[3];
    if (!PyDict_CheckExact(objects) || !PyList_CheckExact(ids) || !PyAnySet_Check(sent) || !read_n(refo, 3, 0, ref))
        Py_RETURN_NOTIMPLEMENTED;
    PyObject *out = PyList_New(0);
    if (!out) return NULL;
    Py_ssize_t n = PyList_GET_SIZE(ids);
    for (Py_ssize_t k = 0; k < n; k++) {
        PyObject *lid = PyList_GET_ITEM(ids, k);
        int in = PySet_Contains(sent, lid);
        if (in < 0) goto error;
        if (in) continue;
        PyObject *o = PyDict_GetItemWithError(objects, lid);
        if (!o) { if (PyErr_Occurred()) goto error; continue; }
        if (!PyDict_CheckExact(o)) goto unsupported;
        if (PyDict_GET_SIZE(o) == 0) continue;
        double p[3];
        int r = abs_pos_c(objects, o, 0, p, NULL);
        if (r < 0) goto unsupported;
        if (r == 0) continue;
        double d = dist3(p, ref);
        if (d <= draw) {
            PyObject *item = Py_BuildValue("(dO)", d, lid);
            if (!item || PyList_Append(out, item) < 0) { Py_XDECREF(item); goto error; }
            Py_DECREF(item);
        }
    }
    return out;
unsupported:
    Py_DECREF(out);
    Py_RETURN_NOTIMPLEMENTED;
error:
    Py_DECREF(out);
    return NULL;
}

static PyMethodDef methods[] = {
    {"bytes_to_uuid", cs_bytes_to_uuid, METH_O, "16 bytes -> canonical lowercase uuid string"},
    {"terse_parse", cs_terse_parse, METH_VARARGS, "parse ImprovedTerseObjectUpdate object blocks"},
    {"pack_transform", cs_pack_transform, METH_O, "compact a transform dict; NotImplemented for unusual input"},
    {"te_extract", cs_te_extract, METH_O, "texture ids, face colours and face transforms from a TextureEntry blob"},
    {"configure_quanta", cs_configure_quanta, METH_VARARGS, "set the volume-param quantisation constants"},
    {"volume_params", cs_volume_params, METH_VARARGS, "decode the 23-byte path/profile block"},
    {"abs_pos", cs_abs_pos, METH_VARARGS, "absolute region position of an object"},
    {"rebuild_cells", cs_rebuild_cells, METH_VARARGS, "visibility cell index from the object table"},
    {"drop_scan", cs_drop_scan, METH_VARARGS, "far objects to kill and stale sent ids"},
    {"release_scan", cs_release_scan, METH_VARARGS, "unsent objects within draw distance"},
    {NULL, NULL, 0, NULL}
};

static struct PyModuleDef moddef = {PyModuleDef_HEAD_INIT, .m_name = "csfast", .m_size = -1, .m_methods = methods};

PyMODINIT_FUNC PyInit_csfast(void)
{
    s_pos = PyUnicode_InternFromString("pos");
    s_parentId = PyUnicode_InternFromString("parentId");
    s_rot = PyUnicode_InternFromString("rot");
    s_isAvatar = PyUnicode_InternFromString("isAvatar");
    if (!s_pos || !s_parentId || !s_rot || !s_isAvatar) return NULL;
    return PyModule_Create(&moddef);
}
