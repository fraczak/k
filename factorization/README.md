# Factoring polymorphic K relations

This prototype compiles the computation of a binary K relation once, before
the actual input pattern or payload is available. It keeps the original
joint signature for the two wire transformations. The same closed KIR-P
factor can be interpreted directly or compiled for kTVM, kVM and uVM.
These entry points are local to the prototype. The installed compilers
continue to use their existing polymorphic adapters.

**Input envelopes.** Any product node in the wire header can be open.
The value determines the fields at every visited product, even inside
saved spans. [The effective pattern](../DOCS/PRODUCT_ENVELOPES.md)
closes those nodes before unification. Unions and unvisited nodes
retain their constraints.

## Try it

From the repository root, run `node tests/test-factorization.mjs` for
comparisons with the K interpreter. The tests check the exact bits and
offsets of a recursive `nth` call, then exercise 135 selections and failures
over three element patterns. For two open unions over four possible tags,
they check every pair of tag sets and every selectable source tag. In
these 512 cases the expected output pattern follows directly from set union.

Run `node tests/test-factorization-order.mjs` to compare source KIR-P
with the closed factor at depths 0 through 64. The tests also run the
choice and ordering examples through kTVM with and without optimization.
Run `node tests/test-factorization-library.mjs` to compile every relation
in `lib/generic.k` and exercise `reverse` on two different element patterns.

The following example runs with `node --input-type=module` at the repository root.

```js
import { compileObject, hydrateObject } from "./object.mjs";
import { factorize, compileFactor, interpretFactor } from "./factorization/index.mjs";
import { encodeToWire, decodeWire } from "./codecs/runtime/prefix-codec.mjs";
import { Value } from "./Value.mjs";

const object = hydrateObject(compileObject("pick = .x; pick"));
const plan = factorize(object);
const direct = interpretFactor(plan, { depth: 2 });
const program = compileFactor(plan);

const x = Value.variant("green", Value.product({}));
const input = encodeToWire(Value.product({ x, extra: Value.product({}) }));
const reference = direct.execute(input);
const prepared = program.prepare(input);
const result = program.run(prepared.wire);
if (result.status === "OK") {
  const wire = program.restore(prepared, result.wire);
  console.log(wire.equals(reference.wire)); // true
  console.log(decodeWire(wire, { eager: true }).value.tag); // green
}
```

`program.execute(input)` combines these steps. Keep the preparation for
each invocation with its own result. It owns a snapshot of the input frame.
The closed program receives only the prepared frame. The plan contains
plain data and can be saved as JSON. All engines provide the same
`bind`, `prepare`, `run`, `restore` and `execute` operations.

## Choosing an engine

Import the desired function from [index.mjs](index.mjs) and use one of
these expressions for `program` in the example. The Wasm constructors
are asynchronous. All five programs then accept synchronous calls.

| Expression | Execution of the closed factor |
| --- | --- |
| `interpretFactor(plan, { depth: 128 })` | Direct interpretation of KIR-P with bounded unfolding |
| `compileFactor(plan)` | Monomorphic kTVM in JavaScript |
| `compileKVMFactor(plan)` | kVM instructions in JavaScript |
| `await compileKVMWasmFactor(plan)` | kVM compiled to Wasm |
| `await compileUVMFactor(plan)` | Monomorphic kTVM lowered to uVM, then C11 compiled to Wasm |

The two kVM runners lower every instance before any input arrives.
They decode the closed frame to a K value, evaluate it and encode a
successful result under the plan's closed output pattern. The uVM runner
passes the same closed frame to the generated wire driver. It checks both
embedded headers at compilation and checks for live reference-counted
objects after each call. The Wasm bytes in `program.wasm` implement only
the closed factor. Keep the plan and host transformations with it.

The [baseline experiment](../harness/experiments/factorization/README.md)
measures the common boundary and each engine separately. It uses the
same constructors as these examples.

## Factorization as an equality of relations

Start with a [closed instance](../DOCS/RELATIONS.md) $(S,T)$ of the joint
signature and a pair of values $u\in V(S)$ and $v\in V(T)$. Let
$\widehat R$ be the single relation over the two closed representations
chosen at compile time. The same $\widehat R$ must serve every instance.

