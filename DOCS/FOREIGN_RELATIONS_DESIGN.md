# Foreign relations and accelerated K implementations

## Requirements

This design develops both foreign-interface proposals in the
[uVM paper](../paper/uvm.tex). A foreign relation can operate on a host-owned resource
such as an image. An implementation registered by hash can accelerate a relation that
already has a K body. Both use a typed call boundary in uVM. The K body of a hash-bound
relation remains its reference semantics and portable execution path.

| ID | Requirement |
| --- | --- |
| R1 | Represent a host resource as a typed live value. K can carry, select, duplicate, and discard it inside products, variants, and recursive structures. Host imports establish the resource's nominal type, ownership, and session. |
| R2 | Preserve the current portable k-wire ABI. The host can export a foreign object through an explicit conversion to K data. The polymorphic adapter can pass wire-backed opaque values directly when the target supports a live entry point. Its schema binding, presence tests, tag recoding, and output restoration retain their current semantics. |
| R3 | Keep decoded images resident through consecutive accelerator operations. Check pixel format, extent, layout, access, and device compatibility at imports and operations. Preserve the resources and ordering dependencies of in-flight work independently of the K reference count. |
| R4 | Preserve K's strict composition and ordered choice. Ordinary relation failure permits another alternative. Provider unavailability, invalid input at the embedding boundary, and device faults have distinct host outcomes. Pure speculative work can be discarded. Externally visible effects require an explicit host action after a result is selected. |
| R5 | Load alternative implementations by canonical relation hash and match the specialized input and output contracts, backend capabilities, and ABI. Every eligible provider preserves the reference result or ordinary failure on its declared domain. A missing or inapplicable optional provider selects the compiled K body. |
| R6 | Support compiler selection and runtime binding. A fixed-target build can specialize an eligible call to an instruction or linked routine. A portable artifact can carry optional dispatch slots and a compiled fallback. Compiled artifacts depend on the compile-time policy and static bindings. Each instance has its own snapshot of late bindings. |
| R7 | Provide the same logical contract for embedded native and WebAssembly entry points. Define the representation of host resource references, cleanup, and suspension for each target. Source, object, CLI, and REPL paths using only existing K data continue to work without a registry. |
| R8 | Establish correctness with a CPU oracle and deterministic mock devices. Check bytes, envelopes, failure, and ownership before measuring acceleration. Measure through completion and account for data movement and representation conversion separately from computation. |

The first implementation covers immutable image views, fresh image results, typed pure
operations, and guarded substitutes for K-defined relations. Arbitrary effects within K
choice, in-place writes through aliased handles, portable serialization of host
references, and a public source declaration syntax can be developed separately. The
compiler still needs scoped declarations for foreign types and relations. The first
implementation supplies them through a host-loaded manifest.

### Starting point

- The existing adapter in [`objects/polymorphic.mjs`](../objects/polymorphic.mjs) and
  [`codecs/runtime/polymorphic-wire.mjs`](../codecs/runtime/polymorphic-wire.mjs) binds
  a joint input/output contract, scans and records opaque payload spans, and emits a
  closed carrier frame. The native and Wasm wrappers restore the result after
  evaluation. Carrier handles in this path are encoded identifiers. A borrowed span in
  uVM's value word refers to the frame the kernel is evaluating.
- [`uvm/compile-c.mjs`](../uvm/compile-c.mjs) lowers through concrete kTVM and emits
  C11. [`uvm/runtime/uvm_runtime.h`](../uvm/runtime/uvm_runtime.h) uses four low-bit
  tags in its 64-bit `UVal`. Heap and packed objects are reference-counted. The current
  wire entry resets its request arena through `uvm_prepare`. The
  [Wasm wrapper](../uvm/wasm.mjs) calls the byte-oriented entry and instantiates the
  module without host call imports. The [native wrapper](../uvm/index.mjs) runs a
  persistent byte-frame subprocess. The generated runtime exits on a native
  `uvm_trap` and traps without unwinding on Wasm.
- [`export.mjs`](../export.mjs) assigns canonical relation hashes. Libraries resolve
  aliases and internal references to those hashes. [Relation specialization](../kir.mjs)
  can give clones local names such as `pick$1` and `pick$2`. The [concrete lowerer](../ktvm/lower-kir.mjs)
  can resolve a reference to such a local name. Provider binding therefore needs
  explicit provenance from before those transformations. The [generated entry](../uvm/codegen-c.mjs)
  also needs a dispatch point because it currently calls the compiled entry directly.
