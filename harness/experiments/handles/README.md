# From a polymorphic selection to a foreign call

How much does a compiled relation need to know about `X`? The answer
depends on whether the relation selects a value or inspects its contents.
The [representation proposal](../../../DOCS/FOREIGN_RELATIONS_DESIGN.md#representation-contracts)
makes that distinction explicit.

Run the checks from the repository root.

```sh
node harness/experiments/handles/run.mjs
```

## Selection

```k
list[X] = < {} nil, { X car, L cdr } cons > = L;
second = ?list[X] /cons .cdr /cons .car ?X;
second
```

To find the second element, the machine needs to distinguish `cons` from
`nil` and follow two fields. It never examines either element. The adapter
has a different job. On k-wire it needs the concrete pattern to locate the
end of the first element and to give the result its correct envelope.

[The adapter](adapter.mjs) compiles the polymorphic planner's body once
with a private live reference type for `X`. Each invocation gives every
occurrence of `X` a slot. The same Wasm instance handles both cases.

| Input | One slot refers to | Result on success |
| --- | --- | --- |
| An enveloped k-wire list | A span in the retained frame and its pattern node | A new envelope for the selected value |
| A list supplied by the host | A live reference of the declared resource type | A new owner of the selected resource |

For two elements, the adapter constructs the same words in both cases.

```text
cons  present  #0  present  cons  present  #1  present  nil
   0        1   0        1     0        1   1        1    1
```

These are internal transfer words before the live session assigns leases.
The numbers `#0` and `#1` index occurrences for this call. They have no
meaning in an external k-wire frame. The test compares output frames byte
for byte with the standard [polymorphic adapter](../../../uvm/live-polymorphic.mjs).

## A one-field product leaves the payload unchanged

[The byte check](byte.mjs) compares [two patterns built from the core
library](../../../core.k) and compiles the projection `.byte .7` to Wasm.

| Input pattern | Payload | uVM wire classification | Current live transfer |
| --- | --- | --- | --- |
| `?byte[]` | 8 bits | Immediate | 8 words |
| `?{ byte[] byte }` | 8 bits | Immediate | 8 words |

All 256 payload pairs agree bit for bit. The projection returns the
original field `7` in every case. The wrapper changes the pattern's
canonical name and therefore which pattern the context can name.
The same field remains accessible under the wrapper.

The count of live words comes from one variant ordinal per bit. The
wire classification describes how the machine can hold a small value
internally. The two measures concern different parts of the execution.
A single lease word for a resource also entails host storage and lifetime
management. The experiment measures layouts and verifies results. It
does not time these alternatives.

## A call that does inspect X

The [addition contract](../../../foreign/examples/add.txt) requires
`example.org/Vector@1`. Its [provider](../../../foreign/examples/functions.mjs)
works on `Int32Array` views. The host can already own such a view. To get
one from k-wire, this experiment explicitly chooses the
[integer list codec](../../../codecs/int.mjs), checks the selected pattern
and the signed 32-bit range, and allocates a view. Export reverses that
conversion. No vector encoding follows from `X`.

For example, selecting from `[[2147483648],[2,3]]` leaves `[2,3]` to
convert. Reversing the list still gives a valid K result. Only the attempt
to convert `[2147483648]` to the provider's representation fails.

A second Wasm artifact links the planned body of `second` into this
composition. The canonical name comes from the
[allocating binding](../../../foreign/examples/add-allocating.kv).

```k
{ .items second dst, .src src }
{ @NK7nEbJzdTzP3wGDD8tzYBzDjEQAGSXUrGb6MJUuAFnS /ok dst, .src src }
@NK7nEbJzdTzP3wGDD8tzYBzDjEQAGSXUrGb6MJUuAFnS /ok
```

Here the compiler knows that `X` is the provider's resource type. The
live compiler rejects this composition if the elements are still generic
slots or wire spans. With the correct layout, one execution selects
`[2,3]`, adds `[1,2]` twice and produces `[4,7]`. The second invocation
borrows the exact view `[3,5]` returned by the first. No intermediate
k-wire conversion occurs. The standalone selector can then select the
newly allocated result, which has no span in the original frame.

The round-trip check imports the selected K list `[2,3]` and a second
K list `[1,2]`, supplies their live references to the composition and
exports the final view. The resulting envelope matches the encoding of
`[4,7]` byte for byte. This path pays for conversion at both boundaries.

[The checks](run.mjs) distinguish a short list, which yields no result
before either call, from unequal lengths, where the first call returns
`unsuccessful` and the K match `/ok` fails. A stale, cross-session or
wrongly typed handle raises a boundary error. The checks also cover
overlapping views, repeated references, signed wraparound and disposal.

## Scope

The selection and foreign-call checks use one list pattern with one
variable and synchronous imports. The harness reuses the live session,
the compiler and the example context reader. It links the planned
selector and supplies the import layout itself. Direct live lowering of
the original pattern filters and automatic binding from a context file
remain outside the experiment. The standard wire adapter still requires
a result span from its own input frame.
