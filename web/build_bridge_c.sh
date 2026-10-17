#!/bin/bash
# Compile bridge.py to a native extension module (bridge_c*.so) with Cython.
#
#   ./build_bridge_c.sh            # build
#   ./build_bridge_c.sh clean      # remove generated files
#
# Needs: gcc, the Python headers, and `pip install cython setuptools`.
# Run the result with  CRAFTSTORM_COMPILED=1 python3 cluster.py  (or python3 bridge_compiled.py).
# Uses $PYTHON when set, else ../.venv/bin/python if present, else python3.
set -euo pipefail
cd "$(dirname "$0")"

if [ "${1:-}" = "clean" ]; then
    rm -rf bridge_c.py bridge_c.c bridge_c*.so build
    echo "cleaned"
    exit 0
fi

PY="${PYTHON:-}"
[ -z "$PY" ] && [ -x ../.venv/bin/python ] && PY=../.venv/bin/python
PY="${PY:-python3}"

"$PY" -c "import Cython, setuptools" 2>/dev/null || { echo "need: $PY -m pip install cython setuptools" >&2; exit 1; }
command -v gcc >/dev/null || command -v cc >/dev/null || { echo "need a C compiler (gcc)" >&2; exit 1; }

# Compiled from a .py copy: as a .pyx, Cython treats C words such as `signed` as keywords.
cp bridge.py bridge_c.py
rm -f bridge_c.c
"$PY" - <<'PYEOF'
from setuptools import setup, Extension
from Cython.Build import cythonize
setup(
    script_args=["build_ext", "--inplace"],
    ext_modules=cythonize(
        [Extension("bridge_c", ["bridge_c.py"], extra_compile_args=["-O2"])],
        compiler_directives={"language_level": "3", "binding": True, "boundscheck": False},
        quiet=True))
PYEOF
ls -la bridge_c*.so
echo "built. run with: CRAFTSTORM_COMPILED=1 $PY cluster.py"
