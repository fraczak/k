#!/bin/sh
# Run from any directory with Lean 4.19 on PATH. No Lake dependencies.
set -eu
cd "$(dirname "$0")/.."
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
mkdir -p "$build/formal"
export LEAN_PATH="$build"
for module in ProductEnvelope PatternQuotient PatternWorklist PatternMinimization \
              PatternOrder PatternNormalForm PatternBinding PatternPorts
do
  lean -DwarningAsError=true -o "$build/formal/$module.olean" "formal/$module.lean"
done
