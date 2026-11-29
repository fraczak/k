# mixedVM execution over packed and constructed values

mixedVM is an explicitly selected execution mode alongside kVM and kTVM. kVM uses constructed values, mixedVM combines packed views with constructed nodes, and kTVM evaluates packed streams through channels. Both register backends accept the same instruction format. Each implements its own lowering to LLVM and Wasm.

A K register holds one immutable logical value. A value can be a **packed view** of a validated wire payload or a **constructed node** containing references to its children. A constructed product or variant may have children in either form. The same compiled relation can receive either form on successive calls. The caller, callee and source program need no representation annotation.

## Observable contract

| Operation | Required behavior |
|---|---|
| Identity, assignment, call, return | Forward the handle. These operations have no reason to traverse a payload. |
| Match a variant | Inspect its tag. A match returns a handle to the payload. An incorrect tag fails the current branch. |
| Project a product | Select by label. A missing field or incorrect kind fails. Static field indices are valid only when the actual layout justifies them. |
| Construct a product or variant | Store the resulting child handles. Each required construction operand must succeed. Constructors can reuse the same child repeatedly. |
| Guard, ordered choice | Preserve K's existing type contracts, ordinary failure and first-success order. An unsuccessful branch cannot consume the next branch's input. |
| Encode | Emit the requested output envelope. A validated span with the same wire layout may be copied at its exact bit offset and length. Other layouts require structural encoding by label and tag. |

The representation is private to the runtime. K source, KIR-P, kVM instructions, wire frames and the meaning of existing artifacts retain their contracts. A streaming compiler can continue to execute a region on packed data when it has a suitable lowering.

## Ownership and boundaries

A packed view identifies immutable backing bytes, its actual schema node and the position of the value. Validate tags, bounds and padding before treating a frame as a successful input. This includes portions that the relation discards. Locating a later field after variable-width data may require scanning the preceding field. Such a scan need not construct that field's descendants.

The owner must outlive every view, including views retained by a new node or selected after a failed branch. Rollback, tail-call compaction, repeated requests and arena reset must respect that lifetime. A host entry point that returns a value must retain its backing or finish converting it before the owner is released. The choice of representation must not change the treatment of open products, alternate wire schemas or artifacts produced by earlier compilers.

## Compilation and acceptance

Keep the existing match, project, construct, call and choice instructions. Put the representation decision at their value-access boundary. A native projection may expose one outer constructor and retain its children as packed views. Arithmetic or other explicitly specialized operators keep their own operand contracts.

Use the append-based reversal as an acceptance program. It must produce the same list for packed and constructed inputs, with opaque variable-width elements shared through construction. Inspecting the spine must leave uninspected element interiors packed until encoding. The number of append visits follows the source and remains quadratic. The accumulator implementation provides a linear control.

Verification must cover mixed output, equal and different output layouts, partial failure and ordered fallback, invalid frames, backing lifetime, repeated execution and a recursive call. Implementation-specific tests must distinguish an actual retained view from an eagerly rebuilt value that happens to encode to the same bytes. Timings characterize the implementation and impose no machine-dependent acceptance threshold.

## Backend behavior

The native object and kVM artifact drivers selected with mixedVM validate a wire frame into storage owned by
the input runtime. A view records its schema node and exact bit range. Opening
it caches one constructor whose children still point into that storage.
Encoding with an equivalent labeled layout forwards its bits. Current LLVM
functions also accept constructed inputs through the existing C interface.
The eager reader remains available to older LLVM modules that inspect the
original C layout directly.

In the Wasm runner, an aligned pointer refers to an arena node and an odd
handle identifies a request-local host view. Field and tag operations accept
either. A compiled module exposes an optional function table for accessing
host views. The runner encodes the mixed result before resetting the arena.
Its encoder currently visits payloads structurally. Earlier modules use the
arena adapter, and hosts can still call the exported entry with arena pointers.

The shared [reverse regression](../backends/tests/mixed-values.mjs) runs the
same relation with both input representations. The native check compares child
pointers and counts forwarded bits. The Wasm check counts the view handles
created during evaluation and compares output envelopes. Neither backend
changes the quadratic number of spine visits in append-based reversal.

## Selecting the VM

The LLVM runner and executable builder and the Wasm runner and compiler accept
`--vm kVM` and `--vm mixedVM`. The default is `kVM`.

```sh
k-llvm --vm mixedVM program.k < input.wire > output.wire
k-llvm-build --vm mixedVM --input-pattern input-schema.json program.k -o program
k-wasm --vm mixedVM program.k < input.wire > output.wire
k-wasm-compile --vm mixedVM program.k program.wasm
k-wasm-run program.wasm < input.wire > output.wire
```

The executable compilation APIs and Wasm artifact compilation APIs accept
`{ vm: "mixedVM" }`. Omitting `vm` selects `kVM`. Wasm metadata records
the mode so the artifact runner selects the matching value adapter. Native
runner cache keys include the mode. kTVM uses its existing toolchain.

mixedVM validates complete input payloads before evaluation, including discarded
fields. Generic codec decoding retains lazy traversal. Callers can request a
complete validation scan with `decodeWire(bytes, { validate: true })`.

## Implementation boundaries

| Target | kVM | mixedVM |
|---|---|---|
| LLVM compilation and linking | `backends/llvm/src/kvm-executable.mjs` | `backends/mixedvm/llvm/src/executable.mjs` |
| Native runtime | `backends/llvm/runtime/` | `backends/mixedvm/llvm/runtime/` |
| Wasm compilation and execution | `backends/wasm/src/kvm-wasm.mjs` | `backends/mixedvm/wasm/src/wasm.mjs` |
| Wasm runtime | `backends/wasm/runtime.wat` | `backends/mixedvm/wasm/mixed-runtime.wat` |

Each backend owns its target instruction emitters, allocation and execution code.
The CLI and REPL select a backend through the existing public compilation APIs.
Source parsing, object and instruction formats, schema specialization, wire codecs
and the public Wasm out-of-memory error type are shared contracts. kTVM retains
its own stream compiler and runtimes under `ktvm/`.

Run `npm run test:mixedvm` to exercise mixedVM on both targets, compare its results with kVM and check the generated runtime interfaces.