- [`Examples/ieee-arithmetics.k`](../Examples/ieee-arithmetics.k) exports `mul` as an
  alias of `float64_mul`. It returns `{result, flags}`. `mul_float64` projects the
  result and has a separate hash. The [reference evaluator](../run.mjs) and
  [semantics guide](SEMANTICS.md) define the distinctions between successful evaluation,
  ordinary K failure, and boundary errors used below.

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
| H5 | Call `< .x \|found, {} \|missing >` with a valid open input listing only `y`, then with an incompatible closed input listing only `y`. Try a malformed wire payload in an ignored field. | The open input returns `missing`. The closed input fails schema binding. The malformed payload is rejected before evaluation on either adapter path. |
| H6 | Return an image in a live result and retain it through a second call. Then try to serialize a result containing the image directly and with its explicit CPU export. | The live handle survives request arena reset through its host lease. Serialization of the live-only result is rejected before it emits a frame. Explicit export returns an ordinary portable K value. |
| H7 | Bind a synchronous `dimensions` import to a mock `Image` of size 4 by 2. Route that image through a compiled product and call the import. Also instantiate with a missing or incompatible required binding. | Native and Wasm return `{width: 4, height: 2}` and release the routed reference. Unresolved required calls fail instantiation. The fixture needs only a typed token and a deterministic host callback. |
| H8 | Retain a request-local image, stage a result for export, and separately keep an image exported by an earlier call. Inject a recoverable native runtime error. In Wasm, inject the corresponding recoverable error, then a raw guest trap in a fresh trial. | A recoverable error returns to the embedding and permits a later clean call. The embedding discards a trapped Wasm instance. Each request-local lease is released exactly once, the staged result is discarded, and the previously exported lease remains valid in the host session. |

Reuse the existing framed mirror and open-union fixtures for H4.
[Polymorphic boundary tests](../tests/test-polymorphic-boundary.mjs)

### 2. Process a device-resident image

