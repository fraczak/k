# Foreign binding context

A K caller composes a unary relation as usual. The context tells the compiler
and host how to supply it. A declaration fixes meaning. Each provider describes
one way to implement that meaning. Either kind of relation can be bound at
either time.

| Source of meaning | `static` at build time | `runtime` at instantiation |
| --- | --- | --- |
| `define` introduces a foreign-defined K relation | [Link first](examples/first-static.kv) | [Import first](examples/first-runtime.kv) |
| `substitute` offers an implementation of a K definition | [Specialize multiplication](examples/mul-static.kv) | [Select the left image](examples/left-runtime.kv) |

This is a specification with executable fixtures. The current compiler and
host do not consume context files. The [design notes](../DOCS/FOREIGN_RELATIONS_DESIGN.md)
describe today's embedding APIs and the reasons for the contracts below.

For example, a caller of the [first declaration](examples/first-static.kv)
can use ordinary ordered choice.

```k
< @JAKX6qhcntu3KGhuAJKc2HJZ5ZtTNQSD9fSbr4dbxP6x |found, {} |empty >
```

A nonempty list gives its first element under `found`. An empty list gives
`empty`. Changing only `when` to `runtime` preserves that behavior and name.
Choosing `type_error` instead introduces a different relation. Under that
policy the error escapes the choice. The current parser accepts the
expression. Resolving its foreign reference requires the future binder.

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

The `name` field holds the full canonical name of `list[]` as a string.
The output term `{variable: "0"}` refers to the same element type.
The tags `pattern`, `cons`, `variable` and `nil` describe the structure.

[context.k](context.k) imports `list[]` and `string[]` from [core.k](../core.k).
It defines a closed pattern followed by the filter `?context[]`. The reader
selects the pattern by its full canonical name
`@KM8sLwaVuhk6drvxpcQU8RHhnMJbPrr5rFaNeMawJZJg`. Local template names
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
- Fixed alternatives use tags, as in `when: static`, `carrier: wire` and
  `failure: undefined`. The K filter rejects `when: "static"` and
  `entry: first` (`SHAPE`).
- A `binding` has three fields. `relation` identifies the operation and
  contains its signature, `when` chooses the binding time, and `provider`
  identifies exactly one implementation. Both forms of relation contain
  a `signature` with one input and one output. Several arguments or results
  use a K product.

## Relation and joint signature

`relation` has exactly one of two forms.

- `define` supplies `operation`, `spec`, `signature` and `failure`. The operation is a
  qualified, versioned external ID such as `example.org/first@1`.
  The spec is the SHA-256 digest of the exact bytes of an immutable
  semantic document supplied by digest. It must specify the domain,
  recognizable domain failure, result, effects, and every conversion or
  numeric assumption that changes a K observation. If source defines the
  operation, that document pins its repository, full revision, path, entry
  point and semantic dependencies. The policy is `undefined` or `type_error`.
- `substitute` supplies `name` (the full canonical name of an existing K body)
  and `signature` (the contract to accelerate). Keep
  this name through specialization. The body defines the behavior, including
  ordinary failure and divergence. There is no independent failure policy.

`signature.input` and `signature.output` are terms in one scope.

| Term | Interpretation |
| --- | --- |
| `pattern` | Apply the K pattern named by `name` to the ordered list `args` of terms. Use the canonical linear skeleton and its port order. A closed pattern takes `nil`. |
| `variable` | A schema variable. Assign decimal strings `"0"`, `"1"`, … without leading zeroes at first encounter in input then output, walking arguments left to right, depth first. Repeat an index to share a constraint. |
| `resource` | A nominal, opaque live leaf identified by a qualified versioned external type ID. Two such leaves unify only at the same ID. A shared type conveys no object identity or permission to write. |

Use IDs of the form `authority/path@version`, with one or more path segments.
All components are nonempty and exclude whitespace, slash and at-sign.
A version fixes the meaning of a resource family. It is distinct from the
session-specific handle for an instance.

