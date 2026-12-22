#!/bin/sh
# Build the Rust core and write the optimized module to dist/termen.wasm.
set -eu
cd "$(dirname "$0")/.."
cargo build --release --target wasm32-unknown-unknown -p termen-core
mkdir -p dist
wasm-opt -O3 --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext \
  --enable-mutable-globals --enable-multivalue --enable-reference-types \
  target/wasm32-unknown-unknown/release/termen_core.wasm -o dist/termen.wasm
