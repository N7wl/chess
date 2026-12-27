#!/bin/sh
# Builds app/js/engine/human/net.wasm and net-fma.wasm (the second one needs relaxed SIMD). Needs clang and wasm-ld 18 or newer.
set -e
cd "$(dirname "$0")"
out=../../../app/js/engine/human
flags="--target=wasm32 -O3 -ffast-math -funroll-loops -nostdlib -ffreestanding -fno-builtin -mbulk-memory -Wall -Wl,--no-entry -Wl,--strip-all -Wl,-z,stack-size=65536 -Wl,--initial-memory=1048576"
clang $flags -msimd128 net.c -o $out/net.wasm
clang $flags -msimd128 -mrelaxed-simd net.c -o $out/net-fma.wasm
ls -l $out/*.wasm
