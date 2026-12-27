# Products in k-wire envelopes

**A K product value has a definite set of fields.** Openness belongs to
a pattern. For example, `{ {} x, {} y } ?{{} x, ...}` produces a product
with exactly two fields. The pattern requires `x` and allows more fields.
The ellipsis introduces no unknown part of the value.

**Assumption for a receiver.** In the original incoming envelope, every
product reached by the payload has a closed product node with exactly the
fields of that product. The default [wire encoder](../codecs/WIRE_FORMAT.md#witness-derived-patterns)
establishes this condition. The general wire interface also admits frames
from other producers that do not establish it.

## What the value determines

At a product, follow every field. At a variant, follow only the selected
tag. This walk visits finitely many occurrences even if the pattern
graph is recursive. A node is visited if **any** occurrence reaches it.
The number of payload bits is irrelevant. Unit visits a product node
and consumes zero bits.

When a pattern needs refinement, the default encoder first collects
occurrences over the whole value.
For each visited product, all occurrences must agree on the field set.
The encoder checks the declared requirements, records the actual fields
and closes the node. An unvisited product keeps its original constraints.
Its children may still be refined through shared edges.

```k
r = {} |ok ?<{} ok, {{} x, ...} other>;
s = ?<{} ok, {{} x, {} y} other> ();
r s
```

The result of `r` selects `ok`. There is no occurrence of the product
under `other` to establish whether `y` is present. Its pattern remains
`{{} x, ...}`, so `s` can refine it to `{{} x, {} y}`. Closing it to
`{{} x}` would make the two patterns incompatible. Inserting a wire
round trip between these calls must preserve both the result and its
envelope.

Now consider a shared node.

```k
{ {} |ok a, { {} x, {} y } b }
?{ <{} ok, {{} x, ...} = P other> a, P b }
```

The edge `other` is unused, but `b` visits `P`. That occurrence fixes
the fields of `P` to `x` and `y` at both positions. Similarly, under
`<{X car, L cdr, ...} cons, {} nil> = L` an empty list leaves the
`cons` product open and `X` free. A nonempty list determines their
layouts even though the final occurrence of the union selects `nil`.

## Why the assumption concerns the original envelope

The [wire format](../codecs/WIRE_FORMAT.md#payload-bits) uses exactly
the fields listed in the incoming header at each product, including a
product marked open. Unification can add a requirement to an open
pattern. It cannot add a field to the value already received.

```k
missing = < .x {} |yes, {} |no > /no;
missing
```

The input requirement for `x` follows from the projection. All three
frames below carry zero payload bits.

| Incoming pattern | Fields in the value | Outcome |
| --- | --- | --- |
| `{}` | None | Type error. Unification fails before evaluation. |
| `{...}` | None | Unification adds the requirement. The projection fails, the second arm produces `no`, and `/no` returns unit. |
| `{{} x, {} y}` | Both `x` and `y` hold unit | The first arm succeeds with `yes`. The final `/no` fails, giving ordinary undefinedness. |

The second frame is possible through the explicit
`preserveOpenProducts` option, a codec that supplies an open header or
a low-level frame writer. Closing this incoming header silently would
change the outcome. A type error cannot select a fallback.

Checking only the root misses nested products. For example, under
`{{...} a}` the value at `a` is an empty map. Applying
`?{{{} x} a} .a .x` closes that node during unification and lists
`x`, yet the projection still fails. Checking only the kinds in the
unified graph would also miss this case.

More generally, a visited open product admits a projection path that
can fail this way. Follow the finite path to it using field projections
and tests for the selected tags. Append a projection of a fresh label.
The path requires only edges already present up to that last step.
The open node admits the new requirement, but the actual map lacks the
field. A particular relation such as identity can safely accept a
wider domain.

## Preservation for typed structural relations

Write `Fits(S,i,v)` for the following judgment on a finite value `v`
at node `i` of the pattern graph `S`.

1. For a product, `i` is a closed product whose labels equal the domain
   of the map. Every field satisfies the judgment at its child node.
2. For a variant, `i` is an open or closed union listing its tag. The
   payload satisfies the judgment at the selected child.
3. There are no other cases. In particular, a visited free variable
   supplies no layout.

Suppose `Fits(S,root,v)` holds. Unify `S` with the input of a fresh copy
of the relation's joint signature. A contradiction is a type error.
On success, assume the expression ports and instantiated calls satisfy
the [structural typing equations](TYPE_DERIVATION.md#local-constraints)
in the solved graph.

**Refinement.** Unification preserves each closed product's exact labels.
It preserves union nodes and listed edges with their corresponding
children. By induction on the value, every field still fits at a product
and the selected child still fits at a variant. Thus the input fits at
its solved port. A union ordinal may require recoding on the wire.

**Projection.** The input port of `.x` requires a product listing `x`.
By the judgment the map has that field and its value fits at the output
port. A tag test such as `/a` can still fail.

**Preservation.** Induct on a finite successful evaluation.

| Operation | Why the result fits |
| --- | --- |
| Identity or discharged filter | The value and port are unchanged. |
| Unit or product construction | The output port is closed with exactly the constructed fields. Apply induction to each branch. Unit has no branches. |
| Projection | Apply the projection result above. |
| Variant construction | The output union lists the chosen tag with the input port as its child. |
| Successful tag test | Take the payload judgment at the selected child. |
| Composition | Apply the first result at the common port, then the second. |
| Ordered choice | The successful arm shares the choice's input and output ports. |
| Call, including mutual recursion | Use the smaller derivation of the body at its instantiated ports. |
| Empty relation | There is no successful evaluation. |

Every reached projection therefore finds its field, even when a later
operation fails. On success, rooting the solved graph at the output
gives the same judgment for the result. This reasoning requires no
termination guarantee and no induction on a possibly cyclic graph.

## Consequences for implementations

The REPL starts with unit under `{}`. The assumption propagates through
a chain of successful typed structural calls whose writers preserve the
solved output patterns. A receiver importing a new frame must either
rely on the producer or check the original envelope while walking the
payload, including any subtree later carried by a handle.

Under this assumption a compiler can omit the private presence tag in
a field slot `<{} absent, D present>` and use `D` directly. This
simplification must apply consistently to the compiled body and both
wire transformations. The original joint signature stays intact.
Additional fields still matter. A relation forwarding the whole product
through `{{} x, ...}` must return `y` too if the input contained it.

The general [polymorphic adapter](STANDALONE.md) supports explicit
open product headers and can still need presence tags. Introducing
genuinely incomplete product values in a future language would require
definitions of their construction, projections and encoding, and a new
preservation argument.

## Sources and checks

- The [language paper](../paper/k-paper.tex), [grammar](../parser.jison)
  and [textual value rules](TEXTUAL_VALUES.md#singleton-ambiguity) give
  each product a finite domain. The `open-product` tag in
  [`pattern[]`](../core.k) describes a pattern as data.
- The [evaluator](../run.mjs) constructs closed products. A bare host
  value may lack an envelope. The [converged API](../object.mjs) can
  attach a static open pattern to a complete map.
- The [codec](../codecs/runtime/codec.mjs) refines the graph against the
  value. The [wire reader](../ktvm/wire.mjs) distinguishes the supplied
  header from the field layout. The [shared adapter](../codecs/runtime/polymorphic-wire.mjs)
  consults the original header. See the [REPL](REPL.md),
  [codec contract](CODECS.md#module-contract), [uVM paper](../paper/uvm.tex)
  and [boundary fixtures](../tests/helpers/polymorphic-presence.mjs).
- [ProductEnvelope.lean](../formal/ProductEnvelope.lean) checks refinement,
  projection and preservation for successful typed paths after unfolding
  calls and selecting successful arms. Its `field_after_prefix` theorem
  stops just before the projection. The typing and refinement laws are
  hypotheses. The proof does not verify the compiler, unifier or codec.

Run the interpreter and encoder [examples](../tests/code-derivation/product-envelope.mjs)
with Node.js 22 and the proof with Lean 4.19. The final command exercises
the general adapter on kVM, kTVM and uVM for native and Wasm targets.

```sh
node tests/code-derivation/product-envelope.mjs
lean formal/ProductEnvelope.lean
node tests/test-polymorphic-boundary.mjs
```
