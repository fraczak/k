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

## Host a closed relation with optional providers

The uVM embedding API can substitute a provider for a K-defined relation at an
exact closed wire contract. Pass its canonical hash in `wireProviderHashes` to
`compileUVMWasm` or `generateUVMC`. The resulting manifest gives each slot's hash,
input and output layouts, ABI version, and calling convention.

For Wasm, call `instantiateUVMWasm(wasmBytes, { providers, capabilities })`. Each
provider row supplies the slot's `hash`, `input`, and `output`, plus an implementation
`id`, `version`, `target: "wasm"`, `abiVersion`, `callingConvention`, and an
`invoke(inputWire, slot)` callback. A callback can return `{ status: "OK", wire }`,
`{ status: "FAILED" }`, or `{ status: "DECLINED" }`. Its optional Boolean `guard`
receives the same arguments. A decline tries the next matching row and finally
the K body. Ordinary failure from an accepted row follows the enclosing K relation's
failure continuation. Faults and invalid results raise an embedding error.

For native, compile the generated C together with the host application. The
[C embedding header](../uvm/runtime/wire-provider.h) declares the slot query,
registry constructor, and wire entry points (`uvm_wire_instance_run` and
`uvm_wire_instance_run_trusted`). Build rows using the manifest's canonical
layout keys. Both targets accept an empty registry, retain their bindings for
the lifetime of the instance, and support `trusted` ingress (`{ trusted: true }`
in Wasm or `uvm_wire_instance_run_trusted` in C) at the outer call boundary.

The exact-normal binary64 multiplication provider supplies a row for the
`mul` definition in `Examples/ieee-arithmetics.k`. Import
`IEEE_MUL_HASH` and `createUVMIeeeMulWasmProvider` from
`@fraczak/k/uvm/ieee-mul-provider.mjs`. Compile the closed artifact with that
hash in `wireProviderHashes` and pass the row to `instantiateUVMWasm`.
For native, link `generateUVMIeeeMulNativeC()` with the generated relation
and use one owner from [ieee-mul-native.h](../uvm/runtime/ieee-mul-native.h)
per instance. The provider admits signed normal powers of two whose exact
product is also normal. Other inputs take the compiled K path.
[Equivalence argument](FOREIGN_RELATIONS_DESIGN.md#equivalence-on-the-exact-normal-domain)

## Host a live relation

A live entry can take and return typed host references without a portable
k-wire frame. Describe an opaque leaf with `["opaque", "namespace/Type@1"]`
inside a closed property list. Products and variants use the usual K field
and tag layouts. A successful result owns its returned references, and the
embedding releases each when it is finished with it.

```js
import { compileUVMLiveWasm, instantiateUVMLiveWasm } from "@fraczak/k/uvm/index.mjs";

const type = "example/Image@1";
const { wasmBytes } = await compileUVMLiveWasm(
  "{ () first, () second } .first", [["opaque", type]]
);
const vm = await instantiateUVMLiveWasm(wasmBytes);
const image = vm.session.adopt(type, { width: 4, height: 2 });
const result = vm.execute(image);
vm.session.release(image);
console.log(vm.session.borrow(result.value, type).width); // 4
vm.session.release(result.value);
vm.close();
```

Declare a required operation in the compiler's `imports` option with an
`id`, `input`, and `output`. Provide a matching Wasm binding with
`abiVersion: 1` and `invoke(value, host)`. Its argument references are valid
for the call. The host can borrow their resources with `host.borrow`, adopt
fresh result resources with `host.adopt`, or take an independent reference
with `host.retain`. Return `{ status: "OK", value }` or `{ status: "FAILED" }`.
Recursive live definitions can declare a closed `input` and `output` in the
compiler's `signatures` option.

Native applications can compile `generateUVMLiveC` output with
`uvm/runtime/live-session.c` and include
[live-session.h](../uvm/runtime/live-session.h). Each call begins a host request
and acquires the input leases for it. After a successful return, validate the
output words against the manifest and commit the staged exports. The native
entry aborts its request on failure. The Wasm embedding also aborts the request
after a guest trap and closes the trapped instance.

### Suspend and resume a live request

Declare `maySuspend: true` on the import and its binding if the provider can
submit work whose outcome is needed by K. In Wasm, the binding returns
`{ status: "WAIT" }` and `execute` returns `{ status: "WAIT", ticket }`. The
instance stays busy while the host waits outside Wasm. Use
`resume(ticket, { status: "OK", value })` to deliver a contract-checked result,
`resume(ticket, { status: "FAILED" })` to take the K failure continuation, or
`resume(ticket, { status: "HOST_ERROR", error })` to terminate the request with
a provider error. A resumed request may return another ticket. Use
`cancel(ticket)` to abandon the suspended request. Each valid ticket can be
consumed once by its issuing instance.

Native hosts set `may_suspend = 1` in the corresponding
[`UVMLiveContract`](../uvm/runtime/live-abi.h). The callback returns
`UVM_LIVE_WAIT` with zero result words. Use `uvm_live_instance_start`,
`uvm_live_instance_resume`, and `uvm_live_instance_cancel` to manage the
ticket. Completion arguments and the active arena belong to the original
request until it completes or is cancelled. A provider retains independent
references for queued work until completion or safe cancellation. The host
releases those references even when their guest ticket has expired.

### Adapt a polymorphic wire input

For a polymorphic wire caller, `compileUVMLivePolymorphicWasm` produces a
live carrier and attaches the polymorphic contract. Open it with
`instantiateUVMLivePolymorphicWasm` and pass the original k-wire frame to
`execute(frame, { trusted })`. The adapter checks the envelope, represents
opaque payloads as leases on the input frame, and restores the output under its
bound schema (skipping upfront opaque-span and padding scans when `trusted` is
`true`).
The direct compile path currently handles structural carriers. The framed
path also supports relations that need compiled wire operations.

The CPU provider exposes `half` and `gray` through
`@fraczak/k/uvm/cpu-images.mjs`. In Node, the companion
`@fraczak/k/uvm/cpu-png.mjs` module exposes `decodePNG` and `encodePNG` with
portable K byte lists at the image boundary. It accepts noninterlaced
8-bit grayscale and fully opaque RGBA images with the sRGB convention.
An invalid PNG gives ordinary K failure. [PNG specification](https://www.w3.org/TR/png-3/)
