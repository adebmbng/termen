#!/bin/sh
# Collect the licenses of the Rust crates compiled into the wasm module.
set -eu
cd "$(dirname "$0")/.."
cargo metadata --format-version 1 --locked --filter-platform wasm32-unknown-unknown | node -e '
const fs = require("fs"), path = require("path");
const meta = JSON.parse(fs.readFileSync(0));
let out = "Rust crates compiled into termen.wasm, and their licenses.\nFor crates offered under MIT or Apache-2.0, the MIT terms apply.\n";
for (const p of meta.packages.filter(p => p.source).sort((a, b) => a.name.localeCompare(b.name))) {
  const dir = path.dirname(p.manifest_path);
  const files = fs.readdirSync(dir).filter(f => /^(licen[sc]e|copying)/i.test(f));
  const pick = files.find(f => /mit/i.test(f)) || files.find(f => !/apache/i.test(f)) || files[0];
  if (!pick) throw new Error("No license file in " + p.name);
  out += "\n" + "-".repeat(72) + "\n" + p.name + " " + p.version + " (" + p.license + ")\n" + (p.repository || "") + "\n\n" + fs.readFileSync(path.join(dir, pick), "utf8").trim() + "\n";
}
fs.writeFileSync("THIRD-PARTY-LICENSES", out);
'
