# Semantics and compiler verification

The [relation specified by a K expression](RELATIONS.md) consists of
successful pairs of values. At a fixed closed instance, pure K is
single-valued from left to right. Its graph therefore describes a
partial function in that direction. The converse can be multivalued.

Equality of successful pairs does not by itself establish observational
equivalence. A failing arm of an ordered choice permits fallback.
A diverging arm can have the same empty graph and prevent fallback.

The [language paper](../paper/k-paper.tex) describes the source
operations, and [`run.mjs`](../run.mjs) implements the envelope-aware
reference evaluator. For a terminating call, its observable result is a
value or ordinary partial failure. An invalid input frame, a schema
error, and an exhausted resource limit are separate outcomes.

The compiler correctness goal is agreement with K on success and
ordinary failure for every well-formed frame admitted by a supported
relation's compiled input contract. On success, decoding the result
under the compiled output contract must give the reference value.
The ABI also has to preserve the layout of the promised output
schema. An end-to-end theorem would establish this correspondence
from source to target and from target to source, accounting for
divergence and target limits.

## Ordered choice

Fix one closed instance for the arms `f` and `g`. Write $R_f$ for
the successful pairs of `f` and $D_f$ for the set of left values on
which `f` fails ordinarily. Define $R_g$ and $D_g$ similarly. For the
choice `c = < f, g >` the rule is

$$
\begin{aligned}
(u,v)\in R_c &\iff (u,v)\in R_f \lor
  (u\in D_f \ \land\ (u,v)\in R_g),\\
D_c &= D_f\cap D_g.
\end{aligned}
$$

For example, `<>` and an infinite loop both have an empty success
relation. For `<>` the failure set contains every admissible left
value. For the loop it is empty. This explains why only the former
admits fallback, and why the compiler must preserve both observations.

## Mechanically checked results

The [Lean development](../formal/UVM.lean) models a value-level fragment
of K and an abstract version of uVM's continuation lowering. It covers
identity, unit, failure, wrapping and matching a tag, field projection,
composition, strict product construction, and ordered choice. Calls are
parameters supplying a result, a failure, or a stop.

`lowering_preserves_continuations` proves equality for every modeled
relation and input, every call interpretation, and arbitrary success and
failure continuations. The induction follows the four constructors of
the model.

- A primitive supplies the same outcome on both sides.
- Composition passes a successful value into the next relation. A
  failure or stop propagates before the next relation can run.
- Choice saves the original input in the retry continuation. Only
  ordinary failure invokes that continuation. Success commits the first
  branch, and a stop propagates.
- A product evaluates each field with the same input. It builds the
  product only after all the field evaluations succeed.

`lowering_preserves_outcome` gives the top-level value or failure result.
In the C emitter, the path through these operations uses success slots,
failure labels, saved branch inputs, and continuation or speculation
frames. The proof models the value-level effect of those paths.

The same Lean file checks the bit-level layout for the uVM runtime.
The input size guard keeps wire bit positions strictly below the lazy
trusted-mode sentinel `0x7fffffff`, and packing and unpacking recover
both span endpoints. An immediate recovers its length and retains only
the declared high bits for lengths up to 56. The reference-count test
selects exactly the nonzero words with the heap or packed-slice tag.

Run the proof with Lean 4.19.0. Put the toolchain's `bin` directory
on `PATH` so `bv_decide` can find CaDiCaL for the fixed-width statements.

```sh
PATH="$(lean --print-prefix)/bin:$PATH" lean formal/UVM.lean
```

The file prints the axioms used by each final theorem. The bit-vector
checks use Lean's native reduction to verify the solver certificates.

### Products in enveloped values

[ProductEnvelope.lean](../formal/ProductEnvelope.lean) checks a
[preservation result](PRODUCT_ENVELOPES.md). For any decoded frame
satisfying `WireFits`, `fits_effective` proves that closing the product
nodes reached by the value gives `Fits`. This permits either product
marker in the header. Under the stated unification laws, the judgment
survives refinement and successful typed structural paths. Every reached
typed projection finds its field. Unvisited product nodes can remain open.

### Structural pattern operations

