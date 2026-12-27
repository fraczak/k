# Foreign binding context

A **binding context** associates a K relation with a foreign implementation.
Every [K relation](../DOCS/RELATIONS.md) is binary. A binding implements
the left-to-right call, so its two sides are named `input` and `output`.
For portable values, the pattern on each side determines how to read
and write the payload bits. A live binding can also use resources
owned by the host.

A polymorphic list selector illustrates the distinction. It can forward
an element of `list[X]` without inspecting `X`. A wire adapter locates the
element using the input pattern. A live adapter can retain a resource
for the same selection. A foreign routine that reads the element needs
a representation it knows how to interpret. The proposed
[representation contract](../DOCS/FOREIGN_RELATIONS_DESIGN.md#representation-contracts)
specifies how the adapter meets that requirement.

The source of a relation's meaning and the time of binding are independent.

| Source of meaning | `static` at build time | `runtime` at instantiation |
| --- | --- | --- |
| `define` introduces a foreign-defined K relation | [Link first](examples/first-static.kv) | [Import first](examples/first-runtime.kv) |
| `substitute` offers an implementation of a K definition | [Specialize multiplication](examples/mul-static.kv) | [Select the left image](examples/left-runtime.kv) |

This is a specification with executable fixtures. The
[selection experiment](../harness/experiments/handles/README.md) reads a
fixed example and supplies its import layout explicitly. The compiler
and host APIs take bindings directly. General context loading and
automatic representation selection remain proposals.

## A first example

The foreign operation [`first`](examples/first.txt) looks up the first
element of a list. It accepts every `list[X]`, including the empty list.
Its output follows this ordinary [K pattern](examples/contracts.k).

```k
result[X] = < X ok, {} unsuccessful >;
```

For a list beginning with `red` the operation returns `{ok: red}`.
For the empty list it returns `unsuccessful` (unit under that tag).
Both are values. A K caller can keep either value or match `/ok`.

```k
< @4ZNE64ckQucPTiHByW2VwZ542LbqyZfGxHN4ZZPincmi /ok |found, {} |empty >
```

On the nonempty list, `/ok` extracts `red` and the first arm produces
`{found: red}`. On the empty list, **the match `/ok` fails**. Ordered
choice then runs the second arm on the original list and produces `empty`.
The [static](examples/first-static.kv) and [runtime](examples/first-runtime.kv)
bindings have the same canonical name. The [test](../tests/test-foreign-context.mjs)
passes the provider's result through k-wire and runs the rest of the
expression in K. It supplies the result explicitly because the compiler
cannot yet resolve a context.

## Reading the file

Write the context as one UTF-8 [textual K value](../DOCS/TEXTUAL_VALUES.md)
in a `.kv` file. For example, the input term in
[first-static.kv](examples/first-static.kv) describes a list whose element
type is variable `"0"`.

```kv
{pattern: {
  name: "@JagVexzgseRr4rVZRmVpsMbr2AKXDjzZnz6Qnf8a9SNe",
  args: {cons: {car: {variable: "0"}, cdr: nil}}
}}
```

The `name` field holds the full canonical name of the `list[X]` skeleton as a string.
The output uses the `result[X]` skeleton
`@2RCRjPgApMC4kqSy2D9NgnEtWNYKjpvzjJCNXNgvj5BG` with the same argument
`{variable: "0"}`.
The tags `pattern`, `cons`, `variable` and `nil` describe the structure.

[context.k](context.k) imports `list[]` and `string[]` from [core.k](../core.k).
It defines a closed pattern followed by the filter `?context[]`. The reader
selects the pattern by its full canonical name
`@Ky8C924PT4qWbkVY5CDQBhmzJNfNKhJBzX5L49X4Pwdu`. Local template names
belong to the pattern source. A context contains no aliases or executable code.

From the repository root, check the K structure and then the conformance examples.

```sh
node codecs/k-parse.mjs foreign/examples/first-static.kv |
  node k.mjs --lib core.k --use 'list[] string[]' foreign/context.k |
  node codecs/k-print.mjs
node tests/test-foreign-context.mjs
```

- `context` is a list of bindings. Its canonical pattern name identifies
  the format. Use `nil` for the empty context and
  `{cons: {car: item, cdr: rest}}` for a nonempty list.
  Products have exactly the fields shown. Reject unknown tags,
  missing or extra fields and duplicate labels.
- Names, identifiers, digests, paths, entry points, variable indices and
  write selectors carry nonempty `string[]` values. Use double quotes,
  as in `entry: "first"` and `{field: "dst"}`. Reject empty strings and
  noncanonical character encodings (`TEXT`). Compare UTF-8 bytes exactly,
  preserving case and the original sequence of Unicode scalars.
- Fixed alternatives use tags, as in `when: static` and `carrier: wire`.
  The K filter rejects `when: "static"` and
  `entry: first` (`SHAPE`).
- A `binding` has three fields. `relation` identifies the operation and
  contains its signature, `when` chooses the binding time, and `provider`
  identifies exactly one implementation.

## Relation and joint signature

`relation` has exactly one of two forms.

- `define` supplies `operation`, `spec` and `signature`. The operation is a
  qualified, versioned external ID such as `example.org/first@1`.
  The spec is the SHA-256 digest of the exact bytes of an immutable
  semantic document. It specifies the domain, result, effects and every conversion or
  numeric assumption that changes a K observation. If source defines the
  operation, that document pins its repository, full revision, path, entry
  point and semantic dependencies. The provider must be total on the
  declared domain. Expected alternatives belong in the output pattern.
- `substitute` supplies `name` (the full canonical name of an existing K body)
  and `signature` (the contract to accelerate). Keep
  this name through specialization. The body defines the behavior, including
  ordinary failure and divergence.

`signature.input` and `signature.output` describe the two sides of the
relation. Either side can be a product. Variables share one scope.
In `first`, the input pattern `list[X]` and output pattern `result[X]`
share the pattern of the element carried under `ok`.

| Term | Interpretation |
| --- | --- |
| `pattern` | Apply the K pattern named by `name` to the ordered list `args` of terms. Use the canonical linear skeleton and its port order. A closed pattern takes `nil`. |
| `variable` | A schema variable. Assign decimal strings `"0"`, `"1"`, … without leading zeroes at first encounter in input then output, walking arguments left to right, depth first. Repeat an index to share a constraint. |
| `resource` | A nominal, opaque live leaf identified by a qualified versioned external type ID. Two such leaves unify only at the same ID. A shared type conveys no object identity or permission to write. |

Use IDs of the form `authority/path@version`, with one or more path segments.
All components are nonempty and exclude whitespace, slash and at-sign.
A version fixes the meaning of a resource family. It is distinct from the
session-specific handle for an instance. In particular, a `variable`
such as the `X` in `list[X]` can be instantiated with a K pattern or,
in a live contract, a resource type. Its presence alone gives no reason
to treat an ordinary K value as a resource.

Resolve K names by kind against the supplied definitions. Use the full
`@` and 44 base-56 digits accepted by [hash.mjs](../hash.mjs) everywhere,
including K references in any guard or conversion. Expand alias routing
before writing the context. Resolve nested arguments recursively and check
the number of arguments to each skeleton. Compare the *joint* contract
to the pinned specification or check that it is a valid specialization
of the K body. At each call, specialize input and output together
and preserve the caller's schema.
See [canonical routing](../DOCS/PATTERNS.md#canonical-identity-and-routing).

## Canonical identity

Derive a new K relation name only for `define`. The input to K's ordinary
full-name hash is the following concatenation. Quoted literals contribute
their ASCII contents. There are no separators, spaces or final newline
other than the indicated bytes. For text s, T(s) is the decimal length of
its UTF-8 encoding without leading zeroes, followed by `#` and those bytes.

```text
"K.foreign.v1;" T(operation) T(spec) E(input) E(output)

E(pattern)  = "P" T(name) T(decimal argument count) E(arg0) … E(argN-1)
E(variable) = "V" T(decimal index)
E(resource) = "R" T(type ID)
```

The prefix identifies the relation hash encoding independently of the context
format. The spec digest commits to the domain and conversion rules as well as
the operation. All SHA-256 fields use exactly 64 lowercase hexadecimal
digits. Hash the preimage with SHA-256, encode the big-endian unsigned
digest in base 56 using the alphabet in [hash.mjs](../hash.mjs), left-pad
to 45 digits with `2`, and replace the first digit with `@`.
The [test](../tests/test-foreign-context.mjs) includes a literal preimage.
These are the expected names.

| Example | Canonical K relation |
| --- | --- |
| First element, [static](examples/first-static.kv) or [runtime](examples/first-runtime.kv) | `@4ZNE64ckQucPTiHByW2VwZ542LbqyZfGxHN4ZZPincmi` |
| Vector addition, [in place](examples/add-runtime.kv) or [allocating](examples/add-allocating.kv) | `@NK7nEbJzdTzP3wGDD8tzYBzDjEQAGSXUrGb6MJUuAFnS` |
| Left projection | `@kh7q36XiEnFTSG33fy7WRXdWhcjHA8VcXF2QLZqZZqDi` |
| Multiplication with flags | `@BMicaFUgqZLmiuc655ANQXqQpQ9zdHV9ZEcCuEqZmb2Y` |

Changing only the binding time, provider, ABI, carrier or write set leaves
the relation name unchanged. Reordering entries also preserves each name.

## Providers

| Field | Contract |
| --- | --- |
| `artifact` | Either `sha256` of exact artifact bytes, or `git` with repository URI, `commit` (`sha1:` plus 40 or `sha256:` plus 64 lowercase hexadecimal digits) and repository-relative `path`. Use slash-separated nonempty path components excluding `.` and `..`. |
| `entry` | Exact provider entry point within the artifact, such as a function export or process entry. |
| `target` | Immutable target profile identifying execution environment and required features. |
| `abi` | Versioned adapter contract specifying invocation, argument and result mapping, guard or unconditional coverage, error reporting, ownership and completion. Changes to those rules require a new profile or artifact pin. |
| `carrier` | `wire` borrows a complete k-wire frame and yields an owned validated frame for the specialized port. `live` borrows typed structure, including session-owned handles, and yields one owned result with a fresh lease per returned resource occurrence. |
| `writes` | An upper bound on input resource positions the routine may modify, interpreted below. |

Treat target and ABI names as exact keys for immutable profiles supplied
by the toolchain or host. Provider identity includes the artifact pin,
entry, target and ABI. A guard implemented in code belongs to the pinned
artifact. An ABI can map a host callback, a native library, a device
command or a separate process. Foreign functions only see their own ABI.
The adapter checks the domain and validates output before exposing it to K.
A wire call cannot implicitly read back a live resource.

### Representation contracts

In this proposal the ABI profile specifies the representations it can
accept and produce, including any conversions. The `carrier` selects the
call boundary. Neither field changes the meaning of the joint signature.
There is no additional representation field in [`context.k`](context.k).

- For a K pattern, identify the full canonical pattern and its arguments.
  The implementation may use immediate bits, a span or a typed handle
  wherever it can preserve all required K observations. A one-field product
  such as `{ byte[] byte }` gives a distinct pattern for that choice.
  The field remains accessible by `.byte`.
- For a nominal `resource`, require the declared type and a valid reference
  in the current session. Its operations come from the external contract.
  Copying a reference grants no new write permission.
- Crossing between the two requires an explicit mapping. For example,
  [addition](examples/add.txt) takes two external resources. The experiment
  uses a K integer-list codec and a range check to construct an `Int32Array`
  for each imported list. The list pattern alone implies no such conversion.

Changing storage while preserving all observations leaves the relation's
name unchanged. Replacing a K pattern in its signature with a wrapper or
a resource term changes the contract. For a `define` entry that also
changes the derived name.

## Resolution and execution

1. Check structure, text fields and pins. Derive all declaration names before
   resolving consumers. Check kinds, joint signatures and write selectors
   even for unused entries. Reject duplicate relation names in a context,
   including a static and runtime entry for the same name. Use separate
   contexts to compare implementations. A substitute requires a K body.
2. At each reachable specialization, resolve the named provider against
   the supplied target and inventory. Check the pin, entry, capabilities,
   signature, ABI, carrier and access guarantees. Check that the chosen
   representations support all required observations and exports.
   Absence or incompatibility makes the provider ineligible.
   A claimed match with wrong bytes, conflicting
   registrations for one pin, or invalid metadata is an error. Never execute
   an unverified provider. A locator alone does not establish identity.
3. For `static`, resolve and link at build time. For `runtime`, emit a typed
   slot and take an immutable binding snapshot at instantiation. An instance
   may use a different snapshot from another instance of the same artifact.
   Include the canonical context pattern name, specialized contract, binding
   time, provider pins, guard revisions, ABI, target, dependencies, build
   options and all representation and access assumptions made by
   generated code in the build key. Runtime choices within a slot's
   promises belong to the instance.
4. For `define`, the provider must cover the operation. An absent or
   incompatible provider fails the build (`LINK`) or instantiation (`LOAD`).
   A required implementation cannot decline after selection.
5. For `substitute`, a pure guard may decline before producing effects.
   If the provider is absent, incompatible or declines, execute the
   original K body once on the original argument.
   After acceptance the provider must reproduce the K result, flags,
   failure and other observations. Never retry an accepted call.
   Inlining or fusion may remove a guard or fallback only with evidence
   of equivalence on every reachable input.

| Observation | Effect on the caller |
| --- | --- |
| Valid result | Continue with the validated value under the required output pattern. |
| A K match on the result fails | Ordered choice tries its next arm on the original input. |
| Accepted substitute reproduces ordinary K failure | Pass the failure to the caller without retrying the K body. |
| Incompatible envelope, malformed result, invalid handle, crash or device fault | Stop and report the error if possible. Neither choice nor fallback handles it. |

In K source, `<>` is the empty choice. It denotes the empty relation
and fails on every input. Failure supplies no output value.

Writer and reader must agree on the encoding of each payload. For example,
the single bit `1` means `red` under `< {} blue, {} red >` and `yellow`
under `< {} red, {} yellow >`. Both readings succeed. Checking the
[wire envelope](../codecs/WIRE_FORMAT.md) against the receiver's contract
detects this mismatch. The provider must still encode its result honestly.

## Preserving resource versions

`writes: unknown` gives no read-only guarantee. Isolate every potential
write unless the adapter already preserves entry versions. An absent
`writes` field is a shape error. `writes: {only: nil}` promises no writes.
For `only`, each member is a path from the input root. A `field` step
projects a product label and a `tag` step enters that union case when
selected. An empty path designates the root. Resolve each path in the
expanded signature to a nominal resource leaf. Reject duplicates, invalid
steps and unresolved leaves. In a recursive pattern the selected position
applies at each unfolding. For example, in a list of resources the steps
`{tag: "cons"}` and `{field: "car"}` together select every list element.
All unlisted inputs are read-only. Listed positions may also be read.

A write promise grants no exclusive ownership. Preserve the values seen
at entry by other arguments, product siblings, choice arms and the caller.
Check overlapping storage regions even across distinct handles. Retain
resources through completion or confirmed cancellation of queued work.
Serialize conflicting physical accesses and use private versions wherever
serialization alone would change a result. Reuse requires proof that no
observer needs the old version. Otherwise make a private copy. If isolation
is impossible, use the K fallback for a substitute or reject a required
binding. A runtime provider must meet the compiled access assumptions or
isolate additional writes.
External effects must be specified as operations and committed by the host
after selection. A write declaration alone cannot authorize visible mutation.

## Execution order

[Provider protocols for K](protocols.pdf) ([source](protocols.tex)) describes
how a provider can constrain when a call starts. A returned value can carry
a reference to a new or existing location. Copies of the reference share
one protocol instance. A call involving several locations must obtain all
their grants together.

For example, in `< signal <>, wait >`, a successful signal fills a gate.
The empty choice then fails. The second arm receives the original reference
to the now full gate, so the wait can proceed. The operation's specification
must allow that protocol effect. The [write contract](#preserving-resource-versions)
still protects the input versions of ordinary data.

The current `context[]` pattern has no protocol field. The
[proofs](../DOCS/SEMANTICS.md#provider-protocols) and
[experiment](../harness/experiments/synchronization/README.md#provider-protocols)
examine the proposed rules independently of the binding format.

To rebuild the paper from the repository root with pdfLaTeX and TikZ,
run both passes in a temporary directory.

```sh
build=$(mktemp -d)
pdflatex -halt-on-error -output-directory="$build" foreign/protocols.tex &&
  pdflatex -halt-on-error -output-directory="$build" foreign/protocols.tex &&
  cp "$build/protocols.pdf" foreign/protocols.pdf
```

## Conformance fixtures

The sample catalog comprises [K definitions](examples/contracts.k),
the [first](examples/first.txt) and [addition](examples/add.txt) specifications,
[plain functions](examples/functions.mjs) and the repository's
[guarded multiply](../uvm/ieee-mul-provider.mjs). Hash the fixture files
as distributed, including their final LF. Two profiles cover the examples.

- `ecmascript@2022` and `example.org/functions@1` use synchronous module
  exports. The adapter passes one JavaScript argument to each function.
  It passes an array to `first`, an object with opaque `left` and
  `right` image references to `left`, or an object with `Int32Array`
  views `dst` and `src` to either addition routine. Both addition routines
  return the sum under `ok` for equal lengths and `unsuccessful` for
  unequal lengths, without writing either input in the latter case.
  It checks the specified preconditions before calling, preserves the
  input versions, maps the return value to the output and reports exceptions
  as faults. The `left` function projects a field. The test driver also
  simulates an absent provider and a guard that declines the call in the
  [P7 probe](../DOCS/FOREIGN_RELATIONS_DESIGN.md#3-substitute-an-implementation-for-a-k-relation).
- `c@11` and `example.org/exact-normal-powers-of-two@1` use the pinned
  [C entry](../uvm/runtime/ieee-mul.h). The adapter unpacks two binary64
  bit patterns in x, y order. Zero from the entry means decline. A nonzero
  result is the exact normal product with flags `none`. See the
  [guard argument](../DOCS/FOREIGN_RELATIONS_DESIGN.md#equivalence-on-the-exact-normal-domain).

The following fixtures must be rejected before evaluation. The diagnostic
class is stable. A reader should include the offending binding and field.

| File | Diagnostic | Reason |
| --- | --- | --- |
| [shape](invalid/shape.kv) | `SHAPE` | Unknown binding time |
| [alias](invalid/alias.kv) | `NAME` | Alias in place of a K name |
| [prefix](invalid/prefix.kv) | `NAME` | Shortened K hash |
| [kind](invalid/kind.kv) | `KIND` | Pattern used as a relation |
| [routing](invalid/routing.kv) | `SIGNATURE` | Result no longer shares the list element variable |
| [revision](invalid/revision.kv) | `PIN` | Mutable branch in place of a commit |
| [write](invalid/write.kv) | `WRITE` | No such input resource position |

The [fixture reader](../tests/foreign/context.mjs) checks this small catalog.
The [semantic cases](../tests/foreign/acceptance.mjs) exercise a reference
decision model with simulated adapter outcomes. They cover tagged results,
both binding times, decline versus accepted failure, fault propagation,
resource leases and overlapping writes. They do not link code or test
an actual host loader. A future driver can supply the same observations
through `checkSemantics(bindings, bind)`. In this test interface,
`bind(binding, available, body)` returns a JavaScript function that
accepts the input value. The map `available` supplies preverified
fixture adapters by unique entry name.
An adapter receives the input and provider record. A definition must
return a value. Only a substitute can signal `declined` to invoke the K
fallback `body`, or `failed` to reproduce ordinary failure of that body.
Errors propagate to the host.
This interface injects observations for testing, including deliberately
faulty outcomes. It prescribes no runtime representation.
The [acceptance table](../DOCS/FOREIGN_RELATIONS_DESIGN.md#prototype-status-and-acceptance)
also applies to compiled executions.
