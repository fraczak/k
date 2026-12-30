#!/bin/sh
# Optional C checks. CBMC 6.11, Clang, Node. No npm dependencies.
set -eu
cd "$(dirname "$0")/.."
cbmc=${CBMC:-cbmc}
"$cbmc" --version
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
"${CLANG:-clang}" -std=c11 -Wall -Wextra -Werror -Wno-unused-function \
  formal/c-arena.c -o "$build/arena"
"$build/arena"
"${CLANG:-clang}" -std=c11 -include factorization/runtime/storage.h \
  -include factorization/runtime/wire.h -include factorization/runtime/binding.h \
  -include factorization/runtime/grammar.h -x c factorization/runtime/machine.h \
  -fsyntax-only -Xclang -ast-dump=json > "$build/source.json"
# Require the complete surrounding control structure before extracting
# source ranges. check-patterns.sh --c also proves the imported decisions.
node formal/c-bind-source.mjs "$build/source.json" > "$build/Decisions.lean"
node formal/c-memory-source.mjs "$build/source.json" "$build"

verify() {
  fn=$1
  shift
  echo "Checking $fn"
  log="$build/$fn.log"
  if ! "$cbmc" formal/c-memory.c --function "$fn" --c11 --64 --slice-formula \
      --drop-unused-functions --no-malloc-may-fail --bounds-check --pointer-check \
      --pointer-overflow-check --signed-overflow-check --unwinding-assertions \
      --trace --compact-trace "$@" > "$log" 2>&1 ||
      ! grep -q "^\\[$fn.assertion\\." "$log" ||
      ! grep -q '^VERIFICATION SUCCESSFUL' "$log"
  then
    cat "$log" >&2
    exit 1
  fi
  tail -n 2 "$log"
}

for step in check_halve check_bucket check_number
do
  verify "$step" -DSTEPS -I "$build" --unsigned-overflow-check --unwind 2
done
# k_get uses while (w--) and wraps the unsigned loop variable on exit.
verify check_scalar --unwind 12
verify check_parse -DBIND_OBJECTS --object-bits 12 --unwind 1 \
  --unwindset k_get.0:4,k_nat.0:4,k_parse.4:2,k_parse.5:3,k_parse.6:2,k_parse.7:3
verify check_scan -DSTEPS -I "$build" --unsigned-overflow-check --unwind 2 --unwindset scan_rows.2:4
verify check_find --unsigned-overflow-check --unwind 6
verify check_bind -DBIND_OBJECTS --unsigned-overflow-check --unwind 2 --unwindset k_bind.4:3
verify check_arena --unsigned-overflow-check --memory-leak-check --unwind 3
verify check_arena_step --unsigned-overflow-check --memory-leak-check --unwind 3
# Pointer hashing uses unsigned wraparound. Rule lookups walk existing
# chains, including the two new heads produced by a 16-entry rebuild.
verify check_rule_chain -DFRAME_STEPS -DBIND_OBJECTS -I "$build" --unwind 2 --unwindset k_rule.1:3
verify check_rule_resize -DFRAME_STEPS -DBIND_OBJECTS -I "$build" --unwind 2 \
  --unwindset check_rule_resize.0:17,check_rule_resize.1:17,k_rule.0:17
verify check_rule_product -DFRAME_STEPS -DRULE_OBJECTS -I "$build" --unwind 2 --unwindset k_define.12:3,k_rule.1:3
verify check_rule_union -DFRAME_STEPS -DRULE_OBJECTS -I "$build" --unwind 2 --unwindset k_rule.1:3
verify check_rule_build -DFRAME_STEPS -DRULE_OBJECTS -I "$build" --unwind 2 --unwindset k_define.12:3
for step in check_cache_entry check_recursive_cache check_dispatch
do
  verify "$step" -DFRAME_STEPS -I "$build" --unsigned-overflow-check --unwind 2
done
verify check_stack_visit -DFRAME_STEPS -I "$build" --unwind 2 --unwindset visit_only.1:8
verify check_frame_grow -DFRAME_STEPS -DGROW_OBJECTS -I "$build" --unsigned-overflow-check --memory-leak-check --unwind 2
verify check_native_grow --unsigned-overflow-check --memory-leak-check --arrays-uf-always --unwind 2
verify check_arena_find --unsigned-overflow-check --memory-leak-check --unwind 3
verify check_bind_leaf --unsigned-overflow-check --memory-leak-check --unwind 1 \
  --unwindset k_bind.4:2,k_reset.0:2
verify check_grow -DGROW_OBJECTS -I "$build" --unsigned-overflow-check --memory-leak-check --unwind 2
# The rolling hash uses unsigned wraparound. All loop bounds below are
# checked by unwinding assertions. Recheck IDs with --show-loops if the
# header or CBMC version changes.
limits=k_header.0:2,k_header.1:2,k_header.2:2,k_header.3:2,k_header.4:4
limits=$limits,k_header.6:2,k_header.7:2,k_header.8:3,k_header.9:3,k_header.10:3
limits=$limits,k_header.11:2,k_header.12:2,k_header.13:2,k_header.14:4,k_header.15:2,k_header.16:3
limits=$limits,k_put.0:5,k_same.0:2,k_copy.0:2,k_get.0:2,k_write_nat.0:2,k_reset.0:2
verify check_header -DHEADER_OBJECTS --object-bits 12 --unwind 1 --unwindset "$limits"