The [pattern proofs](PATTERN_OPERATIONS.md#verification) establish the
refinement laws above for the reference unifier and minimizer. The
worklist computes the least forced equalities on a finite graph.
The quotient preserves free and open identities. Canonical lists agree
exactly for structurally equivalent solved roots. The proofs also show
why the joint output variable adds no input constraint.

Run `./formal/check-patterns.sh` for the whole chain including product
envelopes. Run `node tests/code-derivation/product-envelope.mjs` for
examples against the K interpreter. The typed-path hypothesis and the
correspondence between Lean and the JavaScript implementation remain
separate obligations.

### Provider protocols

The separate [protocol development](../formal/Protocol.lean) checks the
composition rule in [Provider protocols for K](../foreign/protocols.pdf)
for events with resolved participants.
Run it with `lean formal/Protocol.lean` using the same Lean toolchain.

- `projection` characterizes finite executions by one common K event sequence
  and its projection onto each protocol. `pure_lift`, `exchange` and
  `invariance` cover silent protocols, exchanging independent events when
  K permits the swap, and inductive local invariants.
- `ready` combines local permissions for a step already enabled in the
  base system. `terminal` transfers properties of terminal states **if**
  every reachable stuck configuration projects to a stuck base state.
  This assumption leaves deadlock freedom to be established for each
  protocol. A decreasing natural-number rank on base steps gives a bound
  on the length of every joint execution prefix (`bound`).
- `replacement` lifts local bisimulations to the composition with fixed routing.
  `scheduler` characterizes bounded winning states by a single policy that
  chooses a command from the current state and remaining event budget
  and must succeed for every possible response.

The base transition system, routing, legal replies and scheduler commands
are parameters. Freshness, scope, invariance under renaming and the
connection to compiled K and the host remain proof obligations.
The [semaphore experiment](../harness/experiments/synchronization/README.md#provider-protocols)
simulates creation under two choices of names and checks the gate's local
transitions with the K evaluator and kTVM.

## Checks on generated programs

| Check | Coverage |
| --- | --- |
| [Conformance fixtures](../conformance/) | Success results through source, objects, kTVM, and the backend paths that consume these fixtures |
| [uVM suite](../tests/test-uvm.mjs) | Generated native and Wasm results, binary wire validation, reference-count cleanup, recursion, and standalone exit codes |
| [Polymorphic boundaries](../tests/test-polymorphic-boundary.mjs) | Frame equality, schema errors, missing fields, and CLI loading across three engines and two targets |
| [Representation experiment](../harness/experiments/handles/README.md) | Byte payloads and projections, selection over spans and live references, explicit conversion, chained imports and ownership |
| [Wire providers](../tests/test-uvm-wire-providers.mjs) | Optional substitution, fallback, failure propagation, and provider output checks |
| [Live resources](../tests/test-uvm-live.mjs) and [queued work](../tests/test-uvm-live-device.mjs) | Required imports, ownership, suspension, cancellation, and simulated device loss |
| [kTVM validator](../ktvm/validator.mjs) | Structural checks and symbolic checks of eligible lookup tables against their reference kernels |
| [Standalone integration](../tests/integration.sh) | All three engine CLIs and both targets over binary wire frames |
| [Documentation examples](../tests/test-doc-examples.mjs) | Expected outputs from the quickstart, compiler guide, and selected language and codec examples |

The uVM suite checks every value of a four-value closed input schema for
a program with an overlapping choice, a branch that fails after a
successful product field, and a total failure. For each input it
compares both generated targets with the K evaluator and checks the
exact bytes under the stipulated output schema. This establishes the
tested program's finite cases under the tools and runtimes used.

The input fast path in uVM matches only the compiled header. Other
headers go through structural comparison before their payload is
interpreted. The comparison checks node kinds, field and tag order, and
related successor nodes. An open wire witness can share the compiled
layout when its listed edges match. In default `safe` mode, the ingress
scanner checks payload ordinals, lengths, and zero padding even for
fields the relation discards. In `trusted` mode (`--trusted` /
`{ trusted: true }`), header verification and empty-stream (`EOF`) bounds
checks still run. The consumer assumes payload well-formedness and can
skip validation of uninspected subtrees. Whenever a binding depends on
open products, both modes still identify the visited nodes. See
[wire ingress validation](../codecs/WIRE_FORMAT.md#ingress-validation-safe-and-trusted-modes).

The tests exercise the embedding interfaces. The proposed external
context, foreign declaration hashes, representation selection and
write-set checks in the [binding design](FOREIGN_RELATIONS_DESIGN.md) still need
compiler and loader support. The Lean model uses abstract call outcomes.
It does not verify a provider, its aliasing behavior or device completion.

## Remaining proof obligations

A whole-compiler proof needs a verified link from the current K
evaluator and envelope rules to KIR, from KIR through specialization
and optimization to the engine program, and from that program to the
actual generated code. For uVM, the final link includes aliasing and
reference counts, schema-directed bit operations, rollback cleanup,
recursive control modes, and the native and WebAssembly toolchain
assumptions. kVM and kTVM have their own instruction, scheduler, and
target-lowering obligations.

The [kTVM paper](../paper/k-transducer-compiler.tex) proves the
local splice invariant and describes the operational model. The
[uVM paper](../paper/uvm.tex) describes the implemented execution
strategies and the proposed foreign binding and resource write contracts.
The current verification evidence consists of local theorems,
structural checks, and execution checks on selected compiled programs.
