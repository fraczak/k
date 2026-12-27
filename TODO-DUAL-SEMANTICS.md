# Dual semantics for K

**Research question.** Can one K expression specify all admissible pairs of
values and also serve as a program that computes a preferred answer? When
does the program implement the specification exactly?

K was originally conceived as a specification language for formal
verification, with nondeterminism and observable actions. Start here with
pure value construction. Even without actions, constructing a value once
and using it twice differs from constructing it twice.

```k
f = < |a, |b >;
shared = f { () left, () right };
separate = { f left, f right };
```

Write $a$ and $b$ for the two tagged units above, and list product fields in
the order `left`, `right`. On unit, the proposed relational reading of
`shared` admits $(a,a)$ and $(b,b)$. The reading of `separate` also admits
$(a,b)$ and $(b,a)$. The current evaluator returns $(a,a)$ for both.
Section 5 turns this observation into a characterization of functionality.

This is a research proposal. The [current K semantics](DOCS/SEMANTICS.md)
and [evaluator](run.mjs) supply the operational reading to compare against.
No new source syntax is assumed. The two readings and the operation
connecting them are as follows.

| Notation | Meaning |
| --- | --- |
| $\mathcal R_e=(R_e,\prec_e)$ | Specification. All admissible pairs, with priority. |
| $\mathcal F_e=C(\mathcal R_e)$ | Functional view. Retain the first pair for each left value. |
| $\mathcal E_e$ | Execution. The graph of successful results of the current left-to-right rules. |

The order is a candidate for the recursion-free fragment. Section 6
explains the problem of extending it to recursion. The underlying
relation $R_e$ is defined in both cases.

The first goal is soundness, $\mathcal E_e\subseteq R_e$. The stronger
goals $\mathcal E_e=\mathcal F_e$ and $\mathcal E_e=R_e$ require separate
hypotheses. We compare graphs here. Section 6 treats failure and divergence.

## 1. Values, documents and signatures

A **value** is a finite tree. A product is a finite map from labels to
values, with unit `{}` the empty map. A variant $t(u)$ carries a tag $t$
and a value $u$. A **document** is $(P,u)$ with $P$ a closed pattern and
$u\in V(P)$, where $V(P)$ is the set of finite values of $P$. A closed
pattern may be recursive. Every reachable node is a closed product or
closed union, including those below unselected alternatives.

The [signature](DOCS/TYPE_DERIVATION.md) of an expression has two roots
$(A,B)$ in one graph. A closed instance $(S,T)$ satisfies the constraints
at both roots together. Sharing a pattern imposes equality of patterns.
Sharing a constructed value imposes equality of values.

Fix a consistent closed typing of all expression ports for the equations
below. Put $X=V(S)$ and $Y=V(T)$. Then $R_e\subseteq X\times Y$. On
documents the corresponding pair is $((S,x),(T,y))$. Quantify the laws
over such typings. The signature alone need not determine $T$ from $S$.
For example, `|ok` on unit admits both `<{} ok>` and `<{} error, {} ok>`
on the right. The same right value gives two different documents.

Open patterns make this family of closed instances useful. For example,

```k
rel = .x /y .z;
```

has the joint pattern `({ <{X z, ...} y, ...> x, ... }, X)` up to variable
renaming. In every compatible instance,

$$
(p,v)\in R_{\mathrm{rel}}
\iff \exists q\; (p[x]=y(q)\land q[z]=v).
$$

Here `y` is a tag. Reading from the right allows all compatible completions
of both products. Each completion has a definite set of fields. The
[wire format](DOCS/PRODUCT_ENVELOPES.md) also admits partially specified
envelopes. Their representation is outside these value equations.

## 2. The underlying relation

For a relation $F$ write $F(x)=\{y\mid (x,y)\in F\}$. In equations for
`f`, `g` use $F=R_f$ and $G=R_g$. Composition $G\circ F$ reads right to
left. K writes the same composition `f g`.

| Expression | Related right values for a left value $x$ |
| --- | --- |
| `()`, `?P` | $\{x\}$ once the fixed typing has discharged the filter |
| `{}` | The singleton containing unit |
| `<>` | $\varnothing$ |
| `.l` | $\{x[l]\}$ for a product with field `l` |
| `\|t` | $\{t(x)\}$ |
| `/t` | $\{u\mid x=t(u)\}$ |
| `f g` | $\bigcup_{y\in F(x)} G(y)$ |
| `< f, g >` | $F(x)\cup G(x)$ |
| `{ f l, g r }` | All products with exactly fields `l`, `r` independently chosen from $F(x)$, $G(x)$ |