The golden fixture is an opaque 4-by-2 `RGBA8` pixel map with rows
`[black, red, red, red]` and `[green, blue, red, red]`. Every primary sample is 255 and
alpha is 255. Its byte offset is 4, its stride is 20, and its buffer length is 40. The
final row ends at byte 40. Fill padding with distinguishable sentinel bytes. The
[paper's reference transform](../paper/uvm.tex) halves both axes with a 2-by-2 integer
box filter using `(sum + 2) >> 2` per channel. It then computes gray using
`(54R + 183G + 19B + 128) >> 8`. The left block averages to `(64,64,64)`. The right
block stays red. The 2-by-1 `Gray8` result is `[0x40, 0x36]`.

| Test | Exercise | Expected result |
| --- | --- | --- |
| I1 | Run the golden fixture through a CPU provider. Repeat with length 39, stride 15, zero width, and dimensions whose computed bounds overflow the importer's integer range. | The valid result has the exact two bytes and preserves the input including padding. Every invalid descriptor is rejected before any pixel read or device submission. |
| I2 | Encode the golden input as an opaque RGBA PNG fixture. Decode, transform, and encode it again. Corrupt the PNG's image data or supply a descriptor with the wrong color or alpha convention. | Decoding the resulting PNG yields the golden grayscale pixels and dimensions. The invalid file gives declared K failure. A mismatched handle descriptor fails the operation's applicability check before it enters the device path. |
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
| R4 | H1, H5, H8, I4–I5, P3 |
| R5 | P1–P4 |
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

Use a managed heap kind and a **typed live-value entry**, with **one host registry for
two kinds of calls**. A required foreign import names an operation on live resources. An
optional substitution names an existing K relation by hash. Both use the same slot
manifest and outcome protocol. Each slot declares its argument ABI. A closed-wire slot
marshals frames, and a live slot can pass session references.

This keeps the existing `UVal` width and portable wire format, lets images stay
resident, and lets a verified implementation specialize a K-defined call without
changing what that call means. Start with late-bound slots so the reference path and
provider can be exercised on the same artifact. Add direct lowering for measured hot
calls once the same eligibility and equivalence checks are in place.

### Types, artifacts, and the data path

1. **Declaring a type and operation.** A host-loaded manifest supplies a versioned,
   namespace-qualified ID for each opaque leaf, such as `image.example/Image@1`. It also
   declares typed operator signatures, such as
   `dimensions : Image -> {width: Nat, height: Nat}` and `half : Image -> Image`. The
   manifest imports names through normal scope resolution. Its declarations enter the
   compiler as foreign symbols with typed contracts, without using a synthetic K
   definition as a placeholder. A host binding supplies implementation and capability
   information separately from the portable declarations.
2. **Type derivation.** Preserve the existing canonical graph for ordinary wire
   patterns. An internal live contract can also contain a nominal opaque leaf under the
   same product and variant structure. Unification of two opaque leaves requires the
   same type ID. A generic variable instantiated at an opaque leaf can carry or
   duplicate that value and can occur in recursive structure such as `Tree[Image]`. A
   repeated variable links compatible types and does not require two references to
   denote the same resource. A field projection or tag test on the enclosing structure
   is valid. Operations on the leaf require its registered contract. Wire patterns have
   their current grammar and carry ordinary wire data.
3. **Physical layout.** Keep the four low-bit tags of the 64-bit word. Use an explicit
   heap-object discriminator, distinct from ordinary tags and fused constructors, for a
   handle wrapper. A wire-backed handle retains its source frame, source schema node,
   and bounds. A foreign handle retains a reference to a session entry and a type
   descriptor. Values with a reachable live-only leaf use structural representation
   through the whole containing product or variant. Packed kernels and the portable
   writer receive only wire-representable inputs. A foreign image has a host export
   relation such as readback followed by encode. It does not acquire a generic implicit
   bit representation.
4. **Execution entries.** The opt-in native embedding links generated C into a host
   process with a versioned callback table. The opt-in Wasm embedding supplies a
   dispatch import and validates linear-memory argument blocks in its host shim. A
   hosted byte entry suffices for optional providers on closed wire contracts. Its
   dispatch adapter marshals closed call arguments using the slot input layout and
   validates returned frames against the slot output layout before exposing results.
   A separate live entry accepts checked live input and returns an owned host value,
   ordinary K failure, or a host error. The session table issues opaque references with
   generations, and entries can own native pointers or device resources. Guest Wasm
   code works with tokens scoped to that table. Existing standalone byte entries and
   the native subprocess protocol keep their current signatures and framing. Explicit
   export of foreign data produces an ordinary portable k-wire result.
5. **Direct polymorphic adaptation.** Bind the arriving envelope with the existing joint
   contract and scan the whole frame. Use the same presence masks, row data, and tag
   recoding to assemble a live carrier. Fill opaque positions with managed wire-backed
   handles to the original spans. Compile the retained operations against this live
   layout, using the plan's checked opacity restrictions. The kernel returns live
   structure and handles. The adapter consumes those handles to restore output under the
   bound envelope. The original framed carrier remains a compatibility path and an
   independent differential-test oracle while the direct path is introduced.

### Ownership and asynchronous calls

The wrapper has a normal uVM reference count. Its final drop releases its referent or
lease according to the heap-kind descriptor. A borrowed input frame is retained while
it backs a managed value. Each embedding tracks request-local external leases in a host
ledger outside the evaluation arena. Acquiring a lease records an entry before guest
code can use it. A normal drop consumes that entry. The host stages exports in the
request ledger, then commits the lease transfers and publishes the result after the
guest returns success and the host validates it. The result's structural data and
leases then belong to host-owned state before the arena resets. The provider holds
independent leases for submitted work until it confirms completion or safe cancellation.
A failing branch can release its wrapper while device work continues.
For imported buffers, the provider adopts an immutable view only when the owner
promises stable storage and the required access or fence can be acquired. Otherwise it
copies to stable storage.

Host calls use one ownership convention. Arguments are borrowed for the duration of the
call. A provider that holds a resource beyond return takes an explicit lease. A success
transfers one owned result back to uVM. Failure returns no result. The caller drops its
argument slots according to the usual last-use rules. Drop dispatch checks the new heap
kind before traversing algebraic children. Constructing, unwinding, serializing, and
tearing down a live result follow the same ownership contract.

Keep call outcomes distinct at the ABI boundary.

| Outcome | Meaning | Evaluator action |
| --- | --- | --- |
| `OK(value)` | An owned, contract-checked result, possibly a live image with a readiness token | Continue evaluation. A consumer observes readiness before reading pixels. |
| `FAILED` | Ordinary failure within the declared relation contract | Run the K failure continuation. In a choice this exposes the original input to the next arm. |
| `DECLINED` | An optional slot is unbound or its eligible providers decline the call | Enter the corresponding compiled K body. Each provider declines before submitting work or acquiring effects visible to the program. |
| `WAIT(ticket)` | The evaluator needs a K result or a failure decision from work already submitted | Suspend the activation. Resume it once with checked success, ordinary failure, or host error. |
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

Use two keys in a versioned host registry. A required foreign call uses the qualified
operation ID and its canonical live signature. An optional provider uses the **original
canonical relation hash** and the **closed specialized input/output contract**. Both
entries name an ABI version, target requirements, ownership convention, implementation
identity and version, and entry symbol or host callback. Optional provider entries also
specify a pure applicability guard or an unconditional domain. Resolve exact signatures
and capabilities at bind time. The provider implementation is trusted code supplied by
the embedding. The registry's validation checks compatibility. Differential tests and
proofs supply evidence about correctness.

Two representative rows are shown below. The loader obtains `h_mul` by resolving `mul`
in the chosen K library. The contracts in a manifest are canonical layouts. This example
uses aliases for readability.

| Row | Key and contract | Binding |
| --- | --- | --- |
| Required import | `image.example/dimensions@1`, `Image -> {width: Nat, height: Nat}` | `image-host@1`, entry `dimensions`, value ABI v1, borrow one `Image` and return an owned product. Requires the image host binding. |
| Optional provider | `h_mul`, `{x: float64[], y: float64[]} -> mul_result[]` | Candidate `wasm-binary64@1`, entry `multiplyExact`, closed-wire dispatch ABI v1, borrowed input and owned bundle result. Requires Wasm binary64 multiplication and a verified exact-normal guard. |

For multiple eligible optional providers, the application supplies a deterministic order
as part of the registry. A decline tries the next eligible entry, then the compiled K
body. Required foreign calls have a single bound implementation or an explicitly
supplied policy that resolves it during loading. A missing required import fails
instantiation. Bind an immutable registry snapshot to each artifact instance, so an
update goes through a new instantiation or build and cannot change a running activation.
Returning an incompatible owned result is a host contract error and the rejected value
must be released.

For every valid input $x$ admitted by a provider guard $G$, a provider for hash $h$ must
satisfy $P_h(x) \simeq F_h(x)$, where $F_h$ is the original K relation under the same
binding. This equality covers the selected output envelope, all observable fields, and
ordinary failure. A substitute must preserve observable effects and evaluation order.
Initially, register only pure substitutes. First exercise registration and fallback
with the finite `onlyRed` fixture. Test multiplication against the exact K relation
identified by `h_mul`. Two observed examples show why using the hardware result for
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

On ARM64 with Node.js 22.23.4, a run measured the median of five
batches of 32 admitted calls. The native build used `-O2` and the Wasm build
used the bundled toolchain with `-O3`.

| Target | Late-bound provider per call | K fallback per call |
| --- | ---: | ---: |
| Native | 1.06 µs | 3.99 ms |
| Wasm | 2.02 ms | 6.76 ms |

These are end-to-end timings for the closed entry. Because `float64[]` orders
`0_sign`, `1_exp11` (`00`..`10`), and `2_fraction` (`00`..`51`) alphabetically
in IEEE-754 MSB-to-LSB bit order, the native binding loads and stores the
64-bit IEEE words directly on the frame without per-bit scatter/gather tables.
The Wasm host binding includes K value decoding and encoding in JavaScript,
alongside the `f64.mul` kernel in a separate Wasm module. Fixed-target lowering
avoids that host round trip.

Standards conformance of the K library is a separate question. A semantic correction
changes the canonical hash and requires fresh provider validation. Any later guard
expansion must account for the full result bundle. For example, an expansion to NaNs
must reproduce the K policy even on targets that permit multiple arithmetic NaN
encodings. [WebAssembly numeric rules](https://webassembly.github.io/spec/core/exec/numerics.html#nan-propagation)

The implementation will use the following lowering boundaries.

1. Resolve an optional call's canonical source hash before relation specialization and
   carry it as compiler provenance through cloning, retyping, and lowering. Local
   relation keys continue to identify compiled bodies. Keep provenance separate from
   aliases and from the independently derived closed input and output layouts of each
   call. Treat a selected substitution site as a dispatch boundary and preserve it
   when the caller is inlined or fused. Emit the normal specialized body for fallback.
   Route both the top-level artifact entry and internal calls through the matching
   slot when the compile policy selects them.
2. For late binding, write a versioned slot manifest into the artifact. A slot records
   the required import or optional substitution, original identity, specialized
   contract, ABI version, and target requirements. Compile policy can declare slots
   for selected hashes before any provider is available. A hosted artifact has a
   dispatch shim even with an empty registry. The shim reports an unbound optional
   slot as `DECLINED`, and the generated code calls its compiled K fallback. Include
   the slot policy and emitted slot contracts in the artifact cache key. Start with
   optional slots and closed wire contracts, carrying dispatch metadata through the
   wire lowering into uVM code generation.
3. Add a uVM-private typed live lowering path at the KIR boundary, before
   `compileObjectToKTVM` requires a concrete k-wire schema. Keep the concrete kTVM
   path for wire-only artifacts and for validated wire-only regions of a live program.
   Use explicit bridges between representations at their boundaries. A required foreign
   call carries its qualified symbol and live contract. The live validator tracks
   channels and temporaries that may contain opaque leaves and guards the use of
   packed operations. Treat a host call and any suspension as boundaries for moving
   or fusing operations. Strict product and ordered-choice continuations determine
   when a host call executes and which owners it releases.
4. For a fixed-target build, a compatible provider can emit a direct call or
   instruction. Keep the candidate's guard and compiled fallback unless call-site
   analysis establishes the guard on every admitted input. Key the compiled artifact
   by the compile policy and slot contracts, ABI and target capabilities, and any
   static provider identity, implementation version and guard revision. Bind runtime
   providers in the instance's immutable registry snapshot. That snapshot can vary
   independently of the compiled-artifact cache key.

The [existing continuation theorem](../formal/UVM.lean) treats a call's outcomes
abstractly. The new obligations are to establish provider equivalence on its registered
domain, preserve outcomes across host suspension and resumption, and preserve resources
across evaluation and queue lifetimes. Successful differential tests establish the
checked cases. They support, but cannot replace, the general equivalence argument for an
unconditional compiler substitution.

### Accelerator boundary

The initial image provider represents `Image` with a checked pixel format, extent,
stride or texture layout, color and alpha convention, read permissions, context,
retained resource, and readiness token. Test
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

## Implementation plan

Phases 1–4 run on native and Wasm without accelerator hardware. Each phase adds tests
against the delivered boundary and runs C1 as a regression check. The two hardware
pilots have independent prerequisites and acceptance gates.

| Phase | Prerequisite | Work and primary code areas | Acceptance gate |
| --- | --- | --- | --- |
| 1. Wire-only provider dispatch | Existing closed wire compilation | Carry canonical provenance in `kir.mjs` and through concrete lowering. Add optional slot dispatch and K fallback to root and nested calls in uVM code generation. Bind the same slot manifest in the native in-process harness and Wasm host. Pass closed wire values to a mock provider. Key cached artifacts by slot policy. | P1–P3 and P6. Observe actual dispatch, ordinary failure, guarded fallback, and independent instance bindings. |
| 2. Synchronous live entry | Phase 1 host shims and call status | Add the minimum typed live lowering for a compiled program that imports, routes, duplicates, and releases a nominal handle. Extend `uvm/runtime/uvm_runtime.h` and the host shims with the heap kind, synchronous required import, token validation, and request lease ledger. Implement recoverable status and host cleanup after a Wasm trap. | H1–H2 and H7–H8. Owners and token checks are exercised using the deterministic `dimensions` fixture on both targets. |
| 3. Direct polymorphic adaptation and CPU export | Phase 2 live entry and ownership | Extend live layout to recursive structures and implement the direct span carrier in the existing polymorphic adapter. Add a CPU image descriptor, pixel transform, and explicit PNG import and export. Use the old framed carrier and CPU pixels as independent oracles. | H3–H6 and I1–I2. The direct adapter performs zero internal carrier frame round trips. Check the full pixel and export results. |
| 4. Mock-device suspension and teardown | Phase 3 CPU image oracle and live lifetimes | Add device submission leases, readiness dependencies, host wait tickets, and explicit continuation lowering for suspending observations. Test completion, cancellation, and device loss with a deterministic mock queue. | I3–I5. Exercise both targets with pending work, a dropped branch, cancellation, and stale completion. |
| 5a. Resident image pilot | Phase 4 mock device gates | Implement a resident image backend such as WebGPU and connect it through the supported embedding shims. Measure the pipeline against intentional intermediate materialization. | I6. Verify pixels and report logical and physical transfers, peak device memory, backend configuration, and elapsed time through completion. |
| 5b. Guarded multiplication pilot | Phase 1 optional dispatch and equivalence evidence for the candidate guard | Expose a verified hardware multiply on native and Wasm. Compare late binding with fixed-target lowering while retaining the guarded K fallback. Include static binding and compile policy in build caching. | P4–P5. Observe hits and declines with exact bits and flags, and verify cache separation. Measure the enabled paths against the K body, including dispatch and conversion costs. |

Place new ownership, mock, and dispatch tests with the uVM and polymorphic boundary
suites, or register separate files in
[`scripts/run-tests.mjs`](../scripts/run-tests.mjs). Run the focused suites and
`npm test` on each integration step. Run `npm run test:backends` when common lowering or
artifact loading changes, and include installed-package smoke tests for new host entry
points. Report hardware cases separately from mock results. Each pilot has its own
deliverable. The image pilot validates the resident pipeline against the CPU oracle.
The multiplication pilot validates the K results of the same portable artifact with
its guarded provider enabled and omitted.
