# Standalone native and WebAssembly programs

The compiler commands are `kvm-compile`, `ktvm-compile`, and
`uvm-compile`. Each emits a native executable by default. Pass
`--target=wasm` to emit a WebAssembly module. Select the output file
with `-o` or as the second positional argument.

Run the commands directly from a source checkout after `npm install`,
as shown below. With `@fraczak/k` installed, the corresponding
command names are available as package binaries.

## Build and run

This example builds six programs that return `ok` for a unit input.

```sh
out=$(mktemp -d)
program='?{} {} |ok'
node codecs/unit.mjs --parse > "$out/unit.wire"

node backends/bin/kvm-compile.mjs "$program" -o "$out/kvm-native"
node backends/bin/kvm-compile.mjs --target=wasm "$program" -o "$out/kvm.wasm"

node ktvm/bin/ktvm-compile.mjs "$program" -o "$out/ktvm-native"
node ktvm/bin/ktvm-compile.mjs --target=wasm "$program" -o "$out/ktvm.wasm"

node uvm/bin/uvm-compile.mjs "$program" -o "$out/uvm-native"
node uvm/bin/uvm-compile.mjs --target=wasm "$program" -o "$out/uvm.wasm"

for engine in kvm ktvm uvm; do
  "$out/$engine-native" < "$out/unit.wire" | node codecs/k-print.mjs
  node backends/wasm/bin/k-wasm-run.mjs "$out/$engine.wasm" "$out/unit.wire" |
    node codecs/k-print.mjs
done
```

Each invocation prints `"ok"`. The native executable exchanges binary
`k-wire` on stdin and stdout. `k-wasm-run` automatically selects the
host for the given WebAssembly module. It takes wire input from an
optional filename or stdin and writes wire output to stdout.

## Select a program and input schema

Use inline K source, a `.k` file, or a compiled `.ko` object. Use
`--relation name` to select an exported relation from a `.klib`.
`kvm-compile` can also read a `.kvm` artifact. For source on stdin,
pass `-` or omit the source while specifying `-o`.

kTVM and UVM specialize to a closed input schema. The compiler uses
the entry contract when it is closed, as in `?{}` above. To specialize an
open contract, pass a JSON pattern property list or a filename with
`--input-pattern`. That option also specializes kVM input.

```sh
node uvm/bin/uvm-compile.mjs --target=wasm \
  --input-pattern '[["closed-product",[]]]' '{} |ok' -o "$out/uvm.wasm"
```

The native builds use Clang. UVM Wasm uses the bundled WebAssembly compiler
on every platform.
kVM and kTVM use WABT for their Wasm builds.