For each possible record $E$ of one invocation, define two relations
between original and represented values.

- $L_E(u,a)$ holds when preparation of $u$ gives $a$ and retains $E$.
- $D_E(v,b)$ holds when restoration of $b$ with $E$ gives $v$ under $T$.

The required equality on successful pairs is

$$
(u,v)\in R_{S,T}
\quad\Longleftrightarrow\quad
\exists E,a,b\quad L_E(u,a)\land (a,b)\in\widehat R\land D_E(v,b).
$$

The same $E$ occurs on both sides of the factor. For example, a
selector can return the handle for the second list element only if the
retained table gives it that meaning. Exchanging the two sides gives
the corresponding equality for the converse with $D_E$,
$\widehat{R}^{\smile}$ and $L_E$ in that order. This follows by exchanging the
witnesses $a,b$. It supplies no algorithm for building $E$ from $v$.

The prototype implements a particular left-to-right execution. It
obtains $T$ by binding the effective left pattern and also accepts partially
specified wire envelopes. This can leave $T$ open. A caller can express
a required closed right pattern using a K filter. The prototype has no
separate right-pattern argument. Failure and divergence require
additional checks beyond the equality of successful pairs.

## The four operations

Let the signature be the joint graph `Σ = (A, B)`. An input envelope
contains a header `P` and bits encoding a value `v` under `P`.

1. **Generate the closed factor.** [factorize.mjs](factorize.mjs) instantiates a
   definition at each distinct pair of call ports, preserving their sharing.
   It registers an instance before following its calls, so a recursive call
   can return to the same instance. It checks the port equations before
   closing the pattern graph. Once calls have been routed to their typed
   instances, the KIR-P instructions stay unchanged. The source object
   and `plan.signature` retain the original patterns. The two closed wire
   layouts merge equivalent nodes so all engines produce identical
   frame headers. The original joint graph retains
   the distinct variables used to check the roles of handles.
