# Why the closed factor needs no field presence bits

The [envelope rule and preservation argument](../DOCS/PRODUCT_ENVELOPES.md)
apply to both the general adapter and the factor. For an envelope
$(P,v)$, [preparation](wire.mjs) computes $P_v$ before unifying the
original signature with the input. All products reached by the value
now have exact field sets. Unvisited products may remain open.

## Direct fields

A typed projection `.x` requires an edge labelled `x`. At any point
where the projection runs, the product contains that field. The Lean
model proves this by combining [`fits_effective`, `refine` and
`field_after_prefix`](../formal/ProductEnvelope.lean). A missing
required field is a type contradiction before execution. For example,
the two zero-bit inputs with headers `{}` and `{...}` have the same
effective pattern and neither can enter a relation requiring `x`.

The [closed layout](patterns.mjs) therefore keeps a direct edge from
every listed product label to its child representation. Construction
and projection keep their original [instructions](factorize.mjs).
Whole-product forwarding still needs a way to preserve additional fields.

### One handle for the extra fields

For an open product node `d` in the signature, let `L` be its listed
labels. Whenever preparation visits a corresponding closed input product
with labels `A`, unification guarantees that `L` is a subset of `A`.
The factor receives the listed fields and **one additional handle**.
Its entry records `d` and a map from each label in `A` outside `L` to
its source pattern node and half-open span in the retained frame.
An empty map still gets a handle, so the compiled layout is fixed.

Consider this relation from the [factorization tests](../tests/test-factorization.mjs).

```k
copy = ?{X x, ...} { () left, () right };
```

Take the closed input pattern `{bit[] a, bit[] x, {} x_, bit[] z}`,
with `bit[] = <{} 0, {} 1>`, and payload `011`. Offsets in this table
are relative to the payload. The implementation counts from the start
of the frame.

| Field | Bits | Span | Saved under |
| --- | --- | --- | --- |
| `a` | `0` | `[0,1)` | Handle 1, field `a` |
| `x` | `1` | `[1,2)` | Handle 0 for `X` |
| `x_` | Empty | `[2,2)` | Handle 1, field `x_` |
| `z` | `1` | `[2,3)` | Handle 1, field `z` |

The closed input pattern is `{handle[] x, handle[] x_}`. Its private
`x_` carries handle 1. The actual field with that spelling is an extra
field because only `x` occurs in the original signature. The prepared
payload is `10 0110`, the encodings of handles 0 and 1.

Both copies return the same two handles. Each time, restoration looks
up the remainder, walks the **destination** fields in wire order and
recodes each saved span under the corresponding output pattern. Thus
the output payload is `011 011`. Keeping a separate span per extra field
allows `x` to occur between `a` and `z` and retains the zero-bit field
`x_`. If the factor instead projects `.x`, the remainder handle drops
out of the result and restoration has no extra fields to recover.

### Composition at the boundary

For `{} |ok ?<{} ok, {{} x, ...} other>`, the unused `other` edge
provides no evidence about the exact fields of that product. A later
filter can still require `{{} x, {} y}` there. Restoration preserves the
unified output pattern, including these unvisited constraints. See the
[composition example](../DOCS/PRODUCT_ENVELOPES.md#what-the-value-determines).

## Reproduction

Run from the repository root with Node.js 22 and Lean 4.19.

```sh
lean formal/ProductEnvelope.lean
node factorization/check-products.mjs
node tests/test-polymorphic-boundary.mjs
```

The last command exercises the shared adapter on kVM, kTVM
and uVM for native and Wasm targets, including CLI calls. It needs the
backend toolchains. The first two commands check the conditional argument
and the small examples separately.
