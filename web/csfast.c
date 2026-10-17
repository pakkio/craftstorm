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
 */
#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include <stdint.h>
#include <string.h>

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
 * same dtoa routines float.__round__ uses. */
static PyObject *
round_float(double x, int nd)
{
    char *s = PyOS_double_to_string(x, 'f', nd, 0, NULL);
    if (!s) return NULL;
    double r = PyOS_string_to_double(s, NULL, NULL);
    PyMem_Free(s);
    if (r == -1.0 && PyErr_Occurred()) return NULL;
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

static PyMethodDef methods[] = {
    {"bytes_to_uuid", cs_bytes_to_uuid, METH_O, "16 bytes -> canonical lowercase uuid string"},
    {"terse_parse", cs_terse_parse, METH_VARARGS, "parse ImprovedTerseObjectUpdate object blocks"},
    {"pack_transform", cs_pack_transform, METH_O, "compact a transform dict; NotImplemented for unusual input"},
    {NULL, NULL, 0, NULL}
};

static struct PyModuleDef moddef = {PyModuleDef_HEAD_INIT, .m_name = "csfast", .m_size = -1, .m_methods = methods};

PyMODINIT_FUNC PyInit_csfast(void) { return PyModule_Create(&moddef); }