A general product requires one successful witness for each field on the
same $x$. Its empty case gives unit. A call uses the relation at the
callee's instance. For mutual recursion take the least simultaneous
fixed point under inclusion. Equivalently, admit the pairs with finite
derivations. Each successful rule uses finitely many positive premises,
so the union of finite unfoldings from the empty relations suffices.

**Converse.** Write $F^\smile=\{(y,x)\mid(x,y)\in F\}$. Exchange the two
roots of the signature and keep their sharing. At matching types, `|t`
and `/t` are converses. Wrapping then testing is identity. Testing then
wrapping is identity restricted to the `t` case.

For $\pi_l$ denoting `.l` on a product pattern $P$,

$$
\pi_l^\smile(u)=\{p\in V(P)\mid p[l]=u\}.
$$

For a singleton product this is `{ () l }`. For a larger product the
informal `{ f l, ... }` means $\pi_l^\smile\circ F$. The ellipsis permits
all completions. K currently permits it in a pattern only. Conversely,
reading an ordinary product `{ f l, g r }` from the right requires a
common witness in $F^\smile(p[l])\cap G^\smile(p[r])$.

The law $(G\circ F)^\smile=F^\smile\circ G^\smile$ follows by retaining
the same intermediate witness. All laws in this section concern sets of
pairs. They do not yet assert equality of priorities or of executions.

## 3. Priority and covering

Equip the set of pairs with a strict total order $\prec$. For each $x$,
the pairs with left value $x$ form its fibre. The first pair covers all
later pairs of that fibre.

$$
C(R,\prec)=
\{(x,y)\in R\mid \nexists z\; (x,z)\prec(x,y)\}.
$$

This graph is single-valued. To select an answer whenever one exists
requires a least pair in each nonempty fibre. Totality alone does not
ensure this for infinite fibres. The order expresses priority among
possible observations. It need not follow label order, wire encoding or
the time at which a computation finishes.

**Choice.** Place every pair of `f` before every pair of `g`, retaining
each internal order. When both contain the same pair, keep its earliest
occurrence. The underlying relation is union. Covering chooses from `f`
whenever its fibre has a first pair, even if `g` supplies other answers.

**Converse.** Transport the order along $(x,y)\mapsto(y,x)$. For
`< |a, |b >` the pair $(x,a(x))$ covers $(x,b(x))$. After transposition
the two left values differ. Both pairs are visible. Hence in general

$$
C(\mathcal R^\smile)\ne C(\mathcal R)^\smile.
$$

In this example the converse has the value behaviour of `< /a, /b >`.
Covering first would lose the `b` case. A global order also compares
pairs with *different* left values. Such comparisons can become observable
after transposition.

### A candidate order for expressions without recursion

We need a concrete hypothesis to test. The following construction gives
a total order even when a closed pattern admits infinitely many values.

1. Order primitive pairs by their left values, for instance by tree size
   and then lexicographically by a fixed unambiguous tree notation.
   At a fixed closed pattern only finitely many trees have each size.
2. For choice use the order above. For `f g` order witnesses
   $((x,y),(y,z))$ lexicographically by the pair of `f` first, then the
   pair of `g`. Project to $(x,z)$ and keep the earliest witness per pair.
3. For a product order the tuples of field witnesses lexicographically
   in source field order, requiring the same left value in every field.
   Use the primitive rule for unit. Expand nonrecursive calls.

These finite sums, lexicographic products and restrictions of well-orders
are well-ordered. Keeping least representatives therefore makes sense.
For forward covering only the orders within fibres matter.

**Test of the candidate.** Write $\ast$ for unit. Suppose $a(\ast)$
precedes $b(\ast)$ in the chosen tree order. On a union of those two
unit cases, `< /b, /a >` puts the
`b` pair first. Prefixing `()` reorders the pairs by the left value
under the proposed composition rule, so `a` comes first. Forward answers
agree, yet covering the converses distinguishes them. Thus this particular
global order fails the left identity law for ordered relations. Keep the
law for underlying relations. Finding an order compatible with the
desired algebra, or specifying which observations should be identified,
is an open problem.

