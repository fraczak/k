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

All three compilers accept `--input-pattern` to specialize against a JSON
pattern property list or a file containing one. kTVM and UVM use a closed
entry contract as the default input schema, as in `?{}` above.

```sh
node uvm/bin/uvm-compile.mjs --target=wasm \
  --input-pattern '[["closed-product",[]]]' '{} |ok' -o "$out/uvm.wasm"
```

## Reuse a compiled relation across input schemas

The `k` command uses the polymorphic UVM adapter for open envelopes and
polymorphic relations. Concrete specialization remains available when the
input envelope is closed.

The Wasm compilers for kVM, kTVM, and UVM can compile a closed kernel over
handles and embed the original polymorphic contract in the module.
`k-wasm-run` loads the contract and adapts each input frame. Compilation
can select this path from an open entry contract. Pass `--polymorphic`
to request it explicitly. For example, this relation ignores its input
and returns `ok` for any valid frame.

```sh
node uvm/bin/uvm-compile.mjs --target=wasm '{} |ok' -o "$out/uvm.wasm"
```

For native output, pass `--polymorphic` and keep the executable with
its `.kpoly.json` contract file. Invoke the pair with `k-native-run`,
which uses the same adapter. The executable contains the compiled
kernel and receives input in the closed carrier layout.

```sh
node uvm/bin/uvm-compile.mjs --polymorphic '{} |ok' -o "$out/uvm-poly"
node backends/bin/k-native-run.mjs "$out/uvm-poly" "$out/unit.wire" > "$out/ok.wire"
```

The adapter supports converged contracts with fixed inspected structure
and opaque payloads. It preserves extra fields when the relation returns
an open product. A projection of a missing field in an open product can
fail inside the compiled relation, leaving an ordered alternative available.
Schema checking still uses the original relation contract.
A closed input schema that omits a required field
is a schema error. When the carrier would change a concrete code guard,
the compiler uses the earlier carrier, which requires listed fields.

The native builds use Clang. UVM Wasm uses the bundled WebAssembly compiler
on every platform.
kVM and kTVM use WABT for their Wasm builds.

## Safe and trusted wire ingress

All standalone native executables, `k-wasm-run`, `k-native-run`, and `k`
validate incoming `k-wire` payloads in `safe` mode by default. When piping K
programs or codecs together (`P_1 | P_2`), pass `--trusted` to skip redundant
upfront payload scanning on the downstream stage while still checking `EOF`
and verifying the leading `pattern[]` header against the compiled contract:

```text
set -o pipefail
./producer < input.wire | ./consumer --trusted > output.wire
node backends/wasm/bin/k-wasm-run.mjs --trusted prog.wasm input.wire > output.wire
node backends/bin/k-native-run.mjs --trusted prog-poly input.wire > output.wire
```

Compiled artifacts do not differ between modes; `--trusted` is purely an
invocation-time ingress policy. See
[wire ingress validation](../codecs/WIRE_FORMAT.md#ingress-validation-safe-and-trusted-modes)
for the exact boundary guarantees and per-engine behavior.
