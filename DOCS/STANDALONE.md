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

Each invocation prints `ok`. The native executable exchanges binary
`k-wire` on stdin and stdout. `k-wasm-run` automatically selects the
host for the given WebAssembly module. It takes wire input from an
optional filename or stdin and writes wire output to stdout.

## Select a program and input schema

Use inline K source, a `.k` file, or a compiled `.ko` object. Use
`--relation name` to select an exported relation from a `.klib`.
`kvm-compile` can also read a `.kvm` artifact. For source on stdin,
pass `-` or omit the source while specifying `-o`.

All three compilers accept `--input-pattern` to specialize against a JSON
pattern property list or a file containing one. For kTVM and uVM,
a closed entry contract such as `?{}` supplies the default input
layout. If the contract is open, the native compiler needs an explicit
closed input layout or `--polymorphic`. Wasm builds can select the
adapter automatically.

```sh
node uvm/bin/uvm-compile.mjs --target=wasm \
  --input-pattern '[["closed-product",[]]]' '{} |ok' -o "$out/uvm.wasm"
```

## Reuse a compiled relation across input schemas

The [`k` command](FILE_FORMATS.md#how-k-selects-an-engine) chooses a
path when it sees the input frame. For a standalone artifact, choose
at build time. Use `--input-pattern` for concrete specialization or
`--polymorphic` for the shared adapter. The compiler rejects combining
the two options and rejects `--polymorphic` on `.kvm` input.

The Wasm compilers for kVM, kTVM, and uVM can compile a closed kernel over
private indices into a table of input spans and embed the original
polymorphic contract in the module.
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
a whole product through an open pattern. Before unification, both
native and Wasm runners derive the [effective input pattern](PRODUCT_ENVELOPES.md).
Each visited product fixes its fields. A missing required field causes a
schema error before any ordered alternative is tried. Unselected tags can
retain refinable product constraints. Carrier version 3 represents listed
fields directly. Recompile version 2 artifacts, including both the native
executable and its sidecar.

Native builds use Clang. uVM Wasm uses the bundled compiler.
kVM and kTVM use WABT for their Wasm builds.

## Safe and trusted wire ingress

The runners default to full validation. When the producer guarantees
well-formed frames, the consumer can skip redundant checks with
`--trusted`. It still rejects empty input, checks the header and determines
which open product nodes the payload visits before binding.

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

## Embedding interfaces

Today the embedding supplies the bindings directly. The
[external binding context](FOREIGN_RELATIONS_DESIGN.md#external-binding-context),
automatic [representation selection](FOREIGN_RELATIONS_DESIGN.md#representation-contracts)
and enforcement of resource write declarations are proposed extensions.
Providers must preserve input values for sibling fields and for alternatives
resumed after a failure.

## Host a closed relation with optional providers

The uVM embedding API can substitute a provider for a K-defined relation at an
exact closed wire contract. Pass its canonical hash in `wireProviderHashes` to
`compileUVMWasm` or `generateUVMC`. The resulting manifest gives each slot's hash,
input and output layouts, ABI version, and calling convention.

For Wasm, import `compileUVMWasm` from `@fraczak/k/uvm/index.mjs` and
`instantiateUVMWasm` from `@fraczak/k/uvm/wasm.mjs`. Pass the compiled
bytes to `instantiateUVMWasm(wasmBytes, { providers, capabilities })`. Each
provider row supplies the slot's `hash`, `input`, and `output`, plus an implementation
`id`, `version`, `target: "wasm"`, `abiVersion: 1`,
`callingConvention: "borrowed-wire"`, and an
`invoke(inputWire, slot)` callback. A callback can return `{ status: "OK", wire }`,
`{ status: "FAILED" }`, or `{ status: "DECLINED" }`. An optional `guard(inputWire, slot)` callback returns a Boolean. A decline tries the next matching row and finally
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

`opaque` belongs to the live layout API. In a k-wire envelope a closed
one-field product such as `{ byte[] byte }` remains a product, and
`.byte .7` can inspect it. The current [live transfer](../uvm/live-transfer.mjs)
writes one word per variant ordinal, so the eight bit fields take eight
words. A resource leaf transfers one lease word. See the proposed
[representation contracts](FOREIGN_RELATIONS_DESIGN.md#representation-contracts)
for how a binding could choose another layout.

For example, the K product below keeps an 8-by-4 white image and
builds a 4-by-2 grayscale thumbnail. The host supplies the operations.
The two fields refer to separate images, both owned by the caller
after a successful return.

```js
import { compileUVMLiveWasm, instantiateUVMLiveWasm } from "@fraczak/k/uvm/index.mjs";
import {
  CPU_IMAGE_TYPE, CPU_IMAGE_IMPORTS, cpuImageBindings, importCPUImage
} from "@fraczak/k/uvm/cpu-images.mjs";

const { wasmBytes } = await compileUVMLiveWasm(
  "{ () original, half gray thumbnail }",
  [["opaque", CPU_IMAGE_TYPE]],
  { imports: CPU_IMAGE_IMPORTS }
);
const vm = await instantiateUVMLiveWasm(wasmBytes, { bindings: cpuImageBindings() });
const pixels = new Uint8Array(8 * 4 * 4).fill(255);
const image = importCPUImage(pixels, { width: 8, height: 4 });
const input = vm.session.adopt(CPU_IMAGE_TYPE, image);
try {
  const result = vm.execute(input);
  if (result.status !== "OK") throw new Error(result.status);
  const { original, thumbnail } = result.value.product;
  try {
    const full = vm.session.borrow(original, CPU_IMAGE_TYPE);
    const small = vm.session.borrow(thumbnail, CPU_IMAGE_TYPE);
    console.log(full.width, small.width, small.format); // 8 4 Gray8
  } finally {
    vm.session.release(original);
    vm.session.release(thumbnail);
  }
} finally {
  vm.session.release(input);
  vm.close();
}
```

Declare a required operation in the compiler's `imports` option with an
`id`, `input`, and `output`. At instantiation, supply exactly one compatible
entry in `bindings` with the same ID, layouts and suspension flag,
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
`execute(frame, { trusted })`. The adapter binds the effective input pattern,
represents opaque payloads as leases on the input frame and restores the
output under its bound schema. Trusted mode can defer locating the end of
an opaque span and skip padding checks. It still walks the payload when
the header contains open products.
The direct Wasm adapter handles structural carriers and rejects foreign
imports. It keeps its span handles private to the request. The framed
adapter supports native and Wasm targets, including relations that need
compiled wire operations.

The [selection experiment](../harness/experiments/handles/README.md)
uses a separate live layout to select host resources. It also links the
planned selector into a typed program that makes two imports. This
experiment leaves the wire adapter's frame and import checks intact.

### CPU images and PNG

[`uvm/cpu-images.mjs`](../uvm/cpu-images.mjs) exports
`CPU_IMAGE_IMPORTS` and `cpuImageBindings()` for the `half` and `gray`
relations. Importing a pixel buffer takes a snapshot. Both transforms
require opaque sRGB RGBA8 input and allocate fresh outputs. Halving
requires at least two pixels on each axis and discards an unpaired
last row or column. Grayscale produces Gray8.

In Node, [`uvm/cpu-png.mjs`](../uvm/cpu-png.mjs) exports `CPU_PNG_IMPORTS`
and `cpuPNGBindings()` for `decodePNG` and `encodePNG` over K byte lists.
The decoder accepts noninterlaced 8-bit grayscale and opaque RGBA with
the sRGB convention. The binding translates a `UVMPngError` into ordinary
failure. The JavaScript helpers `decodeCPUImagePNG` and `encodeCPUImagePNG`
operate on host data directly. See the [image tests](../tests/test-uvm-cpu-images.mjs)
for a complete pipeline.
