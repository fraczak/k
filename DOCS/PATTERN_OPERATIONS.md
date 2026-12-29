# Unification, minimization and canonical order

A K signature is one graph with two distinguished ports. An occurrence
of the same variable at both ports is an equation. Two fresh variables
with the same printed shape impose no such equation.

The [structural operations](../codecs/runtime/pattern-operations.mjs)
use [property lists](../codecs/WIRE_FORMAT.md#graph-notation). Each
nonempty list is a finite directed graph rooted at node zero. A node
is a free variable (`any`), a product or a union. A variable has no
edges. Products and unions have distinct Unicode labels on outgoing
edges. An open node requires all its labels. A closed node requires
exactly its labels. A closed node can still have open descendants.
A **fully closed graph** has only closed nodes.

| Operation | Input | Result |
| --- | --- | --- |
| `unifyPatterns(A, B)` | Two independent scopes | A solution with only forced identifications, or a contradiction |
| `minimizePattern(G)` | One graph | The quotient by structural equivalence with each free or open node distinguished |
| `canonicalizePlistOrder(G, r)` | One graph and a root, by default zero | The reachable graph in deterministic wire order |

Each operation returns a fresh graph. `patternNormalForm` applies
minimization and then canonical order. With two nonempty operands,
[`intersectPropertyListPatterns`](../codecs/runtime/codec.mjs)
returns the normal form of their unification.

**Main result.** For two well-formed finite structural patterns, binding
rejects exactly when the two roots have no common refinement. On success,
the solved graph is itself a common refinement. Every solution factors
through the minimized graph uniquely once the target is minimized.
Two successful bindings have identical canonical lists exactly when
their solved roots agree in labeled structure and in the sharing of
free and open nodes. The [Lean proofs](#verification) allow cycles
of arbitrary finite size.

## 1. Unification

Write $f:G \to H$ for a refinement. A product maps to a product and a
union to a union. A free variable can map to any node. Every listed edge
$i \xrightarrow{a} j$ maps to $f(i) \xrightarrow{a} f(j)$.
A closed node stays closed and has exactly the same labels at its image.
Extra labels and closure are allowed at an open node. Different nodes
may have the same image. A common refinement consists of two such maps
into one graph, agreeing at the two roots.

Form the disjoint union of the operands. Let $E$ be the least equivalence
containing the root pair and closed under the following rule for every
label $a$.

$$
i \mathrel E j,\quad i \xrightarrow{a} i',\quad j \xrightarrow{a} j'
\quad\Longrightarrow\quad i' \mathrel E j'.
$$

In a class $C$, ignore free variables when determining the constructor.
If none remains, the class is free. Otherwise every constructor must
have the same kind, product or union. Write $L_C$ for the union of its
label sets. Every closed member must have label set $L_C$. The result
has labels $L_C$ and is closed exactly when the class has a closed
member. Each label has one destination class by construction.
Disagreement on kind or exact labels is a contradiction.

**Correctness.** Every solution identifies the roots. The child rule
preserves equality in every solution because an outgoing label has one
destination. Thus every identification is necessary. A kind conflict
or a required label absent from a closed member persists in every
further identification. Conversely, if all classes are consistent,
mapping each node to its class satisfies all requirements. Any other
solution $f$ therefore induces a refinement $u([i])=f(i)$ on the quotient.
The formula is well defined because every equality in $E$ is forced.
It preserves all required edges because each edge comes from a member
of the class. A closed member enforces the exact label set. Every class
has a member, so $u$ is unique. This proves the universal property
before minimization.

**Worklist invariant.** Every equality already imposed or awaiting
processing is forced. Conversely, each initial demand and each common
label of already equal sources gives an equation that is either settled
or on the worklist. Merging two classes preserves the first property
by the child rule. Scheduling all common labels of the new class
restores the second. Each merge strictly decreases the number of pairs
still separated. Skipping a settled equation shortens the worklist.
These two measures in lexicographic order prove termination even on
cycles. At an empty worklist the classes satisfy every equation, so
they are exactly $E$. A conflict at any earlier stage is already
conclusive because every identification so far is forced.

## 2. Minimization

Consider two closed nodes equivalent if their constructor kinds and
labels agree and corresponding targets are equivalent. Take the
greatest such relation, with each variable and each open node
equivalent only to itself. In particular, a closed wrapper around
one variable cannot be merged with a wrapper around another.

**Correctness.** Initially group closed nodes by kind and label set.
Give each remaining node its own class. Repeatedly split each class
by the tuple of successor classes in label order. Each strict split
increases the class count, bounded by the node count. No split separates
a bisimilar pair, by induction on refinement rounds. At stability the
partition itself is a bisimulation. It therefore gives exactly the
greatest relation above. Every class has well-defined labeled
successors. Taking the quotient twice gives the same result up to
renaming.

For example, suppose a product has fields `a` and `b` each leading
to a different unit node. Unification with a free root leaves those
two nodes separate. Minimization combines them. If both children are
instead distinct `{...}` nodes they must remain independent. Binding
`a` to `{}` and `b` to `{{} x}` must still succeed. Reusing one open
node at both fields would make that binding contradictory.

This equivalence observes recursive structure. It makes no claim
that every pair of graphs with the same finite inhabitants is
bisimilar.

### What happens to the universal property?

Let $q$ be the minimization map. If $f$ refines the graph, the images
under $f$ of bisimilar vertices are again bisimilar. To see this, take
all pairs of such images together with equality on the target. Closed
vertices retain their exact constructors, labels and corresponding
edges. Related open or free vertices are identical. Any newly added
edge there has identical targets on both sides, covered by equality.
The resulting relation is a bisimulation.

In a minimized target, bisimilar vertices are equal. Consequently
$f(i)=f(j)$ whenever $q(i)=q(j)$. There is a unique refinement
$u$ with $u(q(i))=f(i)$. For an arbitrary target, first compose $f$
with the target's own minimization map. This proves the claim in
the main result.

The target qualification is necessary. Return to the two distinct unit
nodes under `a` and `b`. The identity map into that original graph is
a refinement. A map back from its quotient would have to send the
single shared unit to two different node numbers to recover the
identity. [`DuplicateUnit.no_factor`](../formal/PatternBinding.lean)
checks this counterexample. Both presentations still describe the same
pattern.

## 3. Canonical order

Visit the root first, recursively visiting outgoing edges in ascending
UTF-8 byte order of their labels. Assign the next index on the first
visit to a node. On subsequent visits refer to that index. Drop all
unreachable nodes. This traversal alone never merges nodes.

**Correctness.** The root fixes index zero. At each step the label
order determines the next edge, and the existing assignment determines
whether its target is new. A rooted isomorphism preserves both decisions
at every step. It therefore yields identical ordered lists. Conversely,
equal lists induce an isomorphism by matching indices. Each reachable
node is expanded once, so cycles terminate.

**Combined result.** Across two graphs, allow a relation $R$ that matches
the roots, preserves kinds and label sets, and relates corresponding
successors. Require a partial bijection on free variables and open nodes.
Closed nodes may have multiple matches. Project $R$ to the two minimized
graphs. If two nodes there match the same partner, relating nodes with
a common partner gives a bisimulation on their own graph. The condition
on free and open identities is what makes this last step valid.
Irreducibility makes those two nodes equal. The argument in the other
direction gives a rooted isomorphism, hence equal lists. Conversely,
an isomorphism of the quotients pulls back to such an $R$ because
minimization preserves every edge and never identifies two distinct
free or open nodes.

## Entry binding

For an envelope $(P,v)$ first obtain the
[effective pattern](PRODUCT_ENVELOPES.md) $P_v$. A visit closes a
product everywhere that node occurs. An unvisited product may stay
open. Use the original $P$ to read the supplied bits.

[`bindEnvelopePattern`](../codecs/runtime/codec.mjs) unifies the whole
signature with $(P_v,Y)$ for a fresh variable $Y$. Both pairs use the
same closed wrapper with fields `input` and `output`. A shared constraint
therefore reaches even an unselected output alternative. Restricting
a solution of the wrapper equation to the input ports gives a common
refinement. Conversely, any such refinement extends to the wrappers
by mapping $Y$ to the image of the signature's output. Thus the fresh
variable introduces no further restriction. Read the resulting output
port to determine the destination encoding.
A contradiction is a type error. A consistent binding alone guarantees
neither a finite inhabitant nor a successful evaluation.

The [interpreter](../run.mjs) can retain a fully closed operand in
memory when a root-preserving map from the constraints into it witnesses
compatibility. The map must respect shared nodes, kinds, required labels
and exact label sets. A repeated constraint may encounter two different
indices with equivalent closed unfoldings. In that case the direct check
is inconclusive and the general solver decides.

## Compiler and runtime representations

The [compiler](../typing.mjs) registers fully closed subgraphs during
[derivation](TYPE_DERIVATION.md). Registration can change the target
of an edge. Before minimization, resolve every target to its current
representative and treat each registered schema as a distinct class.
For example, in `?{{X x, {} y} a, {X x, <{} tag> y} b}` the two
products share `X`. Their `y` edges lead to distinct registered schemas.
Both distinctions must survive compaction.

Structural binding needs no temporary names or code repository. It uses
the same [partition refinement](../pattern-graph.mjs) directly on the
graph. A fully closed subgraph can never be equivalent to one that
reaches a free or an open node. So replacing closed subgraphs with
names and expanding them later preserves the quotient, provided two
names agree exactly when their closed unfoldings agree.

The [kTVM schema routines](../ktvm/schema.mjs) share the quotient and
numbering with the wire codec. [Live uVM layouts](../uvm/live-layout.mjs)
validate their own alphabet, which also permits opaque leaves compared
by host type ID. Those leaves cannot appear in a k-wire header.
Named-pattern [skeletons and argument routing](PATTERNS.md) serve a
separate purpose.

## Verification

Run the proof from the repository root with Lean 4.19.0 and its standard
library. The [runner](../formal/check-patterns.sh) builds the dependencies
in a fresh temporary directory, treats warnings as errors and prints
the axioms of the main results.

```sh
./formal/check-patterns.sh
```

| Proof | Principal results |
| --- | --- |
| [Equations and quotient](../formal/PatternQuotient.lean) | `solvable_iff`, `principal` and `universal` characterize the most general solution. |
| [Worklist](../formal/PatternWorklist.lean) | `worklist` proves termination and exact agreement with the least congruence. `Invariant.reject` justifies early rejection. |
| [Minimization](../formal/PatternMinimization.lean) | `coarsest`, `greatest` and `irreducible` characterize the quotient. `Exact.fits_iff` preserves and reflects value membership. |
| [Numbering](../formal/PatternOrder.lean) | `traversal`, `numbering` and `canonical_iff_iso` cover reachability, edge indices and canonical equality. |
| [Composition](../formal/PatternNormalForm.lean) | `reject_iff` and `bind_eq_iff` cover the complete reference pipeline. `normal_iff` characterizes equality up to structural equivalence. |
| [Refinement and values](../formal/PatternBinding.lean) | `normalized_target` proves unique factorization after minimization. `bound_input` and `bound_output` connect the result to [product envelopes](PRODUCT_ENVELOPES.md). |
| [Two-port binding](../formal/PatternPorts.lean) | `joint_reject_iff` characterizes rejection at the wrapper. `output_shared` identifies the two output images. |

**Scope.** Lean models finite deterministic structural graphs and their
maps. The statements about maps concern the graph before unreachable
nodes are discarded. The list statements concern the reachable part.
A shared label enumeration supplies the order. For k-wire use the
distinct labels of both graphs in UTF-8 byte order. The value results
start with a decoded `WireFits` judgment. Output preservation requires
a successful typed structural path.

The reference worklist uses pairs of nodes. The
[JavaScript solver](../TypePatternGraph.mjs) groups equalities by label
and maintains mutable representatives. The reference refinement stops
when corresponding successors agree. [JavaScript](../pattern-graph.mjs)
detects stability by counting classes after a splitting round. The
equivalence of these stopping conditions follows because a split can
only increase the class count. Lean checks the reference algorithms.
The correspondence to the mutable implementation, the registered schema
repository, UTF-8 comparison, bit-level recoding and compiler lowering
remain outside this proof.

The [grammar proofs](../factorization/README.md#mechanized-checks)
start from ordered layouts. They check the local compatibility of paired
nodes, the generated boundary rules, and their lowering to a stack
machine. At a shared port they also check the product and union maps
needed for the round trip, assuming faithful recoding of saved spans.

### Implementation checks

The [finite model](../tests/code-derivation/pattern-model.mjs) solves
equations by repeated class scans, compares unfoldings in pairs and
numbers by recursive first visit. It checks the graph before and after
minimization and verifies each operand after compiler compaction and
expansion of registered schemas. The default suite covers all 3,721
ordered pairs of reachable one- and two-node graphs over one label. Run the two-label
case separately for 573,049 pairs.

```sh
node tests/code-derivation/pattern-model.mjs --exhaustive
```

[Targeted cases](../tests/code-derivation/pattern-operations.mjs)
cover joint binding, recursion, sharing, malformed graphs and Unicode
ordering. These finite checks complement the arguments above.
