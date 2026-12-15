#!/usr/bin/env bash
set -euo pipefail

# Exercise the command-line compiler and runtime paths.

echo "Running './tests/integration.sh' ..."

TMP_DIR=`mktemp -d`
trap 'rm -rf "$TMP_DIR"' EXIT

./objects/compile.mjs 'x = |x; x x' "$TMP_DIR/inline.ko"
./objects/decompile.mjs "$TMP_DIR/inline.ko" | grep -q '^----- main -----$'
./objects/inspect.mjs "$TMP_DIR/inline.ko" | grep -q '^format: k-object$'
./objects/inspect.mjs --kir "$TMP_DIR/inline.ko" | grep -q '"format": "k-ir"'
./kir.mjs --help | grep -q 'Export the KIR-P JSON view'
./kir.mjs "$TMP_DIR/inline.ko" | grep -q '"format": "k-ir"'
./objects/validate.mjs "$TMP_DIR/inline.ko" | grep -q '^OK object$'
./kir.mjs "$TMP_DIR/inline.ko" > "$TMP_DIR/inline.kir.json"
./objects/validate.mjs --kir "$TMP_DIR/inline.kir.json" | grep -q '^OK KIR-P$'
printf '[["open-product",[]]]' > "$TMP_DIR/input.pattern.json"
./kir.mjs --retype __main__ --input-pattern "$TMP_DIR/input.pattern.json" "$TMP_DIR/inline.ko" > "$TMP_DIR/inline.retyped.kir.json"
./objects/validate.mjs --kir "$TMP_DIR/inline.retyped.kir.json" | grep -q '^OK KIR-P$'
printf '[["closed-product",[]]]' > "$TMP_DIR/unit.pattern.json"
printf '()' | ./objects/compile.mjs > "$TMP_DIR/stdin.ko"
./objects/decompile.mjs "$TMP_DIR/stdin.ko" | grep -q '^----- main -----$'
./objects/compile.mjs --format kvm '()' | grep -q '"format": "k-vm"'
./objects/compile.mjs --format kvm '()' > "$TMP_DIR/stdin.kvm"
grep -q '"format": "k-vm"' "$TMP_DIR/stdin.kvm"
grep -q '"layer": "KVM-P"' "$TMP_DIR/stdin.kvm"
grep -q '"isPolymorphic": true' "$TMP_DIR/stdin.kvm"
grep -q '"__main__"' "$TMP_DIR/stdin.kvm"
./objects/compile.mjs "$TMP_DIR/stdin.ko" "$TMP_DIR/poly-object.kvm"
grep -q '"layer": "KVM-P"' "$TMP_DIR/poly-object.kvm"
grep -q '"isPolymorphic": true' "$TMP_DIR/poly-object.kvm"
./objects/compile.mjs 'id = ();' "$TMP_DIR/export.klib"
./objects/compile.mjs --lib "$TMP_DIR/export.klib" --use id:alias 'alias' "$TMP_DIR/export.ko"
./objects/decompile.mjs "$TMP_DIR/export.ko" | grep -q '^----- main -----$'
node ./codecs/unit.mjs --parse | ./k.mjs --lib "$TMP_DIR/export.klib" --use id:alias 'alias' | node ./codecs/unit.mjs --print | grep -qx '{}'
node ./codecs/unit.mjs --parse | ./kvm.mjs --lib "$TMP_DIR/export.klib" --use id:alias 'alias' | node ./codecs/unit.mjs --print | grep -qx '{}'
node ./codecs/unit.mjs --parse | ./k.mjs "$TMP_DIR/export.ko" | node ./codecs/unit.mjs --print | grep -qx '{}'
node ./codecs/unit.mjs --parse > "$TMP_DIR/unit.wire"
./k.mjs --uvm --lib "$TMP_DIR/export.klib" --use id:alias 'alias' "$TMP_DIR/unit.wire" | cmp - "$TMP_DIR/unit.wire"
./k.mjs --engine uvm-native "$TMP_DIR/export.ko" < "$TMP_DIR/unit.wire" | cmp - "$TMP_DIR/unit.wire"
for compiler in backends/bin/kvm-compile.mjs ktvm/bin/ktvm-compile.mjs uvm/bin/uvm-compile.mjs; do
  "./$compiler" --input-pattern "$TMP_DIR/unit.pattern.json" "$TMP_DIR/export.ko" -o "$TMP_DIR/program-native"
  "$TMP_DIR/program-native" < "$TMP_DIR/unit.wire" | cmp - "$TMP_DIR/unit.wire"
  "./$compiler" --target=wasm '?{} {} |ok' -o "$TMP_DIR/program.wasm"
  ./backends/wasm/bin/k-wasm-run.mjs "$TMP_DIR/program.wasm" "$TMP_DIR/unit.wire" |
    ./codecs/k-print.mjs | grep -qx 'ok'
