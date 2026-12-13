#!/bin/bash
# Builds the Goose modules into C + header, then the C++ test/benchmark.
# Usage: GOOSE=/path/to/goose/build/goose ./build.sh
set -e
cd "$(dirname "$0")"
GOOSE=${GOOSE:-goose}
$GOOSE -O2 --standalone --header goose_llsd.h -o goose_llsd.c llsd_binary.goose
gcc -O2 -c goose_llsd.c -o goose_llsd.o
g++ -O2 -std=c++20 test/llsd_bench.cpp goose_llsd.o -o test/llsd_bench -lm -lpthread
./test/llsd_bench
