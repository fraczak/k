# Wire format

A k wire value is a pattern envelope followed by a payload tree encoded under
that pattern:

```text
encode(pattern_value : pattern[]) encode(payload : decoded_pattern)
```

There is no JSON transport container or value-DAG table in this format.
Property-list graphs shown below are host-side inspection notation.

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
canonical label order; graph nodes use canonical discovery order.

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

For a product, encode each field payload in canonical edge order, concatenated
without separators or repeated field names.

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
The decoder rejects truncation, invalid choices, and nonzero trailing padding.

`any` cannot directly encode a payload. The pattern must first be refined with
enough structure for each position reached by the value.

## Witness-derived patterns

Without an explicit pattern, textual k values use these witness rules:

- an empty node becomes a closed product;
- a node with multiple children becomes a closed product;
- a single-child node becomes an open union.

An open product input filter disambiguates a parsed singleton product;
fully closed patterns instead expect the value to already have the right kind.
For example,
`{a:{b:x,c:{}}}` derives:

```json
[
  ["open-union", [["a", 1]]],
  ["closed-product", [["b", 2], ["c", 3]]],
  ["open-union", [["x", 3]]],
  ["closed-product", []]
]
```

Finite closed subgraphs are collapsed from the leaves upward when their kinds,
labels, and children agree. Open nodes retain distinct positions and their
constraints. This is graph normalization of the pattern, not compression of
repeated payload subtrees.

When encoding an enveloped runtime `Value`, `encodeToWire` uses the carried
pattern by default, or an explicitly supplied compatible pattern. Open or
incomplete patterns are refined against the value; closed graphs are
canonicalized and encoded directly.

## Navigation and runtime values

`/tag` reads a choice code and continues into the matching payload.
`.field` locates the field in the pattern and decodes or skips preceding
children. The base format has no field-offset index or back-references.

Recursive graphs are encoded by following the finite payload tree, not by
unrolling the pattern into a table of value nodes. The in-memory evaluator
carries the selected subpattern through projections and constructs envelopes
for new products and variants.

`decodeWire` returns a bitstream-backed lazy value view (`{ eager: true }`
materializes an eager tree, `{ trusted: false }` validates the entire packed
payload upfront before returning the lazy view, and `{ trusted: true }` skips
upfront payload validation). These are implementation choices over the same wire
representation.

## Ingress validation: safe and trusted modes

Every `k-wire` consumer supports two ingress policies over the same wire format
and the same compiled artifacts (`.ko`, `.kvm`, `.ktvm`, `.wasm`, and native
executables):

- **`safe` mode (default):** For untrusted external inputs (files, network
  streams, foreign encoders). Validates the entire frame upfront before
  producing an output.
- **`trusted` mode (`--trusted` on CLIs and standalone binaries, or
  `{ trusted: true }` in host APIs):** For internal composition such as Unix
  pipelines `P_1 | P_2` where the producer is already a K program or K codec.
  Trusts that payload bits are syntactically well-formed under the frame's
  declared pattern header.

### What both modes always check

`trusted` mode is **not** headerless raw memory access. Both `safe` and
`trusted` modes always enforce:

1. **Non-empty stream and buffer bounds:** A `0`-byte input (`EOF`) is always
   rejected cleanly. In a pipeline `P_1 | P_2`, if `P_1` fails with K partial
   undefinedness ($\bot$), `P_1` writes `0` bytes to `stdout` and exits with a
   non-zero status; `P_2` sees `EOF` and rejects cleanly without out-of-bounds
   reads. Fixed-width schemas also check that at least `hdr_bits + fixed_bits`
   bits are present. (In POSIX shells, enable `set -o pipefail` so `P_1`'s exit
   status is preserved.)
2. **Leading `pattern[]` header and schema compatibility:** Every frame begins
   with `encode(pattern_value : pattern[])`. Even in `trusted` mode, the
   consumer decodes (or prefix-matches) the header both to verify that the
   incoming schema satisfies the compiled input contract and to determine the
   exact bit offset `hdr_bits` where payload bit `0` starts.

