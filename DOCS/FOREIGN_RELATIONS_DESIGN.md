# K foreign bindings, representations and resource writes

A compiled relation can pass an element of an unknown pattern through a
computation. What must change when a foreign routine needs to inspect it?
Start with [representation contracts](#representation-contracts) for the
proposed rule and the [experiment](../harness/experiments/handles/README.md)
for what we can execute today.

The [binding specification](../foreign/README.md) defines the context
format. The [protocol paper](../foreign/protocols.pdf) describes how
providers can coordinate calls. For runnable host APIs, see
[embedding interfaces](STANDALONE.md#embedding-interfaces).

| Implemented | Proposed extensions |
| --- | --- |
| Wire spans in the polymorphic adapter, immediates in uVM and typed references in live calls | Select representations by contract across compiled calls |
| Required live imports identified by qualified operation IDs | External K context and derived names for total foreign definitions |
| Optional closed-wire providers keyed by existing K names and layouts | Optional live providers and compiler-selected direct calls |
| Host-managed lifetimes, suspension, and queued work in the device tests | Write declarations checked by the compiler and loader, including isolation of overlapping inputs |
| CPU image and PNG operations, guarded binary64 multiplication | Measurement of a resident pipeline on a physical GPU |

## Representation contracts

### Start with a polymorphic relation

```k
list[X] = < {} nil, { X car, L cdr } cons > = L;
second = ?list[X] /cons .cdr /cons .car ?X;
second
```

The selector follows the list structure. It returns the second element
when there is one and otherwise produces no result. To locate the second
element in a bit stream the adapter must find the end of the first one.
The k-wire envelope supplies the concrete pattern. The adapter
checks it against the joint input and output contract, records spans in the
retained frame and gives the compiled selector private references. The
selected span can then be restored under the bound output pattern.

Now suppose the host already owns the elements. The selector still needs
only the list structure. The [experiment](../harness/experiments/handles/README.md)
uses the same compiled selector with a table of typed live references.
Passing a selected element to a routine that reads its contents raises a
new question. Which representation can that routine interpret?

### Proposed rule

A **representation contract** states how an implementation carries a value
at a particular boundary and how it supports every operation the caller
or callee can perform there. It is a promise made by the execution context.
The program keeps ordinary K syntax.

| Representation | What crosses this part of the computation | What the implementation must establish |
| --- | --- | --- |
| Immediate | The value bits in a machine word | The bits fit and the layout preserves field and tag interpretation. |
| Span | A retained buffer, bit range and pattern, possibly through a private index | The range denotes one value under that pattern. Its backing storage stays valid and unchanged for every observer. |
| Handle | A typed reference into a host session | The type, session and lifetime are valid. The agreed operations preserve each observable version of the resource. |

These choices concern a value or subtree. A product can combine them.
A lease can itself keep a span alive. The table describes what a reference
denotes, independently of the machine instructions used to move it.

1. Resolve the joint signature and determine which parts the computation
   forwards, inspects, constructs or exports. Use **full canonical pattern
   names with their arguments** for K patterns and the qualified resource
   ID for a nominal live leaf. A variable relates positions in the
   signature. It does not prescribe storage.
2. Select a compatible representation for each relevant position. Check
   the layout, supported observations, conversions, ownership and lifetime
   against the provider ABI. At a runtime binding, verify the assumptions
   the compiler made before accepting the provider.
3. Preserve the same results and ordinary failures as the declared
   relation. A projection or a tag test must work directly or through a
   specified conversion. For a portable result, produce the required
   pattern and payload. A session handle alone supplies neither.
4. If an observation cannot be implemented, the representation is
   ineligible. Choose another compatible plan, use the K body for an
   unavailable optional substitute, or reject an unsatisfied required
   binding before execution. A fault after acceptance stops evaluation.

### A one-field product can distinguish a pattern

With [`byte[]` from the core library](../core.k), compare `?byte[]` and
`?{ byte[] byte }`. The product adds no payload bits. It changes the pattern,
its canonical name and its envelope. Use it when the field itself belongs
in the program. A contract can also target `byte[]` directly. The field
label has no reserved meaning.

For example, a host could offer the following contract for the wrapped
byte. The table describes the proposal independently of any file syntax.

| Question | Answer for this specialization |
| --- | --- |
| Which pattern? | `@fL7vwAdcswC3ZKWJxU4D3H87KnRahkmL9AfbrFJWsvYT` with no arguments, the closed product `{ byte[] byte }` |
| What does the adapter carry? | One unsigned octet with field `i` in numeric bit position `i`, for `0` through `7`. |
| How can K inspect it? | `.byte` exposes the inner product. `.7` on that product selects the tag `0` or `1` of the high bit. |
| How does it leave the host? | Reconstruct the product under its declared pattern and emit fields in canonical order. The octet is copied by value and needs no lease. |

For instance, the following relation must still yield field `7`.

```k
?{ byte[] byte } .byte .7
```

An implementation may keep the byte in a register, read it from a span,
or recover it from a host representation. An adapter that can only forward
a handle cannot implement this projection. The host octet uses numeric
bit positions. On the wire the fields occur in canonical label order,
starting with `0`, so copying an octet verbatim may reverse the bits.

**Current layout.** The [byte experiment](../harness/experiments/handles/README.md#a-one-field-product-leaves-the-payload-unchanged)
checks all 256 values. Both patterns have eight payload bits and both qualify
for the [uVM immediate representation](../uvm/schema-analyze.mjs).
[Live transfer](../uvm/live-transfer.mjs) uses one 64-bit ordinal per bit
variant, hence eight words for either pattern. A live resource leaf needs
one lease word plus host bookkeeping. Packing
the byte into one live word would require agreement on a new ABI.
These counts measure layout size. They give no timing comparison.
A handle per byte would also require lifetime management.

### Where conversion belongs

Consider `[[2147483648],[2,3]]` in integer-list notation. Both elements
are valid K lists of integers. Select the second, then explicitly convert
it to the `Int32Array` view required by the example
[addition provider](../foreign/examples/functions.mjs). Reversing the
outer list still gives a valid selection. The conversion would now reject
the selected integer as out of range. Silently truncating it would change
the operation's meaning.

The [addition specification](../foreign/examples/add.txt) defines
`example.org/Vector@1`. This nominal resource and a K list of integers
have different contracts. The example adapter chooses a codec, checks the
range and allocates storage. If the host already has a suitable resource,
a chain of calls can use its typed handles until an explicit export is
needed. A newly created resource has no span in the original input.

### Status

The [binding format](../foreign/README.md#providers) already describes
`abi` and `carrier`. The distinction between `wire` and `live` describes
the whole call boundary. A choice of immediate, span or handle concerns
the representation of an individual value. The proposal adds no field
to [`context.k`](../foreign/context.k). The experiment supplies the
mapping explicitly. General selection by canonical pattern, automatic
verification of conversions and a packed live scalar ABI remain open.

## External binding context

An external **binding context** associates each listed K relation with
one provider. The context file is a [textual K value](TEXTUAL_VALUES.md) checked
against the [context pattern](../foreign/context.k). Full canonical names
are `string[]` values. Fixed choices such as `static` and `runtime` are tags. The
[format specification](../foreign/README.md) defines the fields, canonical
encoding, validation rules and conformance fixtures. The compiler option
for supplying the context remains open.
The design requires no changes to K source syntax.

### Two independent choices

| What gives the relation its meaning? | Bound when building the executable | Bound when instantiating the executable |
| --- | --- | --- |
| **A foreign operation.** Its specification and joint signature define a total operation on its declared domain. | Resolve and statically link a conforming implementation. An unresolved required call is a build error. | Emit a required typed slot. The host must supply one selected, conforming implementation before evaluation. |
| **An existing K body.** A provider may accelerate the identified relation on a stated domain. | Link the provider or emit a direct instruction. Keep the K body available wherever the guard can decline. | Emit an optional typed slot. Run the K body if the provider is absent, incompatible or declines. |

A build can combine these choices per relation. The **host context** is the set of
bindings selected for a running instance and the session that owns its live resources.
Its binding table is fixed at instantiation. A native shared library, a Wasm import,
a host callback, or an adapter to another process can supply a runtime binding.
The transport determines how arguments cross the boundary and which failures the
adapter can observe.

The joint signature determines what an operation may observe. The binding
determines whether a K fallback exists. The ABI and carrier describe how
a particular provider receives its arguments and returns a result. For
example, a K multiplication relates a product containing both operands to
a product containing the result and flags. A foreign routine can receive
the operands separately.

An ordinary live input denotes a stable logical value for every branch that receives
it. A transform returns an updated value. A command that must change externally
shared state is selected as data and committed by the host. These are promises about
observable behavior and belong in the operation specification. The provider binding
declares which input resources its routine may write. [Resource access in a foreign
binding](#resource-access-in-a-foreign-binding) · [Shared resources in a product](#shared-resources-in-a-product)

### What names a foreign relation?

The context always references a K relation or K pattern by its **full canonical K
name**. This applies to the context pattern itself when referenced, both sides of a
signature, a relation to accelerate, and any K relation used as a guard or conversion.
Resolve every such reference against the supplied K definitions and check its kind.
Reject aliases, hash prefixes, unresolved names, and references of the wrong kind.
For a parameterized pattern, supply its canonical arguments and their routing. The
joint signature binds shared variables once across input and output. For example,
returning an element of the input list must preserve the identity of its element
type. The canonical skeleton alone loses that constraint. [Canonical patterns and
routing](PATTERNS.md)

| Identity | How to establish it | What it identifies |
| --- | --- | --- |
| Foreign operation | Give it a qualified, versioned name, for example `image.example/dimensions@1`, and pin its immutable specification. | The domain, the meaning of every possible result and any observable effects. |
| K relation | An accelerated relation already has its canonical name. For a foreign-defined relation, derive a canonical K name from its semantic declaration as described below. | The K contract referenced by programs and by other context entries. |
| Provider implementation | For a Git source provider, record the repository, object-hash algorithm, full commit ID, path, and entry point. For a prebuilt binary record its content digest, target, and ABI. | The code selected for a particular build or instance. A linker symbol, library path, or process command locates that code. |

For a foreign definition, hash the qualified operation ID, the digest of
its specification and the joint input and output terms.
The specification fixes the domain and any conversions affecting a K
observation. The encoding has a reserved prefix and version. Apply K's
full name encoding to this declaration alone. Moving the entry or editing
an unrelated binding preserves its name.
See the [encoding and name vectors](../foreign/README.md#canonical-identity).

If a particular source function *is* the specification, pin its repository, full Git
object ID, path and entry in the semantic document. Pin any dependencies or numeric rules
on which its meaning depends. If several implementations implement a separately pinned
specification, their commits belong in their respective provider records. A rebuild, a
new library location, or a switch between static and runtime binding then preserves the
K name. Changing the specified operation or joint contract
changes the name. A source pin identifies the revision examined. A binary digest identifies
the artifact actually loaded. Conformance to the operation requires separate evidence.

For a concrete optional binding, the current IEEE multiplication example uses these
three canonical references. Both patterns are closed and take zero arguments.

| Referenced K object | Full canonical name |
| --- | --- |
| Multiplication relation returning the result and flags | `@BMicaFUgqZLmiuc655ANQXqQpQ9zdHV9ZEcCuEqZmb2Y` |
| Input pattern for the pair of operands | `@Cb5NpApgahqchp8DHpbwq3bfwUvJTfZhsFeCUNuqvmAt` |
| Output pattern for the result and flags | `@hYExEfav5Q54ucFzK34XYfTCMjdhTfc53TqAn83qgpk8` |

A provider that returns only the product bits cannot fill this slot. The guarded
implementation must also reproduce the flags. A guard miss runs the K definition,
including on inputs where that definition differs from a machine multiply.
[K arithmetic definitions](../Examples/ieee-arithmetics.k) ·
[Guard and equivalence argument](#equivalence-on-the-exact-normal-domain)

### Results, undefinedness and type errors

A binding specifies an execution of a [binary relation](RELATIONS.md).
The joint signature constrains both sides. The provider contract fixes
which side the caller supplies and which side the provider returns.
It gives no implementation of the converse.

A foreign definition must supply a value for every input in its declared
domain. Establish the preconditions of the underlying routine before calling
it. If the signature admits an expected case the routine cannot process,
the adapter must implement that case as specified or the provider is ineligible.

For example, [`first`](../foreign/README.md#a-first-example) accepts every
`list[X]`. Its result pattern is `result[X] = < X ok, {} unsuccessful >`.
On the empty list it returns `unsuccessful`. A caller can inspect that
value or compose the operation with `/ok`. The match fails on
`unsuccessful`, so an enclosing choice can try another arm. The tags
are local to this example. They have no special meaning to the binder.

Patterns also determine the wire encoding. With element pattern
`< {} blue, {} red >`, the one-element list containing `red` has payload
`011` under the usual list pattern. A pattern permitting only `cons` at
the root omits the first choice bit and encodes the same value as `11`.
The sender and receiver must agree on the encoding before sharing payload
bits. Check the [envelope](../codecs/WIRE_FORMAT.md) and perform any
needed conversion explicitly.

A mismatch can cause a crash or a plausible but wrong answer. Reject
incompatible patterns as early as possible. Neither a type error nor
a provider fault authorizes trying another choice arm. An envelope
cannot establish that a provider obeyed its own declared encoding.

A substitute has a separate obligation. It can decline before accepting
a call. On acceptance it must reproduce the behavior of the original K
body, including ordinary failure wherever that body fails.

### Resource access in a foreign binding

Give each provider binding a **set of input resource positions that its foreign routine
may write**. A position is a role in this call. Two fields of the same nominal image
type can have different roles. Identify positions against the full canonical input
pattern and its arguments, using product fields and variant cases. The same rule can
cover every occurrence of a resource reached through a recursive pattern. A selector
must resolve to a resource position in the bound signature. The [write selectors](../foreign/README.md#preserving-resource-versions)
use paths of field and tag steps.

The set is an upper bound the adapter can rely on. A marked argument may be both read
and written. Unlisted input positions are read-only. An explicitly empty set promises
read-only access to every input resource. The field is mandatory. Use
`writes: unknown` to make no such promise.
In that case use an adapter that already preserves input versions, or isolate every
potentially writable input. A required binding must be rejected if the host cannot
provide the promised K behavior. A provider that writes beyond its declared set
violates its binding contract.

For example, consider [vector addition](../foreign/examples/add.txt) with two
input fields, `dst` and `src`. For equal lengths it returns the elementwise
sum of the entry values under `ok`. Otherwise it returns `unsuccessful`
without writing either vector.
A foreign implementation that adds into `dst` declares that position writable and
borrows `src` for reading. The adapter can copy `dst`, run the destructive routine
on the copy, and publish it on success. An implementation that allocates its own
result can declare an empty write set for the same K relation.

Aliasing matters even within a single call. In backing storage `[1, 2, 3]`, let
`dst` cover the last two elements and `src` the first two. The expected sum is
`[3, 5]`. A forward loop writing directly to the shared storage reads its first
write back through `src` and produces `[3, 6]`. Distinct handles can cover
overlapping storage. Reuse therefore needs evidence about the underlying regions,
other observers, and any alias restrictions of the routine. When that evidence is
unavailable, use private storage with the required entry values. Keep queued reads
and writes protected until the device completes or confirms safe cancellation.

The compiler can use the declaration to share reads, prepare private write arguments,
or reuse dead storage when the host can guarantee exclusive access. An optimization
is optional. Preserving the declared K behavior is mandatory, including when the
caller rejects the result or a later product field fails. The same rule applies to static and
runtime binding. A late-bound provider must fit the access assumptions compiled into
its slot, or an adapter must isolate its extra writes. Record assumptions used by
generated code in the artifact's build identity.

The write set describes the provider ABI. Changing an implementation from allocating
its result to overwriting a private argument preserves the canonical K relation name.
An operation that visibly modifies a shared external object has different semantics.
Declare that effect in the operation specification and commit it through the host.
Marking an input writable never authorizes such an effect during K evaluation.

### When may calls overlap?

[Provider protocols for K](../foreign/protocols.pdf) proposes a separate
execution contract. Each provider describes the permitted histories of its
operations. The execution context maps calls to protocol instances, sharing
one instance across aliases. A start requires a joint grant. Every admitted
call must be able to settle even after other calls intervene.

Consider `{ f1 left, f2 right }`. For exclusion, let both calls borrow
the same permit for the underlying resource. Either can start first.
For precedence, let `f1` produce a signal on successful completion and
require `f2` to consume it before starting. Scope the signal to this
product invocation so another invocation cannot release the waiting call.
Both rules preserve the obligation to protect the input versions.

Protocol state has its own lifetime. Once a signal has settled, a later
failure of the choice arm restores the caller's input but leaves the signal
in place. This behavior must be specified for the foreign operation.
The [finite experiment](../harness/experiments/synchronization/README.md#provider-protocols)
checks this scheduling model independently of the binding format and loader.

### Reading and resolving the context

1. Read the file as K data under the context pattern identified to the toolchain by
   its full canonical name. Validate the value and its canonical pattern arguments.
   Derive the names introduced by its declarations. Resolve references by kind against
   those declarations and the supplied K definitions, independently of entry order.
   The compiler can then name and type-check callers of foreign-defined relations.
2. For each reachable call, match the semantic identity and specialized joint contract.
   For a static binding, resolve the provider, check its resource positions against
   that contract, validate its ABI and target requirements, and link it. Record the
   selected implementation, guard, target, dependencies, access assumptions, and
   relevant build options in the artifact's build identity.
3. For a runtime binding, emit a typed slot describing what the artifact requires.
   At instantiation select providers from the explicitly supplied host context. Reject
   missing, incompatible, or ambiguously selected required bindings before evaluation.
   An optional binding has a compiled K fallback. A host can
   instantiate the same artifact twice with different valid bindings.
4. At each call, the K-facing adapter borrows its argument for the duration of the
   call and transfers one owned result on success. Use k-wire for portable K data and
   typed, session-owned handles for resources that stay live. The instance holds a
   suspended activation until completion or cancellation. A provider retains a
   separate lease for any work still in flight. These conventions apply across binding
   times. They remain private to the adapter when the foreign function has its own ABI.

### Prototype status and acceptance

The [wire registry](../uvm/wire-providers.mjs) and
[live import lowerer](../uvm/live-lower.mjs) implement separate paths.
A native application can already link a provider and select it through
the runtime registry. The experimental direct multiply described below
bypassed that registry. General compiler selection remains open.
The following cases apply to the proposed compiler and host integration.

| Test for the proposed interface | Acceptance criterion |
| --- | --- |
| Read a valid context, then try an alias, a shortened name, a wrong-kind reference, and a signature that loses a shared variable. | The valid binding resolves. Each invalid reference or incompatible binding is diagnosed before evaluation. |
| Reorder unrelated entries, change the provider build, and switch binding time. Then change the output pattern or the pinned specification. | The first three changes preserve the K relation name. Each semantic change produces a distinct name. |
| Run `first` through static and runtime bindings. Compare the raw result with the result after `/ok`. Inject a malformed reply separately. | Both bindings return `ok` with the head or `unsuccessful` for the empty list. Only the K match can select the next arm. The malformed reply causes an error. |
| Instantiate two contexts with different conforming providers. Remove a required provider and then, separately, remove an optional one. | Each instance uses its chosen provider. The missing required binding fails to load. The missing optional binding executes K. |
| Bind `first` through wire and live adapters. Try both output variants and an incompatible input envelope. | The adapters agree on the canonical name, result and behavior inside choice. Reject the incompatible envelope before invocation. |
| Give both vector addition implementations overlapping views in two handles. Retain a sibling view, fail a later step, then try unequal lengths. | Both return `[3, 5]` under `ok` for the overlapping example. The caller still sees `[1, 2, 3]`. A sibling or fallback sees `[2, 3]` in the destination. Unequal lengths yield `unsuccessful` with no writes. |

Run `node tests/test-foreign-context.mjs` to check the [fixtures](../foreign/README.md#conformance-fixtures)
and their expected outcomes against a reference model. The tests exercise K data
and the model independently of the prototype's live and wire dispatch paths.

## Requirements

This design develops both foreign-interface proposals in the
[uVM paper](../paper/uvm.tex). A foreign relation can operate on a host-owned resource
such as an image. An implementation registered by hash can accelerate a relation that
already has a K body. Both use a typed call boundary in uVM. The K body of a hash-bound
relation remains its reference semantics and portable execution path.

| ID | Requirement |
| --- | --- |
| R1 | A live entry represents a resource by a typed reference. Compiled relations can carry, select, duplicate and discard that reference inside products, variants and recursive structures. The declaration establishes its nominal type. Import into a host session establishes ownership and lifetime. |
| R2 | Use k-wire for portable K values. The host can export a foreign object through an explicit conversion to K data. The direct polymorphic adapter may use private leases on spans of the input frame. Both paths must agree on schema binding, presence tests, tag recoding, and the restored output. |
| R3 | Keep decoded images resident through consecutive accelerator operations. Check pixel format, extent, layout, access, and device compatibility at imports and operations. Preserve the resources and ordering dependencies of in-flight work independently of the K reference count. |
| R4 | Preserve K's strict composition and ordered choice. Ordinary relation failure permits another alternative. Provider unavailability, invalid input at the embedding boundary, and device faults have distinct host outcomes. Pure speculative work can be discarded. Externally visible effects require an explicit host action after a result is selected. |
| R5 | Load alternative implementations by canonical relation hash and match the specialized input and output contracts, backend capabilities, and ABI. Every eligible provider preserves the reference result or ordinary failure on its declared domain. A missing or inapplicable optional provider selects the compiled K body. |
| R6 | Support compiler selection and runtime binding. A fixed-target build can specialize an eligible call to an instruction or linked routine. A portable artifact can carry optional dispatch slots and a compiled fallback. Compiled artifacts depend on the compile-time policy and static bindings. Each instance has its own snapshot of late bindings. |
| R7 | Provide the same logical contract for embedded native and WebAssembly entry points. Define the representation of host resource references, cleanup, and suspension for each target. Source, object, CLI, and REPL paths using only existing K data continue to work without a registry. |
| R8 | Establish correctness with a CPU oracle and deterministic mock devices. Check bytes, envelopes, failure, and ownership before measuring acceleration. Measure through completion and account for data movement and representation conversion separately from computation. |

The prototype focuses on immutable image views, fresh image results, pure operations,
and guarded substitutes for K-defined relations. The external binding context supplies
declarations for the proposed interface. For visible effects, K first selects an action
as data, then the embedding commits that action once. A handle belongs to its session.
An explicit export operation can make its contents available as portable data.

### Implementation map

- The [polymorphic planner](../objects/polymorphic.mjs) and
  [wire adapter](../codecs/runtime/polymorphic-wire.mjs) bind a joint
  contract, retain opaque spans and restore the output. The framed path
  runs on both targets. The direct live span adapter runs on Wasm.
- The [wire compiler](../uvm/compile-c.mjs) uses concrete kTVM lowering.
  [KIR-P provenance](KIR_V1.md#optional-relation-provenance) links
  specialized clones to their original canonical names. The compiler
  matches slots against concrete layouts, preserves selected calls and
  emits the K body for fallback.
- [Live lowering](../uvm/live-lower.mjs) uses a separate structural
  representation. [The ABI](../uvm/runtime/live-abi.h) and
  [session API](../uvm/runtime/live-session.h) define how the native
  host supplies bindings and manages requests. See the
  [Wasm host](../uvm/live-wasm.mjs) for the corresponding callbacks.

## Use cases and acceptance tests

These tests define implementation targets. Fixtures with mock providers should run on
ordinary CI. The hardware checks use the same contracts and run on a machine with the
chosen backend. Compare canonical k-wire bytes when both sides emit the same canonical
envelope. Compare decoded values and promised schemas when the boundary deliberately
accepts a different compatible layout.

### 1. Carry and bind managed values

| Test | Exercise | Expected result |
| --- | --- | --- |
| H1 | Import `Image A`. Route it into two fields of a product, return one field, then release the result and the caller's original reference. Repeat with a later field that fails after the first field retains A. | Both fields denote A. Each retained view is released once. The last reference releases the provider lease once. Failure unwinds the successful sibling and the caller can still use its original reference. |
| H2 | Pass a session-A token to session B. Close a token, reuse its table slot, then pass the old token. Pass a `Buffer` where an `Image` is required. | Session, generation, and type checks reject the inputs before any provider operation. The new entry in the reused slot remains valid. |
| H3 | Instantiate the tree mirror with image leaves A, B, and C. Evaluate `fork(fork(A,B),C)` and return the tree as a live value. Repeat with a nominal-type mismatch at one leaf. | The result is `fork(C,fork(B,A))`. The mirror performs no pixel reads or exports. The mismatch is a contract error. Different image handles can satisfy the same `Image` parameter. |
| H4 | Compile the same relation in framed and live carrier modes for a tree with ordinary K payloads. On native and Wasm, run the red/green/blue tree and pass `{}\|b` under `?<(...) a, {} b, ...>` to `?<{} b, (...) c, ...> /b`. | The two adapter paths agree with the reference and each other. The incoming ordinal for `b` is recoded to the carrier ordinal and `/b` succeeds. The original bytes stay alive until the spans are restored. The direct path emits and parses zero internal carrier frames. |
| H5 | Call `< .x \|found, {} \|missing >` with a valid open input listing only `y`, then with an incompatible closed input listing only `y`. Try a malformed wire payload in an ignored field. | Both inputs fail schema binding before ordered choice because the value lacks `x`. The malformed payload is rejected before evaluation on either adapter path. |
| H6 | Return an image in a live result and retain it through a second call. Then try to serialize a result containing the image directly and with its explicit CPU export. | The live handle survives request arena reset through its host lease. Serialization of the live-only result is rejected before it emits a frame. Explicit export returns an ordinary portable K value. |
| H7 | Bind a synchronous `dimensions` import to a mock `Image` of size 4 by 2. Route that image through a compiled product and call the import. Also instantiate with a missing or incompatible required binding. | Native and Wasm return `{width: 4, height: 2}` and release the routed reference. Unresolved required calls fail instantiation. The fixture needs only a typed token and a deterministic host callback. |
| H8 | Retain a request-local image, stage a result for export, and separately keep an image exported by an earlier call. Inject a recoverable native runtime error. In Wasm, inject the corresponding recoverable error, then a raw guest trap in a fresh trial. | A recoverable error returns to the embedding and permits a later clean call. The embedding discards a trapped Wasm instance. Each request-local lease is released exactly once, the staged result is discarded, and the previously exported lease remains valid in the host session. |
| H9 (proposed) | Fork a counter initially at 5 into an increment and a read, then into two increments. Repeat with two handles on the same backing storage, with each field running first, and with an ordinary failure after an increment in the first choice arm. | The read, caller, and fallback see 5. Each successful increment yields 6. An independent queued reader of the original version still sees 5 after the guest releases its input. |

Reuse the existing framed mirror and open-union fixtures for H4.
[Polymorphic boundary tests](../tests/test-polymorphic-boundary.mjs)

### 2. Process a device-resident image

The golden fixture is an opaque 4-by-2 `RGBA8` pixel map with rows
`[black, red, red, red]` and `[green, blue, red, red]`. Each nonzero color
sample is 255 and every alpha sample is 255. The byte offset is 4, the stride is 20,
and the buffer length is 40. The final row ends at byte 40. Fill padding with distinguishable sentinel bytes. The
[paper's reference transform](../paper/uvm.tex) halves both axes with a 2-by-2 integer
box filter using `(sum + 2) >> 2` per channel. It then computes gray using
`(54R + 183G + 19B + 128) >> 8`. The left block averages to `(64,64,64)`. The right
block stays red. The 2-by-1 `Gray8` result is `[0x40, 0x36]`.

| Test | Exercise | Expected result |
| --- | --- | --- |
| I1 | Run the golden fixture through a CPU provider. Repeat with length 39, stride 15, zero width, and dimensions whose computed bounds overflow the importer's integer range. | The valid result has the exact two bytes and preserves the input including padding. Every invalid descriptor is rejected before any pixel read or device submission. |
| I2 | Encode the golden input as an opaque RGBA PNG fixture. Have the decoder return an image under `ok` or unit under `invalid`. Match `/ok`, transform and encode again. Corrupt the PNG or supply a descriptor with the wrong color or alpha convention. | Decoding the resulting PNG yields the golden grayscale pixels and dimensions. The corrupt file yields `invalid`, so `/ok` fails. Reject an incompatible handle descriptor before entering the device path. |
| I3 | On a mock device, upload the golden fixture, enqueue the half and gray operations, then explicitly read back. Repeat with a pending producer completion and a second consumer of the input. | At the logical transfer boundary the trace shows one 32-byte upload and one two-byte readback with no intervening materialization. Each consumer waits on its producer. Both consumers read the same original samples. The intermediate is an ordinary managed device resource. |
| I4 | Submit the half operation, then fail the first K arm and drop its pending result. In a separate trial retain a pending result, lose the device, and request readback. | In the first trial the second arm sees the original input. Unwind releases the wrapper while an in-flight lease holds the device resource. In the second trial readback reports a host error. In both cases the backend recycles storage only after completion or safe cancellation. |
| I5 | Evaluate a device-backed partial predicate `isBright` which suspends in the first choice arm. Resume with the original image, `FAILED`, and an execution error in separate trials. In a fourth trial cancel the request and deliver the completion late. Also try re-entry, a ticket from another instance, and replay of a consumed ticket. | The instance retains its continuation and live inputs until resume or cancellation. Success commits the first arm, `FAILED` selects the next arm, and an execution error propagates. Cancellation abandons the continuation and drops request leases once. Late completion can drain only its own remaining device lease. Re-entry and invalid tickets leave the active request unchanged. |
| I6 | Run the same reference transform on the actual accelerator. Measure both a resident pipeline and a control that reads back and reuploads the intermediate, including a run on a 3840-by-2160 input. | Output matches the CPU pixels. Record transfers, peak live device memory, and completion latency. For tightly packed storage, the larger control moves an extra 16,588,800 logical bytes. Report physical transfers and padding separately. Report the hardware test separately from mock CI when a device is unavailable. |

### 3. Substitute an implementation for a K relation

| Test | Exercise | Expected result |
| --- | --- | --- |
| P1 | Export `pick = .x` and call it through both its original and renamed imports. In `{ .a pick left, .b pick right }`, give `left` fields `{extra,x}` and `right` fields `{x,z}` with distinct layouts. Bind a provider for just the left closed contract. Also test that contract as an artifact entry, and exercise a different definition with the same contract. | Both specializations carry the original `pick` hash and their own closed contracts. Only the matching specialization reaches the slot at the root and in a nested call. The other specialization and the different definition run their own K bodies. Assert provenance after cloning and retyping. Repeat with caller inlining when available. |
| P2 | Try optional rows with the wrong target, capability, input layout, output layout, or calling convention. Separately submit a malformed registry row. | An incompatible optional row is ineligible and the compiled K body runs. Validation identifies the invalid field in malformed metadata. |
| P3 | Run the same hosted artifact with and without a provider for `onlyRed = /red` on `<{} red, {} blue>`, in a choice whose unconditional second arm returns a distinct tag. Test both possible inputs. In separate trials make the provider decline for blue and inject a provider error. | Red succeeds and accepted blue returns `FAILED`, which selects the next arm. `DECLINED` runs the K body exactly once and reaches the same second arm. Accepted calls do not rerun the body. A provider error reaches the embedding. Count provider invocations, accepted calls, declines, and K fallback calls on native and Wasm. |
| P4 | Exercise the proved `mul` guard on native and Wasm. Include `-2 × 4`, `2^-1022 × 1`, `2^1023 × 1`, and `2^700 × 2^300` as positive tests for the candidate guard. Check `-0 × 2`, `+∞ × +0`, raw NaN `0xfff8000000000001 × 2`, underflow, overflow, and a halfway case outside the guard. Call through `mul` and a renamed import, and check the independent `mul_float64` hash. | Compare exact result bits and the K flags tag to the K evaluator. Assert actual provider hits at both normal result bounds and on a negative product. Assert declines and exactly one K fallback outside the proved guard, including the two observed divergences detailed below. A row for `mul_float64` leaves `mul` unaffected. |
| P5 | Change the selected static provider version or guard revision and recompile. Exercise a guarded static call through an inlined caller where the optimizer supports it. | The build cache distinguishes those inputs. Inlining preserves the provider's domain check and K fallback unless an applicability proof eliminates the check. |
| P6 | Instantiate the same late-bound artifact with an empty registry and with a compatible provider. Remove the provider, open a third instance, and evaluate all three. Separately compile the same K source with a different optional-slot policy. | The first and third instances run the K body. The second still invokes its provider. All three share one compiled artifact. The changed policy selects a separate cache entry with the corresponding slot manifest. |
| P7 (proposed live slot) | Use a K projection that selects the left of two distinct live images. Run it with a provider that accepts, one that declines, and an empty registry. On acceptance the adapter returns a fresh lease on the left image. | All three runs return the same underlying left resource and perform zero pixel reads. Observe one accepted call or one execution of the K body as appropriate. Releasing the result leaves both caller-owned inputs usable. |

### 4. Verify existing callers

| Test | Exercise | Expected result |
| --- | --- | --- |
| C1 | With an empty registry, run `node tests/test-polymorphic-boundary.mjs`, `node tests/test-ieee-arithmetic.mjs`, and `node tests/test-uvm.mjs`. Exercise native and Wasm from their existing CLIs and from the web and terminal REPLs. | Existing ordinary K frames, successful calls, schema errors, failure statuses, and compiled closed and polymorphic entries behave as before. Artifacts without extension imports continue to load through the existing entry paths. |

### Required evidence

| Requirement | Acceptance tests |
| --- | --- |
| R1 | H1–H3, H6–H8 |
| R2 | H4–H6, C1 |
| R3 | I1–I4, I6 |
| R4 | H1, H5, H8–H9, I4–I5, P3 |
| R5 | P1–P4, P7 |
| R6 | P2–P3, P5–P6 |
| R7 | H1–H8, P1–P3, P6, and I3–I5 on both targets, plus C1 |
| R8 | I1–I6, P4 |

## Alternatives

| Approach | What it enables | Trade-off |
| --- | --- | --- |
| Encode every image as portable K bytes and call a service across a frame boundary | Existing tools, wire contracts, process isolation, and simple CPU conformance | Materializes or serializes values at each call and cannot by itself keep a chain of device resources resident. It remains useful for explicit import/export and reference tests. |
| Encode resource IDs as ordinary K integers or reuse the current opaque bit-string carrier for host references | Quick prototype compatible with a bit-oriented transport | Requires a side channel for type, lifetime, and session checks. Treating IDs as ordinary K data would expose representation and lets an ID leave its session accidentally. It would still encode and decode the internal carrier. |
| Extend the `UVal` tag width or replace the value ABI | A dedicated unboxed representation and room for new primitive kinds | Changes spans, immediates, the value ABI, and existing layout proofs. It increases the cost of a first implementation without evidence that boxed handle allocation dominates. |
| Keep `UVal` and add a managed heap kind | Reuses structural moves and ownership placement, supports host ownership, and represents both saved wire spans and foreign resources | One wrapper allocation per distinct referent entering the kernel. Layout analysis, release traversal, and the value entry need new checks and tests. |
| Hard-code faster implementations in target emitters using an alias or opcode | A short path to one instruction on one target | Alias-based dispatch can select a different K definition. A fixed intrinsic does not provide independently loadable providers, and a plain machine result may omit observable parts of the K contract. |
| Use only a runtime registry and indirect calls | One artifact can choose providers for its actual device and capability set | Even a fixed-target build pays dispatch through the late-bound ABI. The optimizer cannot inline a known verified provider through that boundary. |
| Use a typed registry with both direct lowering and optional runtime slots | The same semantic identity supports static instructions, external providers, and late binding with portable fallback | Requires preserving call identity through specialization, explicit build dependencies, and a loader that validates slot compatibility. |

## Selected design

Use one logical binding contract for the two kinds of calls. Each compiled slot declares
its argument and result representation. A closed-wire slot marshals frames. A typed
live-value entry can carry session references in a managed heap object. Required
foreign operations can also take and return entirely ordinary K data, as in the list
example. The binding identifies the ABI profile. The toolchain or host supplies
the corresponding adapter and checks its representation contract.

This keeps the existing `UVal` width and portable wire format, lets images stay
resident, and lets a verified implementation specialize a K-defined call without
changing what that call means. Start with late-bound slots so the reference path and
provider can be exercised on the same artifact. Add direct lowering for measured hot
calls once the same eligibility and equivalence checks are in place.

### Types, artifacts, and the data path

The following is the target design. The [implementation map](#implementation-map)
identifies the parts already available.

1. **Declaring a type and operation.** The external context describes the foreign
   operation, any nominal resource types, and its K relation contract. A resource
   family can have a versioned foreign ID such as `image.example/Image@1`. The
   compiler resolves canonical K references and emits typed call descriptors. The host
   supplies implementation and capability information for the target. A `resource` term in the context
   carries the versioned nominal ID.
2. **Type derivation.** Preserve the existing canonical graph for ordinary wire
   patterns. An internal live contract can also contain a nominal opaque leaf under the
   same product and variant structure. Unification of two opaque leaves requires the
   same type ID. A generic variable instantiated at an opaque leaf can carry or
   duplicate that value and can occur in recursive structure such as `Tree[Image]`. A
   repeated variable links compatible types and does not require two references to
   denote the same resource. A field projection or tag test on the enclosing structure
   is valid. Operations on the leaf require its registered contract. Wire patterns have
   their current grammar and carry ordinary wire data.
3. **Physical layout.** Keep the four low-bit tags of the 64-bit guest word. A
   refcounted heap wrapper carries a request lease and a local type index. A product
   or variant with a reachable live-only leaf uses structural representation. Packed
   kernels and the portable writer receive only wire-representable inputs. An explicit
   export, such as readback followed by encoding, turns an image into portable K data.
4. **Execution entries.** The opt-in native embedding links generated C into a host
   process with a versioned callback table. The opt-in Wasm embedding supplies a
   dispatch import and validates linear-memory argument blocks in its host shim. A
   hosted byte entry suffices for optional providers on closed wire contracts. Its
   dispatch adapter marshals closed call arguments using the slot input layout and
   validates returned frames against the slot output layout before exposing results.
   A separate live entry accepts checked live input and can return an owned host
   value, ordinary K failure, a suspension ticket, or an error. The session table issues opaque references with
   generations, and entries can own native pointers or device resources. Guest Wasm
   code works with tokens scoped to that table. Standalone byte entries and
   the native subprocess protocol can use ordinary k-wire framing. Explicit
   export of foreign data produces an ordinary portable k-wire result.
5. **Direct polymorphic adaptation.** Close visited product nodes in the
   [incoming envelope](PRODUCT_ENVELOPES.md) before binding the joint contract. Safe ingress scans the whole frame. Trusted ingress may defer locating an
   opaque span's end until the adapter needs it. Use the same direct fields, row data and tag
   recoding to assemble a live carrier. Fill opaque positions with managed wire-backed
   handles to the original spans. Compile the retained operations against this live
   layout, using the plan's checked opacity restrictions. The kernel returns live
   structure and handles. The adapter consumes those handles to restore output under the
   bound envelope. The framed carrier supplies an independent differential-test oracle
   for the direct path.

### What a live reference denotes

Consider a live call that returns its input image. The host will observe the same
image even though the reference used to pass it changes at each boundary.

| Where | Reference in the prototype | Who interprets it |
| --- | --- | --- |
| Inside compiled K | A `UVal` points to a guest wrapper containing a request lease and a type index. | The guest duplicates or drops the wrapper. Its final drop releases the lease. |
| Between the guest and the live adapter | The agreed layout determines which word represents an image. An input leaf carries a lease checked against the active request and nominal type. | The provider borrows the argument. Returning that image requires a fresh claimable lease per result occurrence. The adapter can acquire these leases on the same underlying resource. |
| In the embedding | A session owns durable references to resources. The native reference carries a session, slot, and generation. | The host validates the guest's result with its staged export indices, then publishes owned session references. An aborted request discards staged exports. |

The external context refers to K declarations by canonical name. Addresses, slot
numbers, lease words, export indices, and session references have meaning only in
their respective scopes. The host can change their representation without renaming a
relation. Portable interchange of an image requires an explicit export.
[Guest live encoding](../uvm/runtime/live-runtime.h) · [Host session](../uvm/runtime/live-session.c)

A pattern variable and a nominal resource type grant different operations. A generic
relation can carry, duplicate, discard, or return a value of an unknown type. Its
joint signature says which type variable each output belongs to. In the framed
carrier a token indexes spans saved for this call. In the direct carrier a lease
denotes a span in the adapter's retained source frame. The Wasm adapter checks that
the returned span belongs to that frame and currently rejects carriers with any
foreign imports. Sharing a wrapper representation with an image grants no operation
on the span's contents. Keep that restriction when adding optional live slots for
nominal resources. Opening generic spans to foreign providers would require a
separate contract for which values a provider may inspect, return, or retain.
[Direct span adapter](../uvm/live-polymorphic.mjs) · [Span restoration](../codecs/runtime/polymorphic-wire.mjs)

A packed guest span stores two 31-bit offsets. The uVM wire entry therefore
accepts frames of at most 268,435,455 bytes, including the header. This limit applies
where the implementation addresses frame bits. The size of a live image's backing
storage is governed by the provider's descriptor and device limits.
[Wire entry and span representation](../uvm/runtime/uvm_runtime.h)

### Shared resources in a product

Each field of a K product receives the same input. If the host represents
a counter at 5 by a handle, a product that increments it in one field and reads it in the other
must yield an updated counter at 6 and a reading of 5. Two increment fields each
yield 6. To obtain 7, compose the increments so the second receives the first result.
These statements hold whether the evaluator runs fields sequentially or overlaps
their work. Ordinary failure in a later field leaves the original 5 available to
an enclosing ordered choice. [K evaluation rules](SEMANTICS.md)

**A mutex alone cannot give a shared mutable cell these semantics.** It lets one
operation access the cell at a time, but the order of acquisition determines which
value a reader sees. A small Wasm live-provider probe started the counter at 5 and
ran the foreign callbacks serially. Updating the borrowed cell made a sibling read
6 when increment ran first and 5 when read ran first. After a failed product the
fallback read 6. Running the same destructive increment on a private copy made the
sibling, the caller, and the fallback all read 5. A second probe queued both fields
using two handles to one counter, then released both caller handles. Completing the
jobs in either order gave 6 and 5 for increment/read, and 6 and 6 for two increments.
The current borrow API entrusts this guarantee to the provider.
[Live session](../uvm/live-session.mjs)

| Access to the same logical input | Rule for the binding |
| --- | --- |
| Two readers | Share a stable version. If a host or device can overwrite the bytes, obtain a stable read lease or take a coherent snapshot when importing them. |
| A reader and a transform | The reader keeps the original version. Give the transform private output storage or use copy-on-write with the same observable result. |
| Two transforms | Both start from the original version. Each returns its own logical result. The provider may share storage wherever doing so preserves every observation. |
| A command that must alter the actual shared object | K returns a description of the command. The host executes it after selection. Two selected commands with conflicting effects need an explicit sequence or a specified merge rule before execution. Product field order supplies neither. |

In-place reuse is an optimization with a proof obligation. Before overwriting any
bytes, establish that no possible observer can still read the old contents. Account for
sibling fields, the caller, saved choice inputs, overlapping views under different
handles, external owners, and queued device work. A single guest reference proves
little about these other owners. A provider can enforce physical exclusion with locks
or fences and reuse storage after readers finish. If it cannot establish exclusive
reuse, it must preserve the old version, for example by copying. Lock contention
alone never causes a type error or ordinary K failure.

This rule needs no linear types in K. An operation whose purpose is to change shared
state, such as advancing a device's only read cursor, belongs at the host commit
boundary. Even a single-use handle could be consumed in a choice arm that later
fails. The host can coordinate
with other writers at commit, including checking an expected version when a command
depends on an earlier snapshot. A rejected commit has a host outcome of its own.

### Ownership and asynchronous calls

The wrapper has a normal uVM reference count. Its final drop releases its referent or
lease according to the heap-kind descriptor. A borrowed input frame is retained while
it backs a managed value. Each embedding tracks request-local external leases in a host
ledger outside the evaluation arena. Acquiring a lease records an entry before guest
code can use it. A normal drop consumes that entry. The host stages exports in the
request ledger, then commits the lease transfers and publishes the result after the
guest returns success and the host validates it. The result's structural data and
leases then belong to host-owned state before the arena resets. Before submitting device
work, the provider retains an independent owner for each resource the queue may still
use. Failing a branch can release the guest wrapper, and cancelling an activation can
invalidate its ticket. The queue releases its owners only on completion or confirmed
safe cancellation.
For imported buffers, the provider may adopt an immutable view while the owner
guarantees stable contents. It can also take a snapshot while external writers are
excluded or through a device-supported snapshot operation. If neither is possible,
the import cannot promise a stable K value.

Host calls use one ownership convention. Arguments are borrowed for the duration of the
call. A provider that holds a resource beyond return takes an explicit lease. A success
transfers one owned result back to uVM. Failure returns no result. The caller drops its
argument slots according to the usual last-use rules. Drop dispatch checks the new heap
kind before traversing algebraic children. Constructing, unwinding, serializing, and
tearing down a live result follow the same ownership contract.

These are outcomes of the **K-facing adapter**. Foreign functions keep their own return
convention. The current live API also exposes `FAILED` directly to hosts, as in I5.
Under the proposed context a definition must return every expected alternative as
an `OK(value)`. A tag such as `unsuccessful` travels inside that value.

| Outcome | Meaning | Evaluator action |
| --- | --- | --- |
| `OK(value)` | An owned, contract-checked result, possibly a live image with a readiness token | Continue evaluation. A consumer observes readiness before reading pixels. |
| `FAILED` | An accepted substitute reproduces ordinary failure of its K body | Run the K failure continuation. In a choice this exposes the original input to the next arm. |
| `DECLINED` | An optional provider declines before submitting work or producing visible effects | Enter the corresponding compiled K body on the original argument. |
| `WAIT(ticket)` | The evaluator needs a reply from work already submitted | Suspend the activation. Validate the eventual reply as for a synchronous call. |
| `HOST_ERROR` | A classified boundary or execution error, such as an invalid handle, bad provider result, or device loss | Report the error category to the embedding and unwind. |

An enqueue-only image transform whose ordinary success is decided before submission can
immediately return a pending image. A predicate whose result is needed for ordered
choice uses `WAIT` and cannot commit an arm until the answer is known. A portable frame
waits for the data it exports. If the embedding receives a live image, its readiness and
any later error stay with the result. Display and file writes take place through host
actions after the caller selects a result.

The synchronous embedding owns its instance context and permits one active request per
instance. Recoverable boundary, provider, and runtime errors take an explicit status
path through the native and Wasm live entries. They run normal error cleanup and release
the remaining request leases before returning control to the host. A raw Wasm trap
poisons the instance. The host detaches its request and drains the remaining ledger
entries exactly once without calling back into the guest. Exported leases and in-flight
leases retain their separate owners. An unrecoverable native process fault is outside
the in-process recovery contract.

Suspension adds a waiting state and a host-owned ticket associated with an instance,
request, and generation. A slot must declare suspension and be compiled for `WAIT`.
A synchronous slot treats that outcome as a host contract error. Every procedure that
can suspend, including transitive callers that must resume, uses the explicit
continuation path. Compilation rejects a suspending call edge if its continuation
would remain on the native C or Wasm stack. The embedding awaits or polls outside
the guest call and resumes the same activation once with a
validated outcome. The active arena cannot be reset or re-entered before the request
returns or aborts. Cancellation invalidates the ticket before releasing request leases.
A duplicate, late, or cross-instance completion cannot resume or release any activation.
A late device event can still settle its own submission and release its provider lease.

### Registry and compiler integration

The [live compiler](../uvm/live-lower.mjs) takes required calls from its
`imports` option. Each slot records the operation ID, input and output
layouts, and whether the call may suspend.

Under the proposed binding context, the compiler also records the
**derived canonical K relation name** for a required call. The adapter
selects a provider by the foreign operation's pinned identity and
specialized signature. Several K relations can therefore share a provider.
For an optional substitute, the registry uses the **original canonical K
relation name** and the **specialized input/output contract**.

Both kinds of registry entry specify an ABI version, target requirements,
ownership convention, implementation identity and version, and entry
symbol or host callback. Optional provider entries also
specify a pure applicability guard or an unconditional domain. Resolve exact signatures
and capabilities at bind time. The provider implementation is trusted code supplied by
the embedding. The registry's validation checks compatibility. Differential tests and
proofs supply evidence about correctness.

For example, a dimensions provider borrows a checked image and returns an owned
product containing its width and height. The IEEE multiplication slot above takes a
closed operand frame and returns an owned result bundle. The Wasm provider requires
binary64 multiplication and applies the exact-normal guard. A loader can report source
aliases in diagnostics. Binding uses the canonical references recorded in the context.

The experimental wire registry can try several providers in sequence.
Each binding in the proposed context names exactly one provider. If an
optional provider declines, the compiled K body runs on the original input.
A required provider cannot decline. A required foreign call must resolve
to its implementation at the declared binding time. Bind an immutable registry snapshot to each artifact instance, so an
update goes through a new instantiation or build and cannot change a running activation.
Returning an incompatible owned result is a host contract error and the rejected value
must be released.

For every valid input $x$ admitted by a provider guard $G$, a provider for hash $h$ must
satisfy $P_h(x) \simeq F_h(x)$, where $F_h$ is the original K relation under the same
binding. This equality covers the selected output envelope, all observable fields, and
ordinary failure. A substitute must preserve observable effects and evaluation order.
Initially, register only pure substitutes. First exercise registration and fallback
with the finite `onlyRed` fixture. Test multiplication against the exact K relation
identified in the canonical reference table above. Two observed examples show why using the hardware result for
all operands would change that relation's behavior.

| Inputs | Current K result bits and flags | Host binary64 result bits |
| --- | --- | --- |
| `2^-1022 × 0.5` | `0x0000000000000000`, `none` | `0x0008000000000000` |
| `Number.MAX_VALUE × 2` | `0x000fffffffffffff`, `none` | `0x7ff0000000000000` |

The initial candidate guard admits two finite nonzero normal powers of two. Both
binary64 biased exponents $E_x$ and $E_y$ must be in $[1,2046]$, both fraction fields
must be zero, and $1 \le E_x + E_y - 1023 \le 2046$ must hold using widened signed
arithmetic. The expected bundle on this domain has the XOR of the input signs, biased
exponent $E_x + E_y - 1023$, a zero fraction, and `none` flags. Before enabling the
provider, establish that the current K body yields this bundle throughout the domain
and that native binary64 multiplication and Wasm `f64.mul` yield the same result bits
under the build's numeric settings. The proof or reference validation must cover the
K significand product, exponent arithmetic, rounding, and flags. A bit-vector proof
can separate the fixed significand calculation from exponent and sign arithmetic.
Include both result exponent bounds and an admitted sum above the 11-bit exponent
field's range in differential fixtures, for example `2^700 × 2^300`. Use
`(1 + 2^-52) × 1.5` as an excluded halfway case.

#### Equivalence on the exact-normal domain

The following argument is for `float64_mul` with canonical hash
`@BMicaFUgqZLmiuc655ANQXqQpQ9zdHV9ZEcCuEqZmb2Y`, exported as `mul`. It uses the
[K multiplication definition](../Examples/ieee-arithmetics.k#L6998).

1. The guard excludes zeros, subnormals, infinities, and NaNs. The special
   cases in `float64_mul` fail and the finite arm runs. `xor_sign` computes the
   product sign. Both calls to `sig56_from_float64` take the normal path,
   setting the leading bit (`00`, weight $2^{55}$) and setting the remaining
   bits (`01`..`55`) to zero.
2. In `sig56_mul_unsigned`, the addend starts at the zero-extended first
   significand and shifts left once per bit of the second (from LSB `55` up to
   MSB `00`). The accumulator starts at zero. All selects before the leading
   bit keep it zero. The final select adds $2^{55} \ll 55 = 2^{110}$, which
   fits the 112-bit accumulator. The top bit (`000`, weight $2^{111}$) is zero,
   so the normalization mux selects `sig56_from_sig112_shift55` and the
   unchanged preliminary exponent. That shift maps weight $2^{110}$ (`001`) to
   weight $2^{55}$ (`00`). Every low bit involved in sticky, guard, and round
   (`53`..`55`) is zero.
3. Each `full_adder` implements the single-bit sum and carry of the two
   operands plus the incoming carry. The 11-bit chain in `exp11_add_cin`
   therefore computes addition modulo 2048 when projected to `.sum`.
   `exp11_sub_sum` inverts the second operand and adds one, which implements
   subtraction modulo 2048. The preliminary exponent is thus
   $(E_x + E_y - 1023) \bmod 2048$, even when the first addition loses a
   carry. The guard places the mathematical difference between 1 and 2046,
   so its residue is the required biased exponent.
4. In `round_sig56` the guard, round, and sticky bits make both increment
   and inexact zero. The speculative addition of the unit in the last
   place computes $2^{55} + 8$, so its carry is also zero. The rounding
   muxes retain the significand and exponent, and `frac52_from_sig56`
   extracts a zero fraction. The exponent is neither all ones nor zero.
   Overflow, underflow, and inexact are all zero and `flags_mul_from_bits`
   selects `none`.

The mathematical product of the two signed powers of two is an exactly
representable normal binary64 value with those fields. It is independent of
the rounding direction on a native target with IEEE binary64 `double` and
IEEE multiplication. Wasm `f64.mul` also returns the exact representable
product. A provider on this domain returns that value and the single `none`
flag, using the registered closed bundle layout.
[WebAssembly multiplication](https://webassembly.github.io/spec/core/exec/numerics.html#op-fmul)

The [guarded multiplication experiment](../harness/experiments/uvm-guarded-ieee.mjs)
verifies the four admitted inputs and six guard misses in P4 on native and
Wasm. It compares the exact output frame against the K evaluator and against
the same artifact with an empty registry. Both integrations record one
accepted call on a hit or one K fallback on a miss. The separate
`mul_float64` hash does not match the `mul` slot.

Appendix D of the [uVM paper](../paper/uvm.pdf) reports the median of five
batches of 32 admitted calls on each target. Each request evaluates one `mul`.
The empty registry uses the same compiled module and includes dispatch and
fallback. It does not measure a build compiled without provider slots.

The wire order of `float64[]` is `0_sign`, `1_exp11` (bits `00` through `10`),
then `2_fraction` (bits `00` through `51`). The native binding reads and
writes contiguous 64-bit words at their bit offsets. The Wasm binding
decodes and encodes the frame in JavaScript and calls `f64.mul` in a
separate Wasm module.

A separate exploratory comparison on ARM64 with Node.js 22.23.4 measured scalar
calls on the guard's admitted inputs. The medians were 1.16 µs through native
late binding and 0.71 µs through an experimental fixed-target path. On Wasm they
were 2,624 µs and 4.81 µs respectively. Ordinary compiled K took 1,308 µs on
native and 2,479 µs on Wasm in that comparison. The fixed-target probe inserted
the guarded kernel into generated code. It establishes the cost of these particular
paths and leaves a general static linker as proposed work.

Standards conformance of the K library is a separate question. A semantic correction
changes the canonical hash and requires fresh provider validation. Any later guard
expansion must account for the full result bundle. For example, an expansion to NaNs
must reproduce the K policy even on targets that permit multiple arithmetic NaN
encodings. [WebAssembly numeric rules](https://webassembly.github.io/spec/core/exec/numerics.html#nan-propagation)

For a chain of multiplications the current registry makes a separate
decision at each call. Even if both calls in `(a × b) × c` are accepted,
the intermediate value returns to the guest and is packed into the next
argument frame. Section 7 of the paper proposes inlining a guarded operation
on machine words at build time. Each operand pair would still have its
own fallback. The compiler would have to preserve the order of rounding,
observable flags and failure behavior.

#### How the compiler preserves calls

[Wire compilation](../uvm/compile-c.mjs) accepts an explicit
`wireProviderHashes` policy. With a nonempty policy the lowerer preserves
call order. When slots match, simplification protects their procedures
from inlining, disables transformations that could eliminate or move a
call, and retains the slots whose procedures remain in the module.
That path bypasses the normal kernel fusion and table pipeline. Its
overhead can therefore extend beyond the call itself.

The [Wasm compiler](../uvm/index.mjs) keys hosted artifacts by generated
C source, normalized policy, slot manifest, linker flags, and optimization
level. A provider is selected at instantiation. Changing the available
rows can change dispatch while the module bytes stay the same. The
native embedding links generated C and builds a registry per instance.
The standalone native runner accepts ordinary byte frames.

[Live calls](../uvm/live-lower.mjs) use required imports. The compiler
checks structural layouts and records suspension points. A host call
can affect which continuation owns a lease. Any future pass that moves
or fuses such a call must preserve strict products, branch priority,
and cleanup on every exit.

For direct static selection, include the provider, guard revision,
target features, dependencies and access assumptions in the build
identity. Keep the guard and fallback unless the compiler establishes
the guard for every input that reaches the call.

The [continuation theorem](../formal/UVM.lean) treats a call's outcomes
abstractly. The new obligations are to establish provider equivalence on its registered
domain, preserve outcomes across host suspension and resumption, and preserve resources
across evaluation and queue lifetimes. Successful differential tests establish the
checked cases. They support, but cannot replace, the general equivalence argument for an
unconditional compiler substitution.

### Accelerator boundary

The [CPU provider](../uvm/cpu-images.mjs) snapshots a checked pixel buffer
and allocates fresh results. A device provider must additionally track
access permissions, device context, the retained resource and readiness
dependencies. Check `stride >= rowBytes` and
`offset + (height - 1) * stride + rowBytes <= capacity` for each linear plane using
checked arithmetic and positive dimensions. A tiled or imported device resource needs
the provider's own layout validation. Plan image operations to keep compatible
intermediates on the device. Submission retains input and output resources before
returning a token. Work on another queue or provider needs an explicit dependency or
copy. For example, a WebGPU provider can use
[device queue completion and buffer mapping](https://www.w3.org/TR/webgpu/). A native
producer may use
[DMA-BUF pixel buffer exchange](https://docs.kernel.org/userspace-api/dma-buf-alloc-exchange.html)
and [fences](https://docs.kernel.org/driver-api/dma-buf.html) if the devices agree on
format, layout, access, and synchronization. Residency and copy counts must be observed
at the provider boundary for each backend.

A 3840-by-2160 exploratory WebGPU run checked the output bytes and both arms of
ordered choice on the SwiftShader software adapter. Median completion times over
five runs were 74.0 ms for a single host pipeline, 78.4 ms for K coordinating live
handles, and 85.0 ms when the intermediate was read back and uploaded again. The
last path moved an extra 16,588,800 logical bytes. Both resident paths avoided that
transfer. A physical GPU run is still needed to quantify hardware performance.

## Implementation plan

Start with the [representation experiment](../harness/experiments/handles/README.md).
Check the same projections under a packed scalar ABI and the current
structural ABI. Reject a representation that cannot expose a required
field. Measure transfer volume, conversion time and lifetime management
separately before selecting a default.

Integrate the [context pattern and identity vectors](../foreign/README.md) into
the compiler. Exercise one required call and one optional substitute
through static linking and runtime binding. The [context acceptance
tests](#prototype-status-and-acceptance) specify the observable results.

Use P7 as the first experiment for an optional live slot. It exercises the K fallback,
binding by canonical name, ownership, and equivalent results with two distinguishable
resources. It needs neither GPU hardware nor access to a generic span's contents.

### Evidence and remaining work

The case identifiers above describe the target contract. The checks
below exercise specific parts of it. Passing a suite does not imply
that every proposed case in its group is implemented.

| Area | Evidence | Remaining work |
| --- | --- | --- |
| Representations | [Selection over spans and resources, compiled calls and explicit conversion](../harness/experiments/handles/README.md) | Resolve representation contracts per specialization and check every required observation. |
| Binding context | [K pattern and fixtures](../foreign/README.md#conformance-fixtures), [reference tests](../tests/test-foreign-context.mjs) | Resolve context files in the compiler and loader. |
| Provider protocols | [Lean model](SEMANTICS.md#provider-protocols) and [finite scheduling checks](../harness/experiments/synchronization/README.md#provider-protocols) | Connect protocol declarations to bindings and enforce admission and settlement during execution. |
| Wire dispatch (P1–P6) | [Registry and generated calls](../tests/test-uvm-wire-providers.mjs), [guarded multiply](../harness/experiments/uvm-guarded-ieee.mjs) | Compile direct substitutions with build identity checks, including P5. |
| Live values (H1–H8) | [Session ownership](../tests/test-uvm-live-session.mjs), [live imports](../tests/test-uvm-live.mjs), [direct Wasm adapter](../tests/test-uvm-live-polymorphic.mjs) | Direct native span adaptation and optional nominal live dispatch (P7). |
| CPU reference (I1–I2) | [Image transforms and PNG round trip](../tests/test-uvm-cpu-images.mjs) | Exercise the same operations through the proposed context. |
| Asynchronous work (I3–I6) | [Mock queue](../tests/test-uvm-live-device.mjs) and the SwiftShader experiment above | Verify pixels, residency, transfers and elapsed time on a physical device (I6). |
| Ordinary callers (C1) | [Framed boundaries](../tests/test-polymorphic-boundary.mjs), [arithmetic](../tests/test-ieee-arithmetic.mjs), [uVM](../tests/test-uvm.mjs) | Keep these checks when adding context processing. |

Follow the [test guide](../tests/README.md) for suite registration,
backend and installed-package checks.
