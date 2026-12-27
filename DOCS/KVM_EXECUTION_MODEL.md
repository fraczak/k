# kVM execution

[kvm.mjs](../kvm.mjs) lowers KIR-P into register instructions, interprets them,
and specializes polymorphic templates for input envelopes. Wasm and LLVM use
this representation for target lowering.

## Artifacts and functions

Artifacts have `format: "k-vm"` and `version: 1`:

- `layer: "KVM-P"` is a polymorphic template containing principal contracts
  and instruction streams.
- `layer: "KVM"` is a specialized execution artifact.

`objectToKVMArtifact` produces the artifact form.
`lowerKIRRelationToKVM` lowers one portable relation.
`lowerToKVM` supports the compiled relation interface.

Functions record their name, input/output patterns, convergence flag and
instruction body. For a polymorphic output, `boundaryPattern` keeps both
roots in one graph so input and output occurrences can share a node.
Calls use relation names/hashes in the artifact's function
table. Function and branch bodies receive their input through `%in`;
temporary registers use names such as `%v0`.

See [file formats](FILE_FORMATS.md) for CLI compilation and execution.

## Instructions

The current lowerer emits:

| Instruction | Operation |
| --- | --- |
| `id` | Forward a register |
| `fail` | Return ordinary partial failure |
| `guard_pattern` | Constrain a value with a pattern |
| `guard_code` | Check a closed schema |
| `project_field` | Select a labeled product child |
| `project_variant` | Select a matching variant payload |
| `make_variant` | Wrap a value with a tag |
| `call` | Invoke another relation |
| `call_intrinsic` | Invoke an explicitly registered intrinsic |
| `product` | Evaluate labeled branch bodies and build a product |
| `union` | Try branch bodies in source order |
| `return` | Return a register |

For example, `{ .x a, .y b }` becomes a product instruction with one branch
projecting `x` and another projecting `y`. Each branch receives the original
input. Registers use names such as `%v0`.

## Partiality and ordering

Composition stops when a step fails. A product succeeds only when all
field branches succeed. A union implements [ordered choice](SEMANTICS.md#ordered-choice).
It commits the first success in source order and advances only on
ordinary failure. It fails ordinarily when all branches fail ordinarily.

The current interpreter evaluates these branches sequentially. Purity alone
does not permit committing a later branch while an earlier branch diverges.
The representation does not require a parallel task scheduler.

An incoming value fixes the fields of every product it visits. A
contradiction between this [effective pattern](PRODUCT_ENVELOPES.md)
and the contract gives a type error before choice. In particular, an
open header cannot hide a missing required field. Unsupported intrinsics
must be diagnosed explicitly.

## Specialization

`specializeKVM(template, value)` first determines the effective pattern
of an enveloped value. It checks the whole input against the contract and
uses the joint signature to bind a polymorphic output.
`specializeKVM(template, inputPattern)` takes a pattern alone. When the
caller has a frame, `decodeWire(frame).pattern` supplies the effective
pattern. The specializer propagates pattern information through the
instruction stream, folds proven guards and prunes unreachable branches.
An explicitly supplied closed tag set can restrict a compiled dispatch
to a subset of its arms. An open union provides no such evidence.
Testing an unselected tag can still fail and pass control to a later arm.

The specialized artifact retains boundary patterns. An envelope-free evaluator
can then avoid per-operation pattern propagation, while the caller validates
inputs and attaches the output envelope.

This pass is distinct from
[KIR-P envelope specialization](KIR_V1.md#envelope-specialization), which can
rerun source-level contract derivation.

## Execution modes and backends

`executeKVM` supports envelope-aware evaluation and an envelope-free option.
The latter requires compatible converged contracts and explicit execution
context for referenced functions. For an enveloped input it binds the
result pattern at entry and attaches it on success. For example, identity
on the empty product under `{...}` returns the empty product under `{}`.

- [Wasm](../backends/wasm/README.md) maps instructions to locals/blocks and an
  arena in linear memory.
- [LLVM](../backends/llvm/README.md) emits target functions and uses the C
  runtime.

The [standalone compilers](STANDALONE.md) can also use the shared
polymorphic wire adapter. It compiles a closed carrier kernel once
and binds incoming envelopes at runtime. This is separate from
specializing a kVM template for each input schema.

[kTVM](KTVM_SPEC.md) and [uVM](../paper/uvm.pdf) take a separate
lowering path from KIR-P. Neither uses kVM register instructions.

The [factorization prototype](../factorization/README.md#choosing-an-engine)
lowers one closed KIR-P graph directly to kVM for JavaScript and Wasm.
The same graph supplies the kTVM and uVM runners. All three machines
share host-side preparation and restoration, so the
[benchmark](../harness/experiments/factorization/README.md) can time the
closed computation independently of these transformations.

## Verification

`tests/test-kvm.mjs` checks instructions and reference parity.
`tests/test-kvm-polymorphic.mjs` checks template emission, specialization,
envelope mismatch, branch pruning, and CLI behavior. Both run under `npm test`.
The separate backend suites validate target execution.