done
./backends/bin/kvm-compile.mjs --target=wasm --input-pattern "$TMP_DIR/unit.pattern.json" \
  "$TMP_DIR/stdin.kvm" "$TMP_DIR/program.wasm"
./backends/wasm/bin/k-wasm-run.mjs "$TMP_DIR/program.wasm" < "$TMP_DIR/unit.wire" | cmp - "$TMP_DIR/unit.wire"
./objects/compile.mjs lib/integer.k "$TMP_DIR/integer.klib"
./backends/bin/kvm-compile.mjs --relation inc "$TMP_DIR/integer.klib" "$TMP_DIR/program-native"
printf '42' | ./codecs/int.mjs --parse | "$TMP_DIR/program-native" |
  ./codecs/int.mjs --print | grep -qx '43'
printf 'a' | node ./codecs/k-parse.mjs --input-type '?< {} a, {} b >' > "$TMP_DIR/a.wire"
if ./k.mjs '/b' "$TMP_DIR/a.wire" > "$TMP_DIR/failed.wire" 2> "$TMP_DIR/failed.err"; then
  echo "expected failed UVM relation to exit nonzero" >&2
  exit 1
fi
test ! -s "$TMP_DIR/failed.wire"
grep -q 'k expression evaluated to undefined' "$TMP_DIR/failed.err"
node ./codecs/unit.mjs --parse | ./kvm.mjs "$TMP_DIR/export.ko" | node ./codecs/unit.mjs --print | grep -qx '{}'
if ./k.mjs --lib "$TMP_DIR/export.klib" --lib "$TMP_DIR/export.klib" '()' > "$TMP_DIR/two-lib.out" 2> "$TMP_DIR/two-lib.err"; then
  echo "expected repeated --lib to fail" >&2
  exit 1
fi
grep -q -- '--lib may be specified at most once' "$TMP_DIR/two-lib.err"
if ./objects/compile.mjs --lib "$TMP_DIR/export.klib" --lib "$TMP_DIR/export.klib" '()' "$TMP_DIR/two-lib.ko" > "$TMP_DIR/two-lib-compile.out" 2> "$TMP_DIR/two-lib-compile.err"; then
  echo "expected repeated k-compile --lib to fail" >&2
  exit 1
fi
grep -q -- '--lib may be specified at most once' "$TMP_DIR/two-lib-compile.err"
if ./kvm.mjs --lib "$TMP_DIR/export.klib" --lib "$TMP_DIR/export.klib" '()' > "$TMP_DIR/two-lib-kvm.out" 2> "$TMP_DIR/two-lib-kvm.err"; then
  echo "expected repeated k-vm --lib to fail" >&2
  exit 1
fi
grep -q -- '--lib may be specified at most once' "$TMP_DIR/two-lib-kvm.err"
if ./objects/compile.mjs "$TMP_DIR/missing.k" > "$TMP_DIR/missing.out" 2> "$TMP_DIR/missing.err"; then
  echo "expected missing .k input to fail" >&2
  exit 1
fi
grep -q 'Input file not found:' "$TMP_DIR/missing.err"

