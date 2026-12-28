# Products in k-wire envelopes

**A K product value has a definite set of fields.** Openness belongs to
a pattern. For example, `{ {} x, {} y } ?{{} x, ...}` produces a product
with exactly two fields. The pattern requires `x` and allows more fields.
The ellipsis introduces no unknown part of the value.

An envelope $(P,v)$ supplies a pattern and a value encoded under it. Its
header $P$ can have open products anywhere. Define the **effective
pattern** $P_v$ by changing each visited open product to a closed product
with the same edges. Retain all other kinds, edges and sharing. Binding a
relation uses $P_v$. In particular, a type constraint can never supply
a missing field of an actual value.

This operation preserves the payload, including every tag ordinal and
bit offset. Applying it twice has the same effect as applying it once.
A [closed document](RELATIONS.md#values-and-documents) is a special case.
It fixes every union and all alternatives as well.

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

## Before unification

On the [wire](../codecs/WIRE_FORMAT.md#payload-bits), the header lists
every field of each product the payload visits. Both product markers
encode exactly that list. An in-memory value can instead be supplied
with a declaration that mentions only some of its fields. The value
then supplies all the additional fields and their layouts, using the
same witness refinement as the encoder.

Consider a relation whose first arm projects a required field.

```k
missing = < .x {} |yes, {} |no > /no;
missing
```

All the following frames have zero payload bits.

| Header $P$ | Value | Effective pattern $P_v$ | Result |
| --- | --- | --- | --- |
| `{}` | `{}` | `{}` | Type error, required `x` is absent |
| `{...}` | `{}` | `{}` | Same type error |
| `{{} x, {} y, ...}` | `{{} x, {} y}` | `{{} x, {} y}` | Ordinary failure. The choice produces `yes` and the final `/no` fails |

A type error prevents the choice from running. This rule applies
recursively. Under `{{...} a}`, the value at `a` is unit. The requirement
`?{{{} x} a}` contradicts the effective pattern `{{} a}`. Unifying the raw
header first would incorrectly add `x` to the inner node.

The distinction matters even for identity. Under `{...}` the empty
product is a valid input and identity returns it with pattern `{}`.

## Preservation for typed structural relations

Write `Fits(S,i,v)` for the following judgment on a finite value `v`
at node `i` of the pattern graph `S`.

1. For a product, `i` is a closed product whose labels equal the domain
   of the map. Every field satisfies the judgment at its child node.
2. For a variant, `i` is an open or closed union listing its tag. The
   payload satisfies the judgment at the selected child.
3. There are no other cases. In particular, a visited free variable
   supplies no layout.

**Witness.** Take $S=P_v$. A well-formed frame gives `Fits(S,root,v)`
by induction on the decoded value. A visited product has exactly the
listed fields by framing, and its node is closed by construction. At
a variant the selected edge remains unchanged. Apply induction to
every field or the selected payload. A shared node visited anywhere
is closed throughout the graph.

Unify `S` with the input of a fresh copy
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

The [wire decoder](../codecs/runtime/prefix-codec.mjs), the
[polymorphic adapter](../codecs/runtime/polymorphic-wire.mjs) and the
[factor](../factorization/README.md) determine the effective pattern
before binding. The walk includes opaque subtrees, unlisted alternatives
and extra fields. Trusted input still needs this information. The wire
reader retains the original bytes for span lookup and recoding.

The [binding operation](PATTERN_OPERATIONS.md#entry-binding) unifies the joint
signature with $(P_v,Y)$ for a fresh variable $Y$. The output root of the
solved graph gives the result pattern. For example, identity has signature
$(X,X)$. An empty product under `{...}` fixes both occurrences of $X$ to
`{}`. Even an evaluator that omits intermediate envelopes can attach this
pattern when it returns the result.

The same rule applies to shared nodes under unselected output tags.
For example, let `r = ?{X x, ...} {} |ok ?<{} ok, X other>;`.
If the value at `x` fixes `X` to `{{} a}`, the result is `{} |ok`
under `<{} ok, {{} a} other>`. The occurrence at `x` determines the
pattern under `other` even though the result never visits it.

A projection can use its field directly. A relation forwarding the whole
product through `{{} x, ...}` must also return `y` if the value contained
it. The carrier can retain the extra fields in a row handle.

## Sources and checks

- The [language paper](../paper/k-paper.tex), [grammar](../parser.jison)
  and [textual value rules](TEXTUAL_VALUES.md#singleton-ambiguity) give
  each product a finite domain. The `open-product` tag in
  [`pattern[]`](../core.k) describes a pattern as data.
- The [evaluator](../run.mjs) constructs closed products. A bare host
  value may lack an envelope. Attached product patterns are refined
  from the actual map at the [host boundary](../object.mjs).
- The [codec](../codecs/runtime/codec.mjs) refines the graph against the
  value. The [wire reader](../ktvm/wire.mjs) distinguishes the supplied
  header from the field layout. The [shared adapter](../codecs/runtime/polymorphic-wire.mjs)
  uses the effective pattern. See the [REPL](REPL.md),
  [codec contract](CODECS.md#module-contract), [uVM paper](../paper/uvm.tex)
  and [boundary fixtures](../tests/helpers/polymorphic-presence.mjs).
- [ProductEnvelope.lean](../formal/ProductEnvelope.lean) proves `fits_effective` for the
  decoded frame model and checks refinement,
  projection and preservation for successful typed paths after unfolding
  calls and selecting successful arms. Its `field_after_prefix` theorem
  stops just before the projection.
- The [pattern proofs](PATTERN_OPERATIONS.md#verification) discharge the
  refinement hypothesis for the structural model. In particular,
  [`bound_input` and `bound_output`](../formal/PatternBinding.lean)
  apply to the minimized solution of the equation between the effective
  input and the signature's input port. Output preservation still
  requires a successful typed path. The compiler and codec implementations
  remain outside the proof.

Run the interpreter and encoder [examples](../tests/code-derivation/product-envelope.mjs)
with Node.js 22 and the proof with Lean 4.19. The final command exercises
the general adapter on kVM, kTVM and uVM for native and Wasm targets.

```sh
node tests/code-derivation/product-envelope.mjs
./formal/check-patterns.sh
node tests/test-polymorphic-boundary.mjs
```
