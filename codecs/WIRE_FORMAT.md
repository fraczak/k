# Wire format

A `k-wire` frame is a pattern envelope followed by a payload tree encoded under
that pattern:

```text
encode(pattern_value : pattern[]) encode(payload : decoded_pattern)
```

There is no JSON transport container or value-DAG table in this format.
Property-list graphs shown below are host-side inspection notation.

A frame with a closed pattern encodes a [document](../DOCS/RELATIONS.md#values-and-documents).
The wire format also permits patterns that leave constraints open.
For example, a list carrying only the `nil` tag can be encoded while
the element pattern remains free. A boundary requiring closed documents
must also fix the element pattern.

The pattern distinguishes `byte[]` from `{ byte[] byte }`. The product
adds no payload bits, so the same eight bits describe different K values
under the two patterns. An adapter may index a span in a retained frame.
That index stays private to the adapter. A host resource needs an explicit
conversion to portable data before it can appear here.
[Representation contracts](../DOCS/FOREIGN_RELATIONS_DESIGN.md#representation-contracts)

## Pattern framing

[core.k](../core.k) defines `pattern[]` as a list of graph nodes. Each node
is one of five tagged variants:

| Kind | Edges mean |
| --- | --- |
| `any` | Unconstrained position; no edges |
| `open-product` | Required fields, permitting additional schema fields |
| `closed-product` | Exactly the listed fields |
| `open-union` | Required tags, permitting additional schema tags |
| `closed-union` | Exactly the listed tags |

Edges pair a Unicode `string[]` label with a target node index encoded as
`bits[]`. Node zero is the root. Edge labels are unique within a node and use
ascending UTF-8 byte order. Canonical encoders number graph nodes in
depth-first discovery order, visiting edges in that order. Some receivers
also accept equivalent numberings.

The complete closed schema of `pattern[]` is a fixed decoder context, shared
by both ends of the stream. It admits many pattern values; it is not a schema
with only one possible document. Its concrete graph is
`CORE_PATTERN_PROPERTY_LIST` in
[prefix-codec.mjs](runtime/prefix-codec.mjs).

The decoder first reads a pattern value under that context, then uses the
decoded graph for the payload.

## Graph notation

The host representation is an array of `[kind, edges]` nodes, where each
edge is `[label, targetIndex]`. For a list of units:

```json
[
  ["closed-union", [["cons", 1], ["nil", 2]]],
  ["closed-product", [["car", 2], ["cdr", 0]]],
  ["closed-product", []]
]
```

This is the graph exported by the
[pattern helper](../DOCS/PATTERNS.md#inspection-and-persistence), not the bytes
written to a stream.

## Payload bits

For a product, encode exactly the fields listed at that node of the
incoming header, in canonical edge order, without separators or repeated
field names. This holds for both product markers. An `open-product`
marker permits later field refinement only at unvisited nodes. There is no
payload for unlisted fields and no presence bit for a listed field.

For a union with `n` tags, encode the selected tag's zero-based ordinal using:

```text
width = ceil(log2(n))
```

Then encode the selected payload under its target pattern. Invalid ordinals
are rejected. An empty union has no encodable values.

| Case | Choice/payload cost |
| --- | --- |
| Unit `{}` | Zero bits |
| Singleton union | Zero choice bits |
| Two-tag union | One choice bit |
| Three- or four-tag union | Two choice bits |

Bits are packed most significant first. Header and payload share one bitstream;
there is no byte-alignment gap between them. Output zero-pads the final byte.
Full validation rejects truncation, invalid choices, extra bytes, and
nonzero trailing padding.

`any` cannot directly encode a payload. The pattern must first be refined with
enough structure for each position reached by the value.

## Witness-derived patterns

The [textual value rules](../DOCS/TEXTUAL_VALUES.md#singleton-ambiguity)
interpret a single child as a variant unless disambiguated. For example,
`{a:{b:x,c:{}}}` derives the following graph.

```json
[
  ["open-union", [["a", 1]]],
  ["closed-product", [["b", 2], ["c", 3]]],
  ["open-union", [["x", 3]]],
  ["closed-product", []]
]
```

A double-quoted [string literal](../DOCS/TEXTUAL_VALUES.md#strings-and-labels)
supplies the existing recursive `string[]` pattern, including at nested
positions. Its length and characters affect the payload only. The empty
literal and the bare tag `nil` have different inferred envelopes.

[Structural minimization](../DOCS/PATTERN_OPERATIONS.md) combines closed
nodes with the same kind, labels and equivalent successors, including
recursive structures. Each free variable and each open node retains its
identity. Sharing in the pattern leaves the number of payload occurrences
unchanged.

When encoding an enveloped runtime `Value`, `encodeToWire` uses the carried
pattern by default, or an explicitly supplied compatible pattern. It
canonicalizes closed graphs and refines open or incomplete patterns
against the value. At a visited product the header records all actual
fields. Occurrences sharing one product node must agree on their labels.

**Default product rule.** Close an open product node if and only if at least
one occurrence of the value visits it. An unvisited node keeps its
declared constraints. For example, encoding `{} |ok` under
`<{} ok, {{} x, ...} other>` leaves the product under `other` open.
If another path reaches that same node, its observed fields determine
the product everywhere in the graph.

The format also permits open markers at visited products.
`encodeToWire(value, pattern, { preserveOpenProducts: true })` retains
them while recording all observed fields. The lower-level
[`frameEnvelopedWire`](../ktvm/wire.mjs) writes the supplied graph and
payload bits directly.

**Reader rule.** Given a frame $(P,v)$, determine the
[effective pattern](../DOCS/PRODUCT_ENVELOPES.md) $P_v$ before binding.
Close every product reached by the payload, including unit and products
inside opaque spans. The closure changes no labels, bits or offsets.
A required field missing from a visited product is a type error for
either marker. Keep unions and unvisited nodes as transmitted.

## Navigation and runtime values

`/tag` reads a choice code and continues into the matching payload.
`.field` locates the field in the pattern and decodes or skips preceding
children. The base format has no field-offset index or back-references.

Recursive graphs are encoded by following the finite payload tree, not by
unrolling the pattern into a table of value nodes. The in-memory evaluator
carries the selected subpattern through projections and constructs envelopes
for new products and variants.

### JavaScript decoder

[`decodeWire`](runtime/prefix-codec.mjs) returns `{ pattern, value }`.
Both `pattern` and `value.pattern` expose the effective pattern.
For the original header use `splitWireHeaderOnly(buffer).rawPlist` from
[`ktvm/wire.mjs`](../ktvm/wire.mjs). Its separate `plist` describes the
concrete bit layout and closes even unused nodes and unions. When the
header contains open products, the decoder records which ones it visits
as it validates the payload or builds the value tree. A lazy read without
validation still scans for these visits and defers building the tree.

| Call | Result and validation |
| --- | --- |
| `decodeWire(buffer)` or `decodeWireLazy(buffer)` | Lazy view. Checks the header and minimum fixed-width length. Scans for product witnesses when needed. |
| `decodeWire(buffer, { trusted: false })` or `{ validate: true }` | Lazy view after a complete payload and padding check. |
| `decodeWire(buffer, { trusted: true })` | Lazy view with the same checks as the no-options call. |
| `decodeWire(buffer, { eager: true })` | Materializes the tree and checks trailing bytes and padding. Adding `trusted: true` skips the trailing checks. |

For external data, request full validation explicitly. For example, this
function accepts a Node.js `Buffer` and returns a validated lazy value.

```js
import { decodeWire } from "@fraczak/k/codecs/runtime/prefix-codec.mjs";

export function readFrame(buffer) {
  return decodeWire(buffer, { trusted: false }).value;
}
```

## Ingress validation: safe and trusted modes

The K command-line runners, standalone executables, and codec print
commands default to **safe** ingress. They check the payload even if the
program discards it. Use **trusted** ingress only when the upstream
producer guarantees a complete, well-formed frame. Select it at invocation
with `--trusted` or the runner option `{ trusted: true }`. The frame and
compiled artifact stay the same.

Both modes reject an empty input, read or match the `pattern[]` header,
and locate the payload at its exact bit offset. A compiled entry checks
the incoming layout against its contract. A fixed-width root needs enough
bits for that layout. In a Bash pipeline, `set -o pipefail` lets the
caller detect a failed stage even if a later command succeeds.

Safe validation checks the following properties of the payload.

- Every encountered union ordinal selects a listed tag.
- The payload describes one complete finite tree.
- At most seven trailing bits remain, all zero.

Trusted ingress transfers those obligations to the producer. A projection
of `.x` may skip a malformed `.y`. Another operation may need to scan
`.y` to locate a later field and reject the same frame. Malformed input
in trusted mode has no portable K result. In particular, an invalid
ordinal need not behave like ordinary failure in ordered choice.

### What each engine can skip

| Path | Work under trusted ingress |
| --- | --- |
| JavaScript interpreter and `k-vm` | Build a lazy root. Determine product witnesses when the header has open products. |
| uVM concrete wire entry, including hosted wire calls | Use known bounds for fixed-width spans. Defer the end of a variable-width span with `UVM_SPAN_LAZY_END` until an operation needs it. |
| Polymorphic wire adapters | Determine the effective pattern, then skip known-width opaque spans and defer eligible trailing spans during adaptation. Output restoration may still need their bounds. |
| Standalone kTVM and uVM commands | The input grammar still consumes a complete value. Trusted invocation skips the outer input padding check. |
| kTVM kernel | Use the fixed payload width when known. Variable-width framing still finds the end of the tree so padding stays outside the input channel. Internal drains can still traverse discarded data. |
| Compiled kVM | Usually materialize the arena tree. A proven Wasm identity can forward a frame with a matching header without converting the tree. |

Skipping a scan does not eliminate input transfer or copying. In particular,
knowing the length of a bit range takes constant time, while copying its
contents into a channel takes time proportional to its length.
[Ingress tests](../tests/test-trusted-wire.mjs) exercise the two policies
on valid frames, invalid choices, bad padding, and empty inputs.

See [textual values](../DOCS/TEXTUAL_VALUES.md),
[codec authoring](../DOCS/CODECS.md#module-contract),
[standalone binaries](../DOCS/STANDALONE.md), and
[file formats](../DOCS/FILE_FORMATS.md) for the surrounding boundaries.
