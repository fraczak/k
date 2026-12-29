#!/bin/sh
# Lean 4.19 plus Node with the repository's generated K parsers.
set -eu
cd "$(dirname "$0")/.."
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
mkdir -p "$build/formal"
export LEAN_PATH="$build"
for module in SimpleGrammar SimpleImage FactorHandles \
              BoundaryGrammar BoundaryInput BoundaryOutput BoundaryCheck \
              BoundaryDomain BoundaryRoundtrip BoundaryClosed BoundaryInstance
do
  lean -DwarningAsError=true -o "$build/formal/$module.olean" "formal/$module.lean"
done
node formal/grammar-instances.mjs "$@" > "$build/Instances.lean"
lean -DwarningAsError=true "$build/Instances.lean"