## 4. Execution as an approximation

For a well-typed pure call write $O_e(x)$ for its ideal operational
outcome. It is a success with a value, ordinary failure or divergence.
Only success contributes a pair to $\mathcal E_e$. Neither failure nor
divergence is a K value. Schema contradictions, invalid frames and finite
machine limits are outside this model.

Use the primitive operations of Section 2. A tag mismatch fails. In `f g`
commit to the result of `f` before running `g`. In a product evaluate
fields on the same input in source order, stopping at the first failure
or divergence. In `< f, g >` try `g` on the original input only after
ordinary failure of `f`. A call evaluates its body.

**Soundness for these rules.** $\mathcal E_e\subseteq R_e$, including
recursive calls. Induct on a finite successful evaluation. A primitive
supplies its own pair. A composition supplies an intermediate value, a
product supplies all field witnesses, and a choice supplies the successful
arm. A call adds one unfolding. Every step constructs a finite relational
derivation. This argument concerns the mathematical rules. Compiler
correctness is a separate obligation.

### Where covering takes place

Use unit on the left. In the table $\ast$ denotes unit, $a,b$ denote tagged
units and $y,n$ denote unit tagged `yes` and `no`. The middle column uses
the candidate order from Section 3, restricted to this input.

| K expression | All right values in priority order | Cover | Execution |
| --- | --- | --- | --- |
| `< \|a, \|b >` | $a,b$ | $a$ | $a$ |
| `< \|a, \|b > /b` | $\ast$ | $\ast$ | failure |
| `< \|a /b, \|b /b >` | $\ast$ | $\ast$ | $\ast$ |
| `< (< \|a, \|b > /b \|yes), \|no >` | $y,n$ | $y$ | $n$ |

In row two, `/b` rejects the committed `a`. In row three the test is
inside the choice, so failure permits the other arm. On the unit instance
rows two and three even have the same ordered singleton relation.
Consequently **no operation on the final ordered pairs alone recovers
current execution for every expression**. Row four shows that a successful
execution can also differ from the preferred answer. In particular
$\mathcal E_e\subseteq\mathcal F_e$ fails in general. Approximation here
means inclusion in the full set of admissible pairs.

### Exactness criteria

**Functionality of the whole relation.** If $R_e$ is a partial function,
soundness implies that every returned answer is the unique admissible
one. Then $\mathcal E_e=R_e$ exactly when their domains agree. Row two
shows why functionality alone gives no such domain guarantee.

**Local criterion for composition.** Assume the two subexpressions
terminate on the inputs in question and already compute their respective
covers. Assume every relevant nonempty fibre has a first pair. For
$F(x)\ne\varnothing$ let $y_0$ be its preferred answer. With the
lexicographic order of Section 3, execution of `f g` agrees with the
cover of the composition at $x$ exactly when

$$
F(x)\cap\operatorname{dom}(G)\ne\varnothing
\quad\Longrightarrow\quad
y_0\in\operatorname{dom}(G).
$$

The full composition uses the first intermediate value that admits a
continuation. Execution tries only $y_0$. If it admits one, both select
the same first result there. If none admits one, both graphs are empty
at $x$. An empty $F(x)$ also gives agreement.

**Sufficient condition for a whole expression.** In the recursion-free
fragment, impose this criterion at every composition for every admissible
input. Then $\mathcal E_e=\mathcal F_e$ by structural induction. Choice
selects the first nonempty arm. A product has a witness exactly when
every field does, and the tuple of first witnesses is first. The
criterion supplies the composition step. In particular, if every
subexpression is functional, the criterion holds automatically and
$\mathcal E_e=\mathcal F_e=R_e$. This sufficient condition can be
weakened. A continuation may accept every alternative.

## 5. A value law characterizing functionality

Let $\Delta_X$ be the diagonal relation from $X$ to $X\times X$, written
`{ () left, () right }`. Identify the two labelled fields with coordinates.
For $F\subseteq X\times Y$, the product $F\times F$ acts independently
on the two coordinates. Then

$$
F\text{ is a partial function}
\quad\Longleftrightarrow\quad
\Delta_Y\circ F=(F\times F)\circ\Delta_X.
$$

