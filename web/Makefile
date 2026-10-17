# Build and run the Cython-compiled bridge.   make help
PYTHON ?= $(shell test -x ../.venv/bin/python && echo ../.venv/bin/python || echo python3)
SO      = $(wildcard bridge_c*.so)

.PHONY: help build-bridge-c clean-bridge-c run-compiled test-compiled build-fast clean-fast
help:
	@echo "make build-bridge-c   compile bridge.py to bridge_c*.so (needs gcc, cython, setuptools)"
	@echo "make clean-bridge-c   remove the generated files"
	@echo "make run-compiled     start the cluster with the compiled bridge"
	@echo "make test-compiled    run the unit tests against the compiled module"
	@echo "make build-fast       build the csfast C extension (bridge.py uses it automatically if present)"
	@echo "make clean-fast       remove it"

# Rebuilds only when bridge.py is newer than the module.
bridge_c.stamp: bridge.py build_bridge_c.sh
	PYTHON=$(PYTHON) ./build_bridge_c.sh
	@touch $@

build-bridge-c: bridge_c.stamp

clean-bridge-c:
	./build_bridge_c.sh clean
	rm -f bridge_c.stamp

run-compiled: build-bridge-c
	CRAFTSTORM_COMPILED=1 $(PYTHON) cluster.py

# The tests import `bridge`; alias it to the compiled module for the run.
test-compiled: build-bridge-c
	$(PYTHON) -c "import sys, unittest; sys.path.insert(0, '.'); import bridge_c; \
	assert bridge_c.__file__.endswith('.so'); sys.modules['bridge'] = bridge_c; \
	r = unittest.TextTestRunner(verbosity=0).run(unittest.defaultTestLoader.discover('tests', pattern='test_*.py')); \
	sys.exit(not r.wasSuccessful())"

# The C hot paths (csfast.c). bridge.py imports csfast if it is built and
# keeps its Python versions otherwise; tests/test_csfast.py checks they agree.
csfast.stamp: csfast.c setup_fast.py
	$(PYTHON) setup_fast.py build_ext --inplace
	@touch $@

build-fast: csfast.stamp

clean-fast:
	rm -rf csfast*.so csfast.stamp build
