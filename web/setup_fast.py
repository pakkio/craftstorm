"""Build the csfast C extension in place:  python3 setup_fast.py build_ext --inplace  (or: make build-fast)"""
from setuptools import Extension, setup

setup(
    name="csfast",
    ext_modules=[Extension(
        "csfast", ["csfast.c"],
        # -ffp-contract=off: no fused multiply-add, so the float math matches the Python twins bit for bit.
        extra_compile_args=["-O2", "-Wall", "-Wextra", "-ffp-contract=off"])],
)
