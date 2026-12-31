# Factoring polymorphic K relations

Factorization compiles the computation of a binary K relation once, before
the actual input pattern or payload is available. It keeps the original
joint signature for the two wire transformations. The same closed KIR-P
factor can be interpreted directly or compiled for kTVM, kVM and uVM.
The experimental `k-factorize` command exports this decomposition.
The [standalone kTVM and uVM commands](../DOCS/STANDALONE.md#ktvm-and-uvm-executables)
use it for every entry, including fully closed signatures.

**Input envelopes.** Any product node in the wire header can be open.
The value determines the fields at every visited product, even inside
saved spans. [The effective pattern](../DOCS/PRODUCT_ENVELOPES.md)
closes those nodes before unification. Unions and unvisited nodes
retain their constraints.

## Standalone execution

[The executable generator](executable.mjs) compiles the optimized closed
factor once and embeds the joint signature. The [C driver](runtime/executable.h)
handles a complete envelope per invocation. Both native and freestanding
Wasm programs run these stages.

1. Read the [header](runtime/wire.h), determine visited products and
   [unify](runtime/binding.h) the effective graph with the input port.
   Keep the original source and signature edges for ordinals and roles.
2. Build [both grammars](runtime/grammar.h) from the source, signature
   and bound output. A rule groups the bit decisions for an ordinal
   into one fixed-width read. Its selected word contains calls and
   actions. Singleton choices consume no bits.
3. [Run the input grammar](runtime/machine.h) on the source payload.
   The bit cursor supplies span offsets. For an unlisted tag, the saved
   span starts before the ordinal. A fully closed signature generates
   no handle allocations, even when the incoming ordinals need recoding.
4. Execute the monomorphic factor on the prepared frame. An ordinary
   failure returns immediately without attempting restoration.
5. Run the output grammar. Resolve handles against this invocation's
   table, fill product gaps and recode each saved slice by label.
   Emit the minimized output graph in depth-first wire order.

For a fully closed signature the compiler already knows the binding for
its own canonical input header. It emits both grammars as C tables.
Products call their fields in wire order. Each union arm emits the
ordinal it read and calls the corresponding payload rule. Recursive edges
refer to the same rule again. At execution time an exact comparison of
the header bits selects these tables, leaving any payload bits in the
last header byte untouched. Both grammars still run, including ordinal
and padding checks in normal mode. Each invocation resets their recursion
markers and empty-rule memoization, including after rejected frames.

Every other header goes through the general binding and grammar builder.
This includes equivalent graphs with a different numbering, open products
whose presence depends on the payload, and unions with fewer listed tags.
Polymorphic signatures continue to use the general path on every call.
The C correspondence checks below cover the general builder. Executable
tests compare the precomputed path with the JavaScript reference.

In uVM Wasm the split cache belongs to the module instance. It contains
offsets and an epoch per entry. Only the table and its epoch survive
the kernel reset. The next preparation advances the epoch, clearing the
table before reusing epoch one after wraparound. No pointer into the
previous frame's allocation arena survives the reset.

The separate JavaScript API below also supports saving a pair for
one binding and compiling it as a Node extension. The [C boundary
checks](#checking-the-standalone-c-boundary) compare productions built by
the standalone runtime with the Lean model for a given binding. Executable
tests also compare complete envelopes with the reference implementation.

## Export three artifacts

Give `k-factorize` a K program and the effective input pattern for which
to build the two [simple functions](#simple-functions). For example,
select the first element of a list of two-way variants.

```sh
out=$(mktemp -d)
node factorization/cli.mjs -o "$out" \
  --input-pattern '<{<{} a, {} b> car, L cdr} cons, {} nil> = L' \
  'list[X] = <{X car, L cdr} cons, {} nil> = L; ?list[X] /cons .car'
node objects/validate.mjs --kir "$out/factor.kir.json"
cat "$out/input.cfg" "$out/output.cfg"
```

The command writes exactly three files and refuses to overwrite them.

| File | Contents |
| --- | --- |
| `factor.kir.json` | The monomorphic [KIR-P](../DOCS/KIR_V1.md) program with all reachable instances. Changing the effective input pattern leaves this file unchanged. |
| `input.cfg` | The context-free grammar for $p$, from source payload bits to allocation actions. |
| `output.cfg` | The context-free grammar for $q$, from closed result bits to resolution actions. |

Use inline source, a `.k` file, a `.ko` executable or a `.klib` library
with `--relation name`. Use `-` for source on stdin. The pattern can be a
K pattern, a self-contained K filter with definitions, or a JSON property
list, supplied directly or in a file. It must use the effective graph,
including its wire order. A closed input defaults to the declared pattern.

Alternatively, `--input-wire file` or `--input-wire -` supplies one example
frame. The exporter validates the payload and closes visited products
before binding. The files contain no sample bits, handle indices or span
table. Reuse the pair for any frame with that same effective graph.

To [check the exported productions in Lean](#mechanized-checks), run
`./formal/check-grammars.sh --artifacts "$out"` from the repository root.

### Reading a CFG

The start symbol is `S`. A `W` symbol names a shared finite word. An
`R` symbol has at most one production per input bit. For instance, the
following productions select a branch and emit its actions.

```text
R0 -> 0 @advance @emit(0) W1
R0 -> 1 @advance @emit(1) W2
```

Read a leftmost derivation over two terminal alphabets. Projecting onto
`0` and `1` gives the consumed payload. Projecting onto the `@` terminals
gives the action word in execution order. `ε` is the empty word. A missing
alternative rejects. A nonterminal with no alternatives has a diagnostic
comment and no production. Its rejection consumes no bit.

| Terminal | Parameters in order |
| --- | --- |
| `@emit`, `@copy` | bit |
| `@begin` | signature role, source node |
| `@open`, `@close`, `@pclose` | signature role |
| `@fbegin` | field label, source node |
| `@fend` | field label |
| `@lookup`, `@popen` | signature role, destination node |
| `@gap` | field label, destination node |
| `@advance`, `@end`, `@end_lookup`, `@end_prod` | none |

The two header comments give a common SHA-256 checksum of the export
and a JSON contract. The contract identifies the direction, the two wire
layouts and the joint signature. Node numbers are local to those graphs.
Labels are JSON strings with spaces escaped as `\u0020`. The action routines
interpret the terminals and share a fresh table for each invocation.

### Reloading the export

The loader checks that the files belong together and parses the saved
productions. Use trusted compiler output. The checksum detects accidental
edits or mixing. Save the following as `run-factor.mjs` at the repository
root and run `node run-factor.mjs "$out" < input.wire > result.wire`
with an envelope for the list pattern above.

```js
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadFactorArtifacts } from "./factorization/index.mjs";

const read = name => readFileSync(join(process.argv[2], name), "utf8");
const program = loadFactorArtifacts({
  factor: read("factor.kir.json"),
  input: read("input.cfg"),
  output: read("output.cfg")
});
const result = program.execute(readFileSync(0));
if (result.status === "OK") process.stdout.write(result.wire);
else process.exitCode = 1;
```

The default engine is kTVM. Pass `compileKVMFactor`, `compileKVMWasmFactor`
or `compileUVMFactor` as the second argument to change it. Await the
result for the Wasm engines. To work in memory, use
`emitFactorArtifacts(plan, effectivePattern)` or
`emitFactorArtifacts(plan, wire)` to obtain the three strings.
`parseCFG(text)` reads a single CFG and returns its contract and the
grammar accepted by `runSimple`.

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
plain data and can be saved as JSON. Treat a compiled plan and its
patterns as immutable. All engines provide the same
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
   A successful binding determines the [two simple grammars](#simple-functions).
3. **Prepare the input.** [prepare](wire.mjs) runs the input grammar
   on the original bits under `S`. The allocator writes the prepared
   bits under the closure of `A`.
   It assigns a handle to each occurrence of
   a variable, each unlisted variant and each open product pattern's
   remaining fields. Every saved span records
   a source node and a half-open interval of bit offsets from the beginning
   of the frame. A variant span includes its tag. A product remainder maps
   field labels to spans, which can be separated on the wire.
4. **Restore and recode.** [restore](wire.mjs) runs the output grammar
   on the closed result under the closure of `B`. The resolver looks up
   handles and merges fields in destination order. For every saved span the existing kTVM coercion
   reads the source layout and writes the destination layout. The final
   envelope contains exactly `T`, including unvisited alternatives.

For example, let `S` list the tags `b,z` and let the signature of an
identity relation list `a,y`, with both unions open. The actual tag `z`
is unlisted in the signature. The input transducer saves the whole variant
and emits the private alternative with its handle. Unification gives
`T` with tags `a,b,y,z`. Restoration emits `11` for `z` where its source
ordinal occupied just `1`. The same rule applies inside a saved subtree.

## Simple functions

Fix the joint signature, the effective input graph `S` and its binding.
The [grammar generator](grammars.mjs) constructs two simple functions
$p$ and $q$. Their outputs are words over finite instruction alphabets.
For source payload $b$, closed result payload $c$ and retained record $E$,

$$
  (\widehat b,E)=\operatorname{allocate}(b,p(b)),\qquad
  b_{\rm out}=\operatorname{resolve}(q(c),E).
$$

Here $E$ includes the original frame, the binding and the table. The
[interpreter](simple.mjs) sends each output letter to the corresponding
[action routine](actions.mjs) as soon as it becomes the leftmost letter.
The allocator and resolver never influence rule selection. In particular
the number and contents of the saved spans are absent from both grammars.
Header decoding, determining the visited products and unification precede
this construction. Framing and padding checks belong to the wire driver.

**Representation.** A mixed word is an array. An object `{ read: i }`
denotes a nonterminal with at most one rule for each input bit in
`rules[i]`. Reading one bit replaces the leftmost nonterminal by the
selected mixed word. A missing rule rejects the payload. Objects with
an `op` are output letters. The fixed `start` word may yield letters even
on empty input. An object `{ word: j }` abbreviates the finite word
`words[j]`. Products concatenate words in field order and singleton
choices require no input. The generator replaces cycles of compulsory
references by nonterminals with no rules. The remaining abbreviations
form a DAG. Recursion through a production always consumes a bit.

**Input.** Each input word is indexed by a source node and a signature
node, or by a source node alone for a hidden subtree. For example, take
`?list[X] ()` with `X` instantiated by a bit. With `cons` encoded as
`0` and `nil` as `1`, the input rules expand to

```text
L --0--> advance emit0 begin X end L
L --1--> advance emit1
X --0--> advance
X --1--> advance
```

Here `begin` carries the role and source node. The allocator counts
`advance` letters to recover the cursor, reserves a fresh handle at
`begin` and records its end at `end`. For an unlisted variant, the
grammar emits `begin` before the advances for the source ordinal, so
the span includes that ordinal. At an open product, `open` starts a map,
`fbegin` and `fend` delimit each extra field and `close` allocates one
handle for the map, even if empty.

**Output.** Each output word is indexed by a signature node and its
destination node. Both grammars use `emit` to write a literal bit.
Between `lookup` and `end_lookup` the grammar copies a handle code one
bit at a time. The resolver checks its spelling and role, then recodes
the referenced span. For an open product the grammar emits `popen`,
then lists the fields in destination order, inserting a `gap` for each
extra field. A gap consumes no input. After `pclose` the grammar copies
the trailing remainder handle. At `end_prod` the resolver fills that
row's gaps. Nested rows share a sequence of pending writes, flushed
when the outermost row is complete.

**Inspection.** With the `program`, `input` and `prepared` from the
[example](#try-it), the following collects the input instruction word.

```js
import { runSimple } from "./factorization/index.mjs";
import { splitWireHeaderOnly } from "./ktvm/wire.mjs";

const actions = [];
const start = splitWireHeaderOnly(input).headerBitLen;
const end = runSimple(prepared.grammars.input, input, start, a => actions.push(a));
console.log(end - start, actions);
```

`runSimple` returns the first bit offset after one complete payload.
For the output word use `prepared.grammars.output` and the closed
result frame with its own header length. Both grammars are plain data.
With a known effective graph one can generate them before supplying
the payload using `compileTransformations(program.signature, program.bind(S))`.
The default interpreter regenerates them at each preparation. The
[grammar tests](../tests/test-factorization-grammars.mjs) run the serialized
rules independently of the action routines.

## Native grammars

The closed factor depends on the signature alone. The two grammars also
depend on the effective graph `S`. To compile both for one known `S`,
continue the [example](#try-it) with the following code.

```js
import { compileNativeBoundary } from "./factorization/index.mjs";

const native = compileNativeBoundary(program, prepared.binding.input);
const answer = native.execute(input);
console.log(answer.wire.equals(reference.wire)); // true
```

One can also supply `S` directly before any payload is available.
Each call to `compileNativeBoundary` builds one native module. Reuse the
returned program across calls. At each preparation the driver checks the
wire order, closes visited products and requires the same effective graph,
including node numbers and edge order. Two payloads with the same raw
header can require different grammars. A mismatch raises a type error
before entering native code. The driver never starts a compiler on receipt
of a frame. Use explicit compilation for a bounded set of trusted layouts
because loaded modules can remain resident for the life of the process.

The [lowering](simple-c.mjs) gives each symbol an instruction address.
A block is the list of addresses of a mixed word in reverse order.
The [C11 loop](simple.c) pops the last address and executes one generated
case. An abbreviation pushes its block. A read consumes one bit, most
significant bit first, and pushes the selected block. A letter emits an
action number. A dead rule rejects before reading. The C code contains
only internal numbers, so arbitrary labels stay in the host action table.
`emitSimpleC([p, q])` returns the standalone C source and its action and
error tables. Entry 0 runs `p` and entry 1 runs `q`.

The [Node bridge](simple-node.c) snapshots the bytes for a run and forwards
up to 1,024 action numbers per callback, including the final prefix before
a grammar error. Each run owns its stack. The [host](actions.mjs) still
allocates handles, fills gaps and recodes spans. The closed computation
uses the original engine. For the [native test](../tests/test-factorization-native.mjs)
use a POSIX host, a C11 compiler (`CC`, default `clang`) and Node-API headers
(`NODE_INCLUDE_DIR` can point to the directory containing `node_api.h`).
The optional third argument accepts `{ compiler, nodeInclude }`.

## Mechanized checks

With the K parsers generated and Lean 4.19 installed, run
`./formal/check-grammars.sh` from the repository root.

**What is proved.** Fix the joint signature, effective source graph and
bound output graph, with each list of edges in wire order. The proof
starts with the payload bits. It allows arbitrary bit offsets and untouched
suffixes. The following statements hold for every pair of rule and
instruction tables passing the corresponding checks.

* [`checked_input`](../formal/BoundaryInstance.lean) applies to every
  finite payload fitting its effective input node. The machine stops at
  the first unread bit with precisely the closed bits and span table of
  [`Pre`](../formal/BoundaryInput.lean). The
  [domain proof](../formal/BoundaryDomain.lean) constructs a preprocessing
  result from the payload and local compatibility of paired nodes.
* [`Pre.closed` and `Post.closed`](../formal/BoundaryClosed.lean) use one
  definition of the closed encoding. Removing extra fields must leave
  exactly the listed labels and roles in wire order. The closed payload
  of an open product then ends with one remainder handle, even when
  there are no extra fields.
* [`Rules.output_correct`](../formal/BoundaryCheck.lean) applies to every
  closed result admitting [`Post`](../formal/BoundaryOutput.lean).
  This requires the selected tags, handle roles, row fields and recodings
  to be valid. The machine produces the specified destination bits with
  no outstanding row or lookup. The closed factor may drop, reorder or
  reuse handles.
  The output proof is independent of how the closed result was computed.
* [`checked_roundtrip`](../formal/BoundaryInstance.lean) composes the two
  machines at a shared port. For a closed factor that returns the prepared
  payload unchanged, the restored payload encodes the same value in the
  image of the source graph. [`Same`](../formal/BoundaryRoundtrip.lean)
  relates the two encodings by equal product fields and selected labels.
  The graph map must preserve closed products and listed union edges.
  The supplied span recoder must satisfy `Faithful`, meaning that on a
  bounded, well-typed slice it returns the encoding of that same value
  at the mapped node.

**From patterns to rules.** [BoundaryGrammar](../formal/BoundaryGrammar.lean)
generates the mixed words associated with each ordinal from the graphs.
The width is the least $k$ for which the number of alternatives is at
most $2^k$. The input proof counts advances, including the delayed ones
inside an unlisted tag's span. The output proof interprets pending writes
as a function of the fields supplied by the trailing handle. This keeps
each gap at its destination position through nested products.

The [rule checker](../formal/BoundaryCheck.lean) follows each required
ordinal through the actual binary rules and checks the letters, their
parameters and the recursive calls at its leaf. A call may be omitted
only for an empty definition. A claimed dead word must depend on another
dead call in every alternative, which excludes it from every finite
derivation. The generator supplies the word names and elimination mask
as optional witnesses. They are absent from the runtime grammar.

**From rules to execution.**

* [SimpleGrammar](../formal/SimpleGrammar.lean) specifies leftmost
  derivations, including truncation, missing alternatives and dead rules.
  Give each abbreviation the cost of its body in topological order.
  An abbreviation costs one plus that rank. Other symbols cost one.
  If the largest arm costs at most $M$, a pending word of cost $c$ on
  $n$ unread bits finishes within $c+nM+1$ steps. The final step observes
  the empty stack. The theorem `correct` preserves the exact cursor,
  rejection reason and ordered action word, folded by any handler.
* [SimpleImage](../formal/SimpleImage.lean) checks entry blocks, all
  instructions, successor bounds and rank certificates. The theorem
  `validated` connects a checked finite table to derivations on every
  input suffix. `batches` permits any partition preserving action order.
* [FactorHandles](../formal/FactorHandles.lean) proves unique spelling and
  decoding with any suffix, role-checked lookup after later allocations,
  and recovery of the saved bits given the correct advance count. The
  model uses natural numbers. The resolver also enforces its finite
  implementation limit.

**Concrete checks.** The [instance generator](../formal/grammar-instances.mjs)
exports a recursive open row, a pair of widening unions, a projection
with different ports, and an alternative with a compulsory cycle. The
kernel checks both grammars and their numeric blocks for each example.
It checks the graph maps for the three shared ports. A partial grammar
exercises failed reads. Negative examples change an advance, a gap's
destination and the dead-word mask. The validator rejects all three.

For a [three-file export](#export-three-artifacts), use
`./formal/check-grammars.sh --artifacts "$out"`. The instance generator
reconstructs the word keys and cycle mask from the binding and checks
that the saved pair agrees with the generator. It submits the parsed
productions and their numeric blocks to Lean.

You can also supply a K program and an effective input pattern as two
arguments. Both forms run the input and output checks for the chosen
binding without an example value or recursion-depth limit.

```sh
./formal/check-grammars.sh \
  'list[X] = <{X car, L cdr} cons, {} nil> = L; ?list[X] /cons .car' \
  '<{<{} a, {} b> car, L cdr} cons, {} nil> = L'
```

### Checking the standalone C boundary

With Clang available, run the following from the repository root.

```sh
./formal/check-grammars.sh --c
./formal/check-grammars.sh --c --artifacts "$out"
```

The second command uses the signature and effective input of a
[three-file export](#export-three-artifacts). The C runtime builds its own
rules for that binding. Use the command without `--c` to check the saved
CFGs themselves. Both modes also accept K source and an effective input
pattern as two arguments.

**Binding.** The [unifier check](../DOCS/PATTERN_OPERATIONS.md#checking-the-c-unifier)
runs on the same `k_bind` result that supplies the grammars. It checks
the complete map from the effective input and signature nodes to C
representatives before minimizing the output. Lean proves that this
graph is isomorphic to the most general solution, including the nodes
shared between the input and output ports. Starting at the output port,
[the header proof](../formal/CHeader.lean) checks that the emitted rows
form the reachable minimal graph in depth-first order. Lean checks the
[encoding](../formal/CHeaderWire.lean) against the actual header bits.

**Rule tables.** A [probe](../formal/c-boundary.c) uses the production
runtime with a [temporary instrumented copy](../formal/c-rule-source.mjs)
of the grammar header. It exports the rules built by `k_build` with actual
call indices, widths, ordinals, roles and span offsets. The [importer](../formal/c-instances.mjs)
compares the emitted output header with the JavaScript binding and gives
Lean the graphs and the C tables separately.

* [CGrammar](../formal/CGrammar.lean) checks every required arm and
  excludes additional arms. It expands grouped instructions into the
  actions of the bit grammar. For an unlisted tag the span must start
  before the ordinal already consumed.
* [CMachine](../formal/CMachine.lean) proves correspondence in both
  directions between finite derivations and successful runs of this
  grouped model. The input theorem covers every fitting finite payload
  of a checked binding. The output theorem assumes a closed result
  satisfying `Post`. The proofs allow arbitrary suffixes and sufficient
  execution steps, with no fixed recursion limit.
* [CControl](../formal/CControl.lean) proves that a successful derivation
  cannot reenter an active rule at the same cursor. A rule that consumes
  no bits and emits no actions is reusable at any cursor. Skipping rules
  preserves the derivations provided every cache hit has that property.
* [CRecode](../formal/CRecode.lean) discharges the `Faithful` hypothesis
  for checked recoding tables and graph maps. For each finite wire, a
  sufficient step bound exists for all its well-typed slices. At a shared
  port this proves recovery of the same value even when tags acquire
  different ordinals or widths.

**Handle loops.** A [small importer](../formal/c-handles.mjs) checks the
control structure of `k_nat(r, 1)` and `k_write_nat` in Clang's syntax tree.
It translates their guards and arithmetic into Lean.
[CHandles](../formal/CHandles.lean) and [CActions](../formal/CActions.lean)
prove agreement with the handle codec, assuming that `k_get` and `k_put`
read and write the specified bit pairs. The reader accepts precisely
canonical handles below $2^{31}$ and leaves the suffix untouched.
This limit preserves lookup for tables of at most $2^{31}$ entries.
Separate lemmas justify rewinding a span and matching row fields by
position when the unique labels agree in order.

**Concrete executions.** With no arguments after `--c`, the probe also
runs both C transformations for 14 envelopes. The reference factor
supplies the intervening closed result. [Lean replays](../formal/CObservation.lean)
the reads and writes, checking the saved table, exact span boundaries,
closed payload, individual recoded slices, restored payload and unread
padding. Seven shared ports include a graph map and recoder proof. One
checks a recursive graph whose numbering changes after two equivalent
nodes merge. Other examples project a field and reuse a handle.
Negative checks alter a rewind, a call address, an emitted ordinal and
a gap destination.

Six envelopes run `K_VISIT` before binding. The probe checks that
each rule starts with zero cache fields and ends inactive. It records
the source node, hash, bucket heads, links, arm width, calls and final
empty flag. Lean rebuilds the table from the original header using the
observed hashes. It checks insertion order, every chain and the original
call indices before reindexing by node. It replays the payload, comparing
the cursor, cache and effective rows with the C observations. The cases
include a shared zero-bit subtree reused at a later cursor, an unselected
cycle, a header whose open products all remain unvisited and recursion
through a selected tag.

The [observer](../formal/c-rule-events.h) also records the ordered
builder edits. [Lean](../formal/CRuleReplay.lean) starts at the recorded
page cursor and checks the rule allocations, bucket updates, instruction
appends and published descriptors. A 17-rule case fills the index,
rehashes on a hit and then adds a new child. Both the insertion vector
and the parent's instruction vector grow. Four negative checks corrupt
an early link, an array address, a vector capacity and a call target.
The link would have been overwritten before the final table check.

**Scope.** These are proofs about the imported loop expressions,
individual bindings, headers and rule tables. The probe, importers
and graph correspondence are trusted. The concrete replays test the C
implementation on the selected inputs. Separate [memory checks](../DOCS/PATTERN_OPERATIONS.md#checking-c-memory-operations)
relate parent-pointer updates and constructor writes in live nodes
to the unifier’s abstract classes. [`Parse.bind`](../formal/CParse.lean)
starts with decoded reader events and the history of first-pass writes.
It checks local target resolution and establishes the precondition of
[`Loop.bind`](../formal/CBindEntry.lean).
[`Visit.parse_bind`](../formal/CVisitBind.lean) includes the optional
pass that closes visited products. For every finite `WireFits` value
the [cached visitor](../formal/CVisitCache.lean) covers precisely the
nodes reached by the payload. The [rule builder](../formal/CRuleBuild.lean)
terminates on finite graphs and preserves call indices across growth.
[`Store.checked`](../formal/CRuleAssembly.lean) uses a matching sequence
of edits to derive the pointer chains, insertion vector and table
required by [`Frames.visitor`](../formal/CStackRun.lean). This checks the native stack
and [cache bytes](../formal/CRuleCache.lean) for hits, pushes, instruction
fetches and returns, including calls that relocate the stack. With a
fresh table, each visit uses the same entry and recursion decisions as
the suffix model. On success all rules are inactive and the final empty
flags agree with that model. The proof assumes correct wire reads,
ordinal widths, label comparison and correspondence of the recorded
allocations and writes with C. The observed traces fit on one page.
[Transfer](../formal/CRuleTransfer.lean) permits arbitrary parser
objects in its occupied suffix, given the same layout and decoded nodes.
Separate bounded C checks cover parsing, binding, rule construction,
stack operations, growth and header construction. Remaining work
includes relating every parser and builder execution to the model
and checking byte packing, padding,
and the interaction of the stack and cache with actions in the input,
output and recoding passes. The generated factor still
has to preserve handle roles. The proofs assume sufficient resources and
leave general rejection of malformed frames and compilation to native
code or Wasm open. Running an executable requires no Lean installation.

## What the two transformations preserve

Write $W_P(v)$ for a complete frame and $e_P(v)$ for its payload.
Suppose binding succeeds, giving the joint graph $J$ with output $T$.
The input layout is still $P$. Closing the visited products to obtain
$S=P_v$ preserves every edge and ordinal, so $e_P(v)=e_S(v)$.
Unification can add tags to a union in $J$ and change their ordinals.

**Round trip at a shared port.** Suppose both ports refer to the same
signature node. For `p = program.prepare(input)` the following holds
independently of the body of the relation.

$$
\mathrm{restore}(p,p.\mathrm{wire}) = W_T(v)
\qquad\text{when}\qquad \mathrm{input}=W_P(v).
$$

This checks the two transformations by feeding the prepared frame
directly to restoration. It recovers the value under the unified pattern.
The resulting bytes can differ from the input even for the identity.

**Argument.** The source node determines which bits to read. The
signature node determines which parts to represent by handles and
serves as the role checked at lookup. Its image in $J$ determines
which bits to emit.

1. In the input grammar, a product concatenates the words for its
   fields in wire order. A union consumes its ordinal and just the
   selected child. The decision tree emits one advance for each bit
   of the ordinal. Induction on the finite value gives the exact
   endpoints of the saved spans, including spans of length zero.
2. For a saved span, [binding](../DOCS/PATTERN_OPERATIONS.md#entry-binding)
   preserves every visited product's field set and every selected
   union label. Induction on the saved value gives the recoding rule.
   Concatenate recoded product fields in order. For a variant, emit the
   destination ordinal of its label and recode its child. Each lookup
   starts a fresh reader bounded by the span and must exhaust it.
3. Induct on the part exposed to the factor. A variable and an unlisted
   variant use step 2 on the whole occurrence, including the source tag
   for the latter. A listed variant keeps its label and uses the induction
   hypothesis for its payload. For a product, apply the hypothesis to
   listed fields and step 2 to each field in the remainder. These disjoint
   sets exhaust the destination fields. Merging them in destination order
   gives exactly the required encoding. The private remainder handle
   follows the listed fields. Filling gaps when that handle arrives
   preserves the positions of earlier extra fields.

For different ports the same argument applies to each handle returned
at its original role. A handle may occur zero or more times. The closed
factor still has to implement the intended relation and preserve those
roles. This argument concerns the wire transformations. The
[Lean binding proof](../DOCS/PATTERN_OPERATIONS.md#verification) ends at
value membership. The [wire tests](../tests/test-factorization.mjs)
also check the expected header and bits directly, including recursive
rows whose saved fields grow from zero bits to one bit after binding.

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
checks both standalone Wasm executables and the common restoration
against the expected encoding and compares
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
limit is 256 instances. Preparation and restoration use explicit stacks.
The closed frame reader compares the [exact header bits](../codecs/runtime/prefix-codec.mjs)
with the fixed layout, excluding payload bits in the same byte.
A different header must have canonical label order and describe an
equivalent closed graph. Both paths validate the payload and padding.
Restoration reads closed result bits and saved spans directly. An open
product can require buffering writes for its entire subtree until the
remainder handle arrives. The direct interpreter uses the JavaScript
call stack and very deep calls can exceed it.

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
