# Compiler and runtime

This guide maps the compiler and its execution targets. Start with the
[walkthrough](GETTING_STARTED.md) for language use.

## Source and contract derivation

1. `parser.jison` generates the source parser, `parser.mjs`.
2. `index.mjs` parses source, validates/expands named patterns, and invokes
   `compiler.mjs`.
3. `augmentation.mjs` creates local input/output constraints.
4. `TypePatternGraph.mjs` unifies constraints. `typing.mjs` resolves
   registered schema references and uses the partition refinement in
   `pattern-graph.mjs` to compact the graph.
5. `Graph.mjs` and `convergence.mjs` process dependency groups, iterating
   recursive groups until convergence or the configured budget.
6. `codes.mjs` stores immutable copies of registered and loaded descriptors.
   Each hydrated graph retains its own lookup and registration functions.
   `codes.find` shares the stored descriptors. `export.mjs` assigns canonical
   relation names. `canonical-pattern.mjs` handles pattern skeletons and routing.

`annotate(source, options)` returns relations, aliases, source definitions, and
compilation statistics. [Contract derivation](TYPE_DERIVATION.md) describes
the rules and tuning options.

## Execution and values

`Value.mjs` represents products and variants with an optional `pattern`.
At wire boundaries, the pattern and payload are serialized together.

`run.mjs` evaluates [relations](RELATIONS.md) from left to right.
At entry, the value fixes the fields of every product node it visits.
The evaluator intersects this [effective pattern](PRODUCT_ENVELOPES.md)
with compiled constraints and carries subpatterns through projection
and construction.
A schema contradiction is a type error. Ordinary failure can select the
next arm of an ordered choice.

The envelope-free `run_converged` path requires converged derivation.
For an enveloped input, it and kVM bind a polymorphic result using the
[joint signature](../codecs/runtime/codec.mjs) at entry. They can then
omit envelopes on intermediate values and attach the bound pattern on
success. `run_converged` also elides converged filter/code/identity steps in
compositions and trampolines tail-position relation calls in constant JS stack
depth, keeping non-final choice arms as regular calls so ordinary failure can
backtrack. The evaluator caches compiled functions outside the relation
graph so the compiler can still clone it after execution.
Sharing a schema variable constrains the shape of
two values without determining which input occurrence a result contains.

The command-line runners validate whole frames by default. Callers of
[`decodeWire`](../codecs/WIRE_FORMAT.md#javascript-decoder) must request
full validation explicitly. A trusted producer can let the consumer
defer some work, including the scan for the end of a uVM input span.
Both modes determine product witnesses before unification.

## Artifacts and execution layers

`object.mjs` compiles, runs, and re-exports `.ko` and `.klib` definitions;
`objects/format.mjs` holds the parser-free hydration, binary framing,
decompilation, and alias-extraction helpers used directly by read-only object
CLIs. Loading hydrates stored graphs without parsing source again.
[File formats](FILE_FORMATS.md) documents the payload and tools.

The execution representations have distinct roles:

| Representation | Implementation | Role |
| --- | --- | --- |
| KIR-P | `kir.mjs` | Portable export of object relations and pattern graphs |
| kVM | `kvm.mjs` | Register instructions, polymorphic templates, and specialization |
| kTVM | `ktvm/` | Packed-wire transducers with WebAssembly and native C targets |
| uVM | `uvm/` | Tagged runtime values and synchronous kernels with a shared C11 emitter |

KIR-P envelope specialization can rerun contract derivation. The
`specializeKVM` pass works on already lowered kVM templates and their
principal contracts.

The kVM target emitters are `backends/wasm/src/kvm2wasm.mjs` and
`backends/llvm/src/kvm2llvm.mjs`. kTVM emits WAT from `ktvm/wasm/` and
C from `ktvm/llvm/`. uVM specializes through the kTVM front end,
analyzes schema layouts in `uvm/schema-analyze.mjs`, and plans
control flow and ownership in `uvm/plan-procs.mjs`. Its C emitter
produces one translation unit for both targets, with Clang emitting
the native executable or the freestanding Wasm module.

The [standalone kTVM and uVM commands](STANDALONE.md#ktvm-and-uvm-executables)
use [one executable generator](../factorization/executable.mjs) for
closed and polymorphic signatures. Both compile the closed KIR-P factor
through the kTVM optimizer and the selected engine's C emitter. The same
C boundary code runs in the native binary and the freestanding Wasm
module. The separate kTVM Wasm API still emits WAT.

For a hosted polymorphic entry, [`objects/polymorphic.mjs`](../objects/polymorphic.mjs)
builds a joint input and output plan. The [wire adapter](../codecs/runtime/polymorphic-wire.mjs)
binds the effective pattern and replaces subtrees the relation only
forwards with private indices into a table of spans in the retained frame.
On return it restores the payloads under the bound output pattern.
All three engines can run a closed kernel on this representation.
The indices are local to the adapter. They cannot name host resources.

uVM also has two hosting paths. [Wire providers](../uvm/wire-providers.mjs)
can accelerate an existing K relation on a closed layout. Each call
tries compatible providers in registry order and runs the compiled K
body if none accepts. The separate
[live lowerer](../uvm/live-lower.mjs) accepts required imports and typed
resources. These interfaces supply the implementation examples in the
[uVM paper](../paper/uvm.pdf). The external
[binding context](FOREIGN_RELATIONS_DESIGN.md#external-binding-context),
automatic [representation selection](FOREIGN_RELATIONS_DESIGN.md#representation-contracts)
and enforcement of resource write declarations remain proposals.

The [selection experiment](../harness/experiments/handles/README.md)
reuses a polymorphic body in two ways. Its generic selector forwards
references without inspecting the elements. A second compiled entry
specializes the element layout to the provider's resource type before
calling the provider. The experiment assembles this entry explicitly.

The [standalone guide](STANDALONE.md) covers the three compiler CLIs.
See the [KIR-P](KIR_V1.md), [kVM](KVM_EXECUTION_MODEL.md), and
[kTVM](KTVM_SPEC.md) references for their contracts, and
[compiler verification](SEMANTICS.md) for the scope of the proofs and tests.

## Codecs and user interfaces

- `valueParser.jison` and `valueIO.mjs` implement `parseValue` and `printValue`
  for [textual K values](TEXTUAL_VALUES.md).
- `codecs/runtime/core-pattern.mjs` supplies the wire header's `pattern[]`
  and the `string[]` schema shared by labels, literals, and text codecs.
- `codecs/runtime/codec.mjs` refines envelopes against values and binds
  joint signatures. `codecs/runtime/pattern-operations.mjs` implements
  [structural unification, minimization and canonical order](PATTERN_OPERATIONS.md).
- `codecs/runtime/prefix-codec.mjs` encodes and decodes the wire format,
  including lazy decoding.
- `codecs/runtime/codec-sdk.mjs` provides codec helpers and the common CLI runner.
- `repl.mjs` manages sessions; `repl-codecs.mjs` handles codec loading/rendering.
- `browser/repl-browser.mjs` implements the browser UI.
- `scripts/build-repl-html.mjs` bundles browser shims, VFS libraries, codecs,
  kVM and kTVM runtime resources, and the uVM compiler worker into one HTML file.

`core.k` defines the fixed `pattern[]` schema used to decode a stream's leading
pattern value. This does not automatically import the library into user scope.

The [wire specification](../codecs/WIRE_FORMAT.md) and
[codec module contract](CODECS.md#module-contract) define these boundaries.
Verification commands and suite registration are in [tests/README.md](../tests/README.md).
