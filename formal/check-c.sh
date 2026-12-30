#!/bin/sh
# Shared by the pattern and grammar checks. LEAN_PATH is the caller's
# fresh build directory. The base pattern modules are already built.
set -eu
build=$LEAN_PATH
clang=${CLANG:-clang}
"$clang" -std=c11 -include factorization/runtime/storage.h -include factorization/runtime/wire.h \
  -include factorization/runtime/binding.h -include factorization/runtime/grammar.h \
  -x c factorization/runtime/machine.h -fsyntax-only -Xclang -ast-dump=json > "$build/source.json"
node formal/c-bind-source.mjs "$build/source.json" > "$build/Decisions.lean"
node formal/c-rule-source.mjs "$build/source.json" "$build/observed-grammar.h"
node formal/c-instances.mjs emit "$@" > "$build/observations.h"
"$clang" -std=c11 -Wall -Wextra -Werror -Wno-unused-function -I "$build" -I formal \
  formal/c-boundary.c -o "$build/observe"
"$build/observe" > "$build/observations.jsonl"
if [ "${1:-}" = "--bind" ]; then
  node formal/c-instances.mjs batches "$build/observations.jsonl" "$build" "$@"
else
  node formal/c-instances.mjs check "$build/observations.jsonl" "$@" > "$build/Batch0.lean"
fi

for module in CFind CFindMemory CArena CArenaFind CBindRow CBindScan CBind CArenaBind CBindResult \
              CVector CWorklist CVectorFields CBindFrame CBindInvariant CBindSupply CBindLoop CBindEntry \
              CParseMemory CParseTrace CParseFirst CParseFix CParse CParseChecks CParseVisit CVisitGrammar CVisitCache CVisitBind \
              CStack CStackVisit CRuleBytes CRuleCache CStackRun \
              CRefine CClassTable CRuleIntern CRuleBuild CRuleImage CRuleLinks \
              CRuleStore CRuleEdits CRuleAssembly CRuleReplay CRuleTransfer CNumbering CPartition CArrayBounds \
              CHeader CHeaderWire CHeaderChecks
do
  lean -DwarningAsError=true -o "$build/formal/$module.olean" "formal/$module.lean"
done
lean -DwarningAsError=true "$build/Decisions.lean"
if [ "${1:-}" != "--bind" ]; then
  node formal/c-handles.mjs "$build/source.json" > "$build/Handles.lean"
  lean -DwarningAsError=true "$build/Handles.lean"
fi
for batch in "$build"/Batch*.lean
do
  lean -DwarningAsError=true "$batch"
done