Resolve K names by kind against the supplied definitions. Use the full
`@` and 44 base-56 digits accepted by [hash.mjs](../hash.mjs) everywhere,
including K references in any guard or conversion. Expand alias routing
before writing the context. Resolve nested arguments recursively and check
arity. For example, the first operation consumes the list skeleton applied
to variable 0 and returns variable 0. A fresh output variable loses that
constraint. Compare the *joint* contract to the pinned specification or
check that it is a valid specialization of the K body. At the call,
specialize once for both ports and preserve the caller's envelope.
See [canonical routing](../DOCS/PATTERNS.md#canonical-identity-and-routing).

## Canonical identity

Derive a new K relation name only for `define`. The input to K's ordinary
full-name hash is the following concatenation. Quoted literals contribute
their ASCII contents. There are no separators, spaces or final newline
other than the indicated bytes. For text s, T(s) is the decimal length of
its UTF-8 encoding without leading zeroes, followed by `#` and those bytes.

```text
"K.foreign.v1;" T(operation) T(spec) E(input) E(output) T(failure)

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
| First, undefined on empty input | `@JAKX6qhcntu3KGhuAJKc2HJZ5ZtTNQSD9fSbr4dbxP6x` |
| First, type error on empty input | `@WEPmwT2dZe3CTLMmHYtLXNzvQnwweHsfku9kjkMbQKcC` |
| Vector addition, [in place](examples/add-runtime.kv) or [allocating](examples/add-allocating.kv) | `@ZKMdMrygCm2JZA8MHQ9tEcXR4BB9bYe7KbtfERfdNyww` |
| Left projection | `@kh7q36XiEnFTSG33fy7WRXdWhcjHA8VcXF2QLZqZZqDi` |
| Multiplication with flags | `@BMicaFUgqZLmiuc655ANQXqQpQ9zdHV9ZEcCuEqZmb2Y` |

Changing only the binding time, provider, ABI, carrier or write set leaves
the relation name unchanged. The two first examples differ semantically
because of their failure policy. Reordering entries cannot change a name.

## Providers

| Field | Contract |
| --- | --- |
| `artifact` | Either `sha256` of exact artifact bytes, or `git` with repository URI, `commit` (`sha1:` plus 40 or `sha256:` plus 64 lowercase hexadecimal digits) and repository-relative `path`. Use slash-separated nonempty path components excluding `.` and `..`. |
| `entry` | Exact provider entry point within the artifact, such as a function export or process entry. |
| `target` | Immutable target profile identifying execution environment and required features. |
| `abi` | Versioned adapter contract specifying invocation, argument and result mapping, guard or unconditional coverage, domain signal, error reporting, ownership and completion. Changes to those rules require a new profile or artifact pin. |
| `carrier` | `wire` borrows a complete k-wire frame and yields an owned validated frame for the specialized port. `live` borrows typed structure, including session-owned handles, and yields one owned result with a fresh lease per returned resource occurrence. |
| `writes` | An upper bound on input resource positions the routine may modify, interpreted below. |

Treat target and ABI names as exact keys for immutable profiles supplied
by the toolchain or host. Provider identity includes the artifact pin,
entry, target and ABI. A guard implemented in code belongs to the pinned
artifact. An ABI can map a host callback, a native library, a device
command or a separate process. Foreign functions only see their own ABI.
The adapter checks the domain and validates output before exposing it to K.
A wire call cannot implicitly read back a live resource.

## Resolution and execution

1. Check structure, text fields and pins. Derive all declaration names before
   resolving consumers. Check kinds, joint signatures and write selectors
   even for unused entries. Reject duplicate relation names in a context,
   including a static and runtime entry for the same name. Use separate
   contexts to compare implementations. A substitute requires a K body.
2. At each reachable specialization, resolve the named provider against
   the supplied target and inventory. Check the pin, entry, capabilities,
   signature, ABI, carrier and access guarantees. Absence or incompatibility
   makes the provider ineligible. A claimed match with wrong bytes, conflicting
   registrations for one pin, or invalid metadata is an error. Never execute
   an unverified provider. A locator alone does not establish identity.
3. For `static`, resolve and link at build time. For `runtime`, emit a typed
   slot and take an immutable binding snapshot at instantiation. An instance
   may use a different snapshot from another instance of the same artifact.
   Include the canonical context pattern name, specialized contract, binding
   time, provider pins, guard revisions, ABI, target, dependencies, build
   options and any access assumptions used by generated code in the build
   key. Runtime choices within a slot's promises belong to the instance.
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
| Declared domain failure of a definition, `undefined` | Produce `<>`. Ordered choice tries its next arm on the original input. |
| Same failure, `type_error` | Stop evaluation with a type error, even inside choice. |
| Accepted substitute reproduces ordinary K failure | Propagate `<>` directly to the caller. |
| Malformed result, invalid handle, unrecognized crash, device or transport fault | Report a provider, boundary or execution error. Neither choice nor fallback handles it. |

The operation is total on its domain. Only an agreed precondition or
observable signal identifies domain failure. An in-process crash that kills
the evaluator cannot be translated by the binding.

## Preserving resource versions

`writes: unknown` gives no read-only guarantee. Isolate every potential
write unless the adapter already preserves entry versions. An absent
`writes` field is a shape error. `writes: {only: nil}` promises no writes.
For `only`, each member is a path from the input root. A `field` step
projects a product label and a `tag` step enters that union case when
selected. An empty path designates the root. Resolve each path in the
expanded signature to a nominal resource leaf. Reject duplicates, invalid
steps and unresolved leaves. A selector covers the same position on every
unfolding of a recursive knot traversed by the path. For example,
`{tag: "cons"}` followed by `{field: "car"}` reaches every head of a list of resources.
All unlisted inputs are read-only. Listed positions may also be read.

A write promise grants no exclusive ownership. Preserve the values seen
at entry by other arguments, product siblings, choice arms and the caller.
Check overlapping storage regions even across distinct handles. Retain
resources through completion or confirmed cancellation of queued work.
Serialize conflicting physical accesses and use private versions wherever
serialization alone would change a result. Reuse requires proof that no
observer needs the old version. Otherwise copy, run the optional binding’s K
fallback, or reject an unsatisfied required binding. A late-bound implementation must
fit the compiled access assumptions or isolate additional writes.
External effects must be specified as operations and committed by the host
after selection. A write declaration alone cannot authorize visible mutation.

## Execution order

[Provider protocols for K](protocols.pdf) ([source](protocols.tex)) develops
the [one-page token proposal](governance.pdf) into a model where a returned
value can introduce a fresh location or carry an existing reference.
Copying the reference preserves the location and its protocol state.
A call involving several locations must obtain all their grants together.
The `writes` contract below still governs resource versions. The
[proofs](../DOCS/SEMANTICS.md#provider-protocols) and
[experiment](../harness/experiments/synchronization/README.md#provider-protocols)
are separate from the current `context[]` pattern.

To rebuild the proposal, run the following command twice from the repository
root with pdfLaTeX and TikZ installed.

```sh
pdflatex -halt-on-error -output-directory=foreign foreign/protocols.tex
```

## Conformance fixtures

The sample catalog comprises [K definitions](examples/contracts.k),
the [first](examples/first.txt) and [addition](examples/add.txt) specifications,
[plain functions](examples/functions.mjs) and the repository's
[guarded multiply](../uvm/ieee-mul-provider.mjs). Hash the fixture files
as distributed, including their final LF. Two profiles cover the examples.

- `ecmascript@2022` and `example.org/functions@1` use synchronous module
  exports. The adapter supplies a nonempty array for first, two opaque
  images for left, or two equal-length Int32Array views for addition.
  It checks the specified preconditions before calling, preserves the
  input versions, maps the return value to the output and reports exceptions
  as faults. Left is unconditional on compatible inputs. The host may
  withhold the provider or decline before invocation in the P7 probe.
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
decision model with simulated adapter outcomes. They cover both policies
and binding times, decline versus accepted failure, fault propagation,
resource leases and overlapping writes. They do not link code or test
an actual host loader. A future driver can supply the same observations
through `checkSemantics(bindings, bind)`. In this test interface,
`bind(binding, available, body)` returns a unary function. The map
`available` supplies preverified fixture adapters by unique entry name.
An adapter receives the input and provider record. It returns a value or
one of the exported signals `domain`, `declined`, `failed`. The first
two are private to the adapter boundary. The caller sees only a value,
`failed` for ordinary failure, or a thrown error. `body` is the K fallback.
This interface injects observations for testing, including deliberately
faulty outcomes. It prescribes no runtime representation.
The [acceptance table](../DOCS/FOREIGN_RELATIONS_DESIGN.md#prototype-status-and-acceptance)
also applies to compiled executions.
