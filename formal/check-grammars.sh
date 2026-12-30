#!/bin/sh
# Lean 4.19 plus Node with the generated K parsers. --c also needs Clang.
set -eu
cd "$(dirname "$0")/.."
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
mkdir -p "$build/formal"
export LEAN_PATH="$build"
modules=""
if [ "${1:-}" = "--c" ]; then
  shift
  modules="ProductEnvelope PatternQuotient PatternWorklist PatternMinimization PatternOrder PatternNormalForm PatternBinding
           CGrammar CMachine CControl CActions CHandles CRecode CObservation"
fi
for module in SimpleGrammar SimpleImage FactorHandles \
              BoundaryGrammar BoundaryInput BoundaryOutput BoundaryCheck \
              BoundaryDomain BoundaryRoundtrip BoundaryClosed BoundaryInstance $modules
do
  lean -DwarningAsError=true -o "$build/formal/$module.olean" "formal/$module.lean"
done
if [ -n "$modules" ]; then
  sh formal/check-c.sh "$@"
else
  node formal/grammar-instances.mjs "$@" > "$build/Instances.lean"
  lean -DwarningAsError=true "$build/Instances.lean"
fi
