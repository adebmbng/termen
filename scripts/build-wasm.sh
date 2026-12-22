#!/bin/sh
# Build the Rust core and write the optimized module to dist/termen.wasm.
set -eu
cd "$(dirname "$0")/.."
# Panic messages embed source paths; keep the builder's home directory out of them.
RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/termen --remap-path-prefix=$(rustc --print sysroot)=/rust"
export RUSTFLAGS
cargo build --release --target wasm32-unknown-unknown -p termen-core
mkdir -p dist
wasm-opt -O3 --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext \
  --enable-mutable-globals --enable-multivalue --enable-reference-types \
  target/wasm32-unknown-unknown/release/termen_core.wasm -o dist/termen.wasm
if grep -qF "$HOME" dist/termen.wasm; then
  echo "dist/termen.wasm contains paths from $HOME" >&2
  exit 1
fi
