# Relations, documents and execution

A binary relation is a set of pairs of values. Consider the K definition

```k
rel = .x /y .z;
```

Which pairs of values belong to `rel`? Write `p[x]` for a field and
`y(q)` for a variant with tag `y` and payload `q`. For compatible
patterns, the answer is

$$
(p,v)\in R
\quad\Longleftrightarrow\quad
\exists q\;\bigl(p[x]=y(q)\ \land\ q[z]=v\bigr).
$$

Reading from the left, follow the path to find the unique related value
whenever it exists. Reading from the right, the same equation describes
every product with the specified value at that path. The other fields of
both products can vary. Nothing in the equation says which value to
supply first.

## Values and documents

A **value** is a finite tree. A product maps a finite set of labels to
values. A variant carries one tag and a value. Write $V(P)$ for the
values of a closed pattern $P$.

A **document** is a pair $(P,v)$ with $P$ closed and $v\in V(P)$.
Every reachable node of $P$ is a closed product or a closed union,
including the nodes below unselected tags. Recursion is allowed.
A fully specified list of bits has a closed pattern even when the list
is empty.

The **signature** derived for an expression has two distinguished roots
$(A,B)$ in one pattern graph. A **closed instance** $(S,T)$ satisfies
the constraints on both roots simultaneously. Every occurrence of a
shared node has the same pattern. Two values of that pattern can differ.

For each such instance the relation specifies a set of successful pairs

$$
R_{S,T}\ \subseteq\ V(S)\times V(T).
$$

On documents the corresponding pair is $((S,p),(T,v))$. The signature
constrains which pairs are possible. The expression determines which
pairs belong. For example, identity and Boolean negation can have the
same two closed patterns and disjoint sets of pairs.

### An open signature with closed instances

The compiler derives this signature for `rel`.

```k
rel = ?{ <{X z, ...} y, ...> x, ... } .x /y .z ?X;
```

The outer product can have more fields, the union more tags, and the
inner product more fields. The same `X` occurs at `z` and at the right
root. Here is one closed instance, using ordinary K filters.

```k
bit[] = < {} 0, {} 1 >;
row[] = { < { bit[] z, {} w } y, {} other > x, {} a };
rel = .x /y .z;
fixed = ?row[] rel ?bit[];
```

With `x` tagged `y`, the related bit is the value at `z`. With `x`
tagged `other`, no bit is related and evaluation fails ordinarily.
A closed left pattern that excludes the tag `y` at `x` is incompatible
with the signature. It gives a type error before evaluation.

### When the right pattern matters

The value equation for `|ok` is simply $v=\mathrm{ok}(u)$. Even with
unit fixed on the left, several closed right patterns admit that pair.

| Closed instance written with filters | Right value | Right payload bits |
| --- | --- | --- |
| `?{} \|ok ?<{} ok>` | `{}\|ok` | empty |
| `?{} \|ok ?<{} error, {} ok>` | `{}\|ok` | `1` |
| `?{} \|ok ?<{} ok, {} retry>` | `{}\|ok` | `0` |

The three right documents differ. A pure K expression has at most one
right **value** for each left value in a fixed instance. Uniqueness of
the complete right **document** also requires fixing its pattern.

A user-facing interface can require closed documents at both ends.
The [wire format](../codecs/WIRE_FORMAT.md) also supports partially
specified envelopes. For instance, `|ok` can leave other tags open,
and an empty list can leave its element pattern free. This is useful
during composition and testing. An envelope $(P,v)$ determines an
[effective pattern](PRODUCT_ENVELOPES.md) $P_v$ before binding. Each
product reached by $v$ fixes its fields, even when $P$ is open there.
Unused alternatives and open unions can keep $P_v$ from being a closed
document pattern.

## Converse

The converse $R^\smile$ contains $(v,u)$ exactly when $R$ contains
$(u,v)$. Its signature exchanges the two roots, retaining all sharing.
Exchanging roots alone gives only the converse's type.

**Variants.** Fix a union $U$ with a tag `x` whose payload pattern is
$S$. The pair $(u,\mathrm{x}(u))$ belongs to `|x` exactly when
$(\mathrm{x}(u),u)$ belongs to `/x`. Thus these operations are converses.
The composition `|x /x` is identity on $V(S)$. The composition `/x |x`
is identity restricted to the `x` case of $U$.

**Products.** Fix a product pattern $P$ with field `x` of pattern $S$.
Write $\pi_x$ for `.x`. Then

$$
\pi_x^\smile=\{(u,p)\in V(S)\times V(P)\mid p[x]=u\}.
$$

Projecting and then taking the converse relates two products exactly
when they agree at `x`. In the opposite order we obtain identity on
the field values that occur in some product of $P$.

For a singleton product the converse is exactly `{ () x }`. With two
bit fields, each bit is related to two products.

```k
bit[] = < {} 0, {} 1 >;
pair[] = { bit[] x, bit[] y };
pick = ?pair[] .x ?bit[];
copy = ?bit[] { () x, () y } ?pair[];
```

Both $(0,0)$ and $(0,1)$ project to $0$, writing the fields in order
`x,y`. The relation `copy` selects just $(0,0)$ for that bit. Although
`copy pick` is identity, `pick copy` changes $(0,1)$ to $(0,0)$.

The informal notation `{ () x, ... }` suggests all possible completions.
More generally `{ f x, ... }` suggests $\pi_x^\smile\circ F$, where $F$
denotes `f`. Both are mathematical shorthand here. K allows the ellipsis
in a **pattern**. A product **expression** must supply every field.

Let $H$ denote the ordinary product `{ f x, g y }`. For a product $p$
with exactly the fields `x` and `y`,

$$
(u,p)\in H
\quad\Longleftrightarrow\quad
(u,p[x])\in F\ \land\ (u,p[y])\in G.
$$

Read from the right, both fields constrain the **same** value $u$.
For `copy`, the constraints are $u=p[x]$ and $u=p[y]$. A product whose
fields differ has no partner in the converse of `copy`.

**Composition.** The K expression `f g` relates $u$ to $w$ when some
$v$ satisfies $(u,v)\in F$ and $(v,w)\in G$. Reading those same pairs
in reverse gives

$$
(G\circ F)^\smile=F^\smile\circ G^\smile.
$$

For `rel`, start with a value at `z`, consider every completion of its
inner product, wrap each with `|y`, then consider every completion of
the outer product at `x`. This describes precisely the first equation
read from the right. The evaluator need not enumerate those completions.

## What execution adds

K evaluates from left to right. Ordered choice `<f, g>` gives priority
to `f`. Even if both arms could succeed, only the first success counts.
For example, on bits `< (), {} |0 >` relates `1` only to `1`. Its
converse therefore excludes the pair $(0,1)$ despite the second arm.

The set of successful pairs alone cannot distinguish ordinary failure
from divergence. For example, `<>` and the recursive definition
`loop = ?X loop ?X;` both have empty success relations. Yet
`< <>, () >` succeeds and `< loop, () >` never reaches identity.
The [rule for ordered choice](SEMANTICS.md#ordered-choice) therefore
uses the ordinary failure set as well.

[Compiler correctness](SEMANTICS.md) requires agreement on these
outcomes as well as on successful pairs. In particular, taking a
converse is a mathematical operation. It makes no promise of a K
expression or an algorithm for executing the relation backwards.