echo '["zebara", "ela", "kupa", ala, owca]' | node ./codecs/k-parse.mjs | ./k.mjs '{.1 0,.3 1}' | node ./codecs/k-print.mjs | grep -Fqx '["ela",ala]'
echo 
echo "a" | ./codecs/k-parse.mjs --input-type '?< {} a, X b, ...>' | ./k.mjs '{() i, /a o}' | ./codecs/show.mjs > "$TMP_DIR/polymorphic-relation.wire" 2> "$TMP_DIR/polymorphic-relation.show"
grep -Fqx '{{}|a i, {} o} ?{<{}=X0 a, (...) b, ...> i, X0 o}' "$TMP_DIR/polymorphic-relation.show"
./codecs/k-print.mjs "$TMP_DIR/polymorphic-relation.wire" | grep -qx '{i:a,o:{}}'
echo
echo '-21' | node ./codecs/int.mjs --parse | node ./codecs/int.mjs --print | grep -qx -- '-21'
echo
node ./codecs/unit.mjs --parse | node ./codecs/unit.mjs --print | grep -qx '{}'
echo 
if ./k.mjs -k Examples/nat.k > "$TMP_DIR/dash-k.out" 2> "$TMP_DIR/dash-k.err"; then
  echo "expected -k to fail" >&2
  exit 1
fi
grep -q -- '-k is no longer supported' "$TMP_DIR/dash-k.err"
if ./kvm.mjs -k Examples/nat.k > "$TMP_DIR/dash-k-kvm.out" 2> "$TMP_DIR/dash-k-kvm.err"; then
  echo "expected k-vm -k to fail" >&2
  exit 1
fi
grep -q -- '-k is no longer supported' "$TMP_DIR/dash-k-kvm.err"
echo
compile_step() {
  local prev="$1"
  local src="$2"
  local out="$3"
  local use_spec="$4"
  local uses=()
  [ -n "$use_spec" ] && uses=(--use "$use_spec")
  if [ -n "$prev" ]; then
    ./objects/compile.mjs --lib "$prev" "${uses[@]}" "$src" "$out"
  else
    ./objects/compile.mjs "${uses[@]}" "$src" "$out"
  fi
}

compile_step "" core.k "$TMP_DIR/core.klib" ""
compile_step "$TMP_DIR/core.klib" lib/ieee.k "$TMP_DIR/ieee-types.klib" "bit[] bits[]"
compile_step "$TMP_DIR/ieee-types.klib" Examples/ieee-arithmetics.k "$TMP_DIR/ieee.klib" "bit[] sign[] exp11[] frac52[] float64[] all_ones_exponent? exp0 finite_float64? frac0 inf_float64? nan_float64? neg_inf neg_zero negate_float64 pos_inf pos_zero qnan zero_exponent? zero_float64?"
MUL=`./objects/extract-aliases.mjs "$TMP_DIR/ieee.klib" | grep '^mul = @' | sed 's/^mul = \(@[^;]*\);.*$/\1/'`
DIV=`./objects/extract-aliases.mjs "$TMP_DIR/ieee.klib" | grep '^div = @' | sed 's/^div = \(@[^;]*\);.*$/\1/'`
ARG=0.12
printf "$ARG * $ARG = "
MUL_RESULT=$(echo "$ARG" | ./codecs/ieee.mjs --parse | ./k.mjs --engine=uvm-wasm --lib "$TMP_DIR/ieee.klib" "{()x,()y} $MUL .result" | ./codecs/ieee.mjs --print)
echo "$MUL_RESULT"
test "$MUL_RESULT" = "0.0144"
printf "$ARG / $ARG = "
DIV_RESULT=$(echo "$ARG" | ./codecs/ieee.mjs --parse | ./k.mjs --engine=uvm-wasm --lib "$TMP_DIR/ieee.klib" "{()x,()y} $DIV .result" | ./codecs/ieee.mjs --print)
echo "$DIV_RESULT"
test "$DIV_RESULT" = "1"
echo