**Proof.** At $x$ the left side gives $\{(y,y)\mid y\in F(x)\}$.
The right side gives $F(x)\times F(x)$. They agree exactly when $F(x)$
has at most one element, including the empty case.

The two sides are `shared` and `separate` from the opening example.
This law concerns equality of value pairs. It gives a precise condition
for replacing repeated independent construction with reuse of one result.
Equality of priorities, termination and observable actions each require
their own argument.

## 6. Recursion and the meaning of absence

```k
loop = ?X loop ?X;
fail_first = < <>, () >;
loop_first = < loop, () >;
```

The least relations of `loop` and `<>` are both empty, with a unique
order. Yet `fail_first` succeeds and `loop_first` diverges. An evaluator
that has only the ordered pairs of the arms cannot distinguish the two.
The local notion of ordinary failure matters even for an empty fibre.

For the operational reading, one can order outcomes by information.
Divergence is the bottom approximation, below ordinary failure and
each successful value. The latter outcomes are mutually incomparable.
Start recursive calls at bottom and iterate the strict execution rules.
A finite observation persists at all greater unfolding depths. Choice
waits for the first arm to report failure before using the second.
Take the pointwise supremum of these approximations. An input left at
bottom at every depth diverges in the ideal semantics.

For specification priority, consider `r = ?X < r, () > ?X;`. Each finite
success uses identity after some number of recursive choices. Preferring
the first arm puts the derivation with one more unfolding ahead of each
such derivation. There is no first derivation, although the fibre of
distinct results is a singleton. We must distinguish order on pairs
from order on their witnesses before extending Section 3 to recursion.

## 7. Optional extension to actions

The original motivation included interaction along independent dimensions.
Let $A_i$ be an alphabet for aspect $i$ and let

$$
M=A_1^*\times\cdots\times A_n^*.
$$

An observation is a tuple of finite words. Multiplication concatenates
componentwise, with identity $\mathbf 1=(\varepsilon,\ldots,\varepsilon)$.
Two observations affecting disjoint coordinates commute. The tuple
retains order within each coordinate and forgets cross-coordinate timing.

Consider $L_e\subseteq X\times M\times Y$. A triple $(x,m,y)$ records
a successful interaction with observation $m$. A candidate sequential
composition pairs $(x,m,u)$ and $(u,n,y)$ to give $(x,mn,y)$.

- Forget the actions by projecting to $(x,y)$.
- Forget the values by projecting to $m$.
- Embed a pure relation by attaching $\mathbf 1$ to every pair.

For a functional operation emitting one letter per call, `shared` emits
it once. Under a policy that records each occurrence independently,
`separate` emits it twice. The value law still holds after erasing actions.
A model for synchronization must specify how product observations combine,
which occurrences synchronize, and whether failed or diverging computations
leave observations. Successful triples alone record none of those failed
or infinite histories. Defer these choices until the pure theory is clear.

## 8. Work programme

1. [ ] **Fix the laws of ordered relations.** Compare a global order on
   pairs with orders local to each fibre. Check identities, associativity,
   converse involution, reversal of composition and distributivity over
   choice at each proposed equality. Include the identity test of Section 3.
2. [ ] **Characterize safe early covering.** Derive necessary and sufficient
   conditions for an entire expression, allowing a surrounding context to
   hide local losses. Distinguish preservation of possible answers,
   preferred answers and definedness. Start with the four rows of Section 4.
3. [ ] **Extend priority to recursion.** Test distinct pairs, repeated
   witnesses and infinite descending priorities separately. Relate finite
   unfoldings to both fixed points. State exactly when preferred answers
   exist and when an evaluator can find them.
4. [ ] **Lift the results to polymorphic documents.** Quantify over joint
   closed instances. Check whether the observed pairs depend on choices of
   hidden intermediate patterns. Study converse before and after fixing
   the two boundary patterns.
5. [ ] **Compare interpretations.** Specify the obligations of committed
   execution, backtracking, exhaustive enumeration and reverse evaluation.
   Separate finding some witness, finding the first, enumerating every
   witness and recognizing an empty fibre. Infinite search may separate
   these objectives.
6. [ ] **Return to actions.** Choose observers and a product synchronization
   rule. Revisit the diagonal law under those observations.

The first deliverable is a set of laws and separating examples for the
pure, recursion-free fragment. For each law, state whether it holds for
sets of pairs, ordered pairs, covered graphs or operational outcomes.