| Frame property | `safe` (default) | `trusted` (`--trusted`) |
| --- | --- | --- |
| Non-empty input (`EOF`) and buffer bounds | Checked | Checked |
| Well-formed `pattern[]` header and contract compatibility | Checked | Checked |
| Exact `hdr_bits` payload bit offset | Computed | Computed |
| Union choice ordinals `< n` in **all** branches (including unused fields) | Validated upfront | Trusted |
| Complete finite payload tree and `< 8` trailing bits | Validated upfront | Trusted |
| Zero trailing byte-alignment pad bits (`0..7` bits) | Validated upfront | Trusted |

### Behavior on malformed payload bits in `trusted` mode

Passing `--trusted` transfers the payload well-formedness obligation to the
upstream producer. All runtimes remain memory-safe (no out-of-bounds buffer
reads), but observable behavior on corrupted payload bytes differs from `safe`
mode:

- **Uninspected subtrees and trailing pad bits are not checked:** A projection
  such as `{ .x }` on `{ x, y }` succeeds without scanning `.y`, even if `.y`
  contains an out-of-range union ordinal, a truncated tail, or nonzero trailing
  padding bits.
- **Inspected out-of-range union ordinals behave as runtime data:** In a union
  whose tag count is not a power of two (for example, 3 tags encoded in 2 bits,
  where ordinal `3` is unused), `safe` mode rejects ordinal `3` at the boundary
  before evaluation. In `trusted` mode, a `/tag` test on an inspected value
  simply fails to match (triggering ordinary K partial failure or taking a
  fallback choice branch).

Keep `safe` mode at every external trust boundary.

### How each runtime uses `trusted` mode

Because `safe` vs. `trusted` is a boundary policy rather than a separate wire or
object format, each engine exploits `trusted` mode according to its internal
value representation:

| Engine / target | `safe` ingress | `trusted` ingress |
| --- | --- | --- |
| JS evaluator (`k --engine=js-interpreter`) and JS `kVM` (`k-vm`) | `validatePackedPayload` scans the full payload, then constructs a lazy bitstream view | Skips `validatePackedPayload`; constructs the lazy root view in $O(\lvert\text{header}\rvert)$ ($O(1)$ in payload size) |
| UVM (`uvm-wasm`, `uvm-native`, `uvm-compile`, hosted `uvm_wire_instance_run*`) | `uvm_scan_payload` validates all ordinals, tree completion, and zero pad bits upfront | $O(1)$ payload ingress: fixed-width roots slice `[hdr_bits, hdr_bits + fixed_bits)`; variable-width roots use a lazy `TAG_SPAN` (`UVM_SPAN_LAZY_END`) resolved on demand via `split_cache` only if copied whole to output, wrapped into `TAG_PACKED`, or passed to a `@kernel` |
| Polymorphic handle adapter (`k`, `k-wasm-run`, `k-native-run`, direct live polymorphic Wasm) | Intersects header with contract, scans every opaque/extra subtree, and checks zero pad bits | Intersects header with contract; jumps fixed-width opaque/extra subtrees in $O(1)$, defers trailing variable-width opaque spans until output restoration, and skips pad checks |
| kTVM (`ktvm/` JS, Wasm, native LLVM) | Framing DPDA validates and copies exact payload bits into `root_in`, verifying `< 8` zero pad bits | Fixed-width schemas slice `fixed_bits` directly into `root_in` in $O(1)$ without running the framing DPDA (internal `drain` / `drain_guard` nodes still step discarded channels); variable-width schemas still run the framing DPDA so `root_in` excludes `0..7` pad bits (required by channel `dup` and `drain_guard`), skipping the zero-pad check |
| Compiled kVM (`k-wasm`, `k-llvm`, `kvm-compile`) | Decodes full pointer tree into arena memory and checks zero pad bits (or validates full payload on `wireIdentity`) | Pointer-tree materialization remains $O(\lvert\text{input}\rvert)$, skipping upfront packed-payload validation and trailing pad checks (`wireIdentity` Wasm modules forward matching headers in $O(\lvert\text{header}\rvert)$) |

See [textual values](../DOCS/TEXTUAL_VALUES.md),
[codec authoring](../DOCS/CODECS.md),
[standalone binaries](../DOCS/STANDALONE.md), and
[file formats](../DOCS/FILE_FORMATS.md) for the surrounding boundaries.