2. **Determine and unify the input pattern.** If the header contains
   open products, [the wire reader](../codecs/runtime/prefix-codec.mjs)
   walks the payload and closes the visited products, giving `S = P_v`.
   Otherwise `S = P`. [patterns.mjs](patterns.mjs) uses the
   [shared binding operation](../DOCS/PATTERN_OPERATIONS.md#entry-binding)
   to unify `(S, Y)` with `Σ`, where `Y` is fresh. Minimization and
   canonical numbering apply to the joint solution. Rooting that graph
   at the output gives `T`. To inspect this step alone, use
   `program.bind(S).output`. This pattern-only operation expects the
   effective pattern. Use `program.prepare(input).binding` for a wire frame.
3. **Prepare the input.** [prepare](wire.mjs) reads the original bits
   under `S` and writes the closed input under the closure of `A`.
   It assigns a handle to each occurrence of
   a variable, each unlisted variant and each open product pattern's
   remaining fields. Every saved span records
   a source node and a half-open interval of bit offsets from the beginning
   of the frame. A variant span includes its tag. A product remainder maps
   field labels to spans, which can be separated on the wire.
4. **Restore and recode.** [restore](wire.mjs) reads the closed result
   under the closure of `B`. It resolves handles and merges fields in
   destination order. For every saved span the existing kTVM coercion
   reads the source layout and writes the destination layout. The final
   envelope contains exactly `T`, including unvisited alternatives.

For example, let `S` list the tags `b,z` and let the signature of an
identity relation list `a,y`, with both unions open. The actual tag `z`
is unlisted in the signature. The input transducer saves the whole variant
and emits the private alternative with its handle. Unification gives
`T` with tags `a,b,y,z`. Restoration emits `11` for `z` where its source
ordinal occupied just `1`. The same rule applies inside a saved subtree.

## Closed representation

[closeGraph](patterns.mjs) preserves recursive edges. Each free variable
becomes a handle. The prototype encodes a table index by least significant
digit first under `<H 0, H 1, {} _> = H`. Zero is the terminator alone.

Each listed product field keeps its label and points directly to its
closed child pattern. [Preservation](PRODUCTS.md#direct-fields)
guarantees that every reached projection has its field. An open product
in the signature adds one [remainder handle](PRODUCTS.md#one-handle-for-the-extra-fields)
per occurrence. An open union adds
one alternative carrying a handle. The private label in each case
extends the last listed label with `_`, or is `_` when none are listed.
It belongs only to the closed representation. An actual input may use
that spelling freely.

For example, the [recursive `nth` test](../tests/test-factorization.mjs)
selects index one from the list of bits `[1,0]`. The source payload is
`10 0 1 0 0 1`. Preparation retains the index and list tags, replacing
only the two elements by handles. The payload becomes `10 0 10 0 0110 1`.
There are no product markers. The result `0110` names the second saved
span, bits `[5,6)` relative to the original payload, so restoration
returns the bit `0` with its pattern.

## Recursive examples

Run `node tests/test-factorization-recursive.mjs` from the repository
root. The [suite](../tests/test-factorization-recursive.mjs) compiles
each [K definition](../tests/fixtures/factorization-recursive.k) once
before generating the input envelopes. It runs under `npm run test:full`.

| Inputs | What the relations exercise |
| --- | --- |
| Chains of up to 21 nodes | Recursive fallback, forwarding a whole row or an unlisted terminal, rebuilding a list and mutual recursion for parity |
| Every ordered binary tree shape with up to three forks | Searching in opposite orders and mirroring both subtrees, with every combination of ordinary and unlisted leaves |
| Pairs reached through zero to three steps | Alternating projections from two occurrences of `X`. The tag sets range over all nonempty subsets of four labels, including every selected tag. Either side can also be closed over all four labels. |

The generators specify the expected value and output pattern independently
of `bind`. On each of 26,766 calls, the suite compares the status and
closed frame of the direct interpreter with kVM (JavaScript and Wasm),
uVM (Wasm) and JavaScript kTVM (before and after optimization). It then
checks the common restoration against the expected encoding and compares
both the value and the output pattern with the source K interpreter.
For example, `collect` on an empty chain constructs `nil`. Its value
alone leaves the element pattern unknown. When the input determines
`X`, both the interpreter and the restored envelope must still carry
`items[X]` with that binding.

The suite distinguishes ordinary failure from a type contradiction. A failure report includes
the entry, generated case and input frame in hexadecimal.

## Scope and outcomes

The prototype accepts hydrated K objects with converged structural
definitions and a finite set of typed call instances. Filters must have
been discharged during type derivation. In
`factorize(object, entry, { maxInstances })`, the entry can be a local
name or a canonical hash. It defaults to the main relation. The default
limit is 256 instances. The wire walks and the direct interpreter use
the JavaScript call stack. Very deep values or calls can exceed it.

The [direct interpreter](interpret.mjs) spends one unit of unfolding
depth on entry and one per nested call. Sibling expressions get the same
remaining depth. Exhausting it returns `{ status: "PENDING", wire: null }`.
A choice tries the next alternative only on ordinary failure. For example,
given `loop = ?X loop ?X;`, the first branch of `<loop <>, ()>` remains
pending at every finite depth. In `<<> loop, ()>` it fails immediately,
so the second branch returns the input at depth one.

Successful execution returns `{ status: "OK", wire }`. Ordinary failure
returns `{ status: "FAILED", wire: null }`. A malformed input or failed
unification raises an exception during
preparation, before executing any choice. Invalid returned handles
raise an exception during restoration. A caller can pass
`{ quota: { maxSteps: 10000 } }` to `run` or
`execute` to bound JavaScript kTVM execution. Exhausting a quota raises a
separate exception and leaves termination undecided. The kVM and uVM
runners have no step quota. Use the bounded interpreters to study
potentially divergent calls.

The tests compare closed frames before restoration and complete envelopes
after restoration. The ordinary K interpreter supplies a separate check
on terminating examples. These are finite checks. In particular, the
optional optimizer's analysis of recursive calls is a heuristic, and the
prototype runs the unoptimized module by default.
