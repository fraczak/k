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
only increase the class count. The [class count proof](../formal/CRefine.lean)
makes this implication precise for consecutive, gap-free partitions.
The correspondence to the JavaScript implementation, the registered schema
repository, UTF-8 comparison, bit-level recoding and compiler lowering
remain outside this proof.

The [grammar proofs](../factorization/README.md#mechanized-checks)
start from ordered layouts. They check the local compatibility of paired
nodes, the generated boundary rules, and their lowering to a stack
machine. At a shared port they also check the product and union maps
needed for the round trip, assuming faithful recoding of saved spans.

### Checking the C unifier

With Clang, Lean 4.19 and the K parsers installed, run these commands
from the repository root.

```sh
./formal/check-patterns.sh --c
./formal/check-patterns.sh --c '{X a, X b}' '{<{} z, ...> a, <{} a, ...> b}'
./formal/check-patterns.sh --c '{X a, X b}' '{{} a, <{} c> b}'
./formal/check-patterns.sh --c --small
```

The first command checks 47 pairs including every combination of the
five constructors. The next two check individual pairs. In the first
pair, sharing `X` forces the two open unions to combine their labels.
In the second, sharing `X` forces a product to equal a union. A correct
rejection passes verification. The last command checks all 3,721
ordered pairs of reachable one- and two-node graphs over one label.
These checks run separately from `npm test`.

**General results.** The [C unifier](../factorization/runtime/binding.h)
keeps one row of constraints per representative. The
[model](../formal/CBind.lean) describes that row by its constructor and
labelled edges into the original node space. A solution assigns each
original node an image, agrees on each class, satisfies the row of
each representative and respects every pending equation.

* [CBindRow](../formal/CBindRow.lean) proves that a shared label needs
  only one edge and one new equation between its targets. Replacing
  both rows by the merged row and those equations preserves exactly
  the same solutions.
* [CBindScan](../formal/CBindScan.lean) proves that the early test for
  a missing label on a closed node agrees with the set condition for
  ordered rows. Merging preserves strict label order.
* [CFind](../formal/CFind.lean) proves that moving a pointer to its
  grandparent preserves all roots in a ranked forest. Linking distinct
  roots preserves the forest invariant. Redirecting both to a fresh
  node induces the same equality on old nodes as linking one to the other.
* [CBind](../formal/CBind.lean) lifts the row result to the whole
  worklist. Every completed run preserves all solutions or proves
  impossibility. Every finite graph has a sufficient step bound, even
  with cycles. Exhausting a verification bound cannot certify rejection.

A [Clang importer](../formal/c-bind-source.mjs) checks the control
structure of `k_find` and `k_bind` and translates the constructor and
edge decisions to Lean. The kernel checks every kind pair and every
comparison sign where the edge loop applies. This assumes correct
comparison of decoded labels.

**Minimization and numbering.** [CRefine](../formal/CRefine.lean) models
one refinement pass by comparing the constructor, ordered labels and
previous class of each child. Only closed nodes can match a different
representative. Each pass refines the preceding partition. Given
gap-free class codes for two consecutive passes, `stop` proves that
either stopping condition yields the coarsest bisimulation. If the
class counts agree, no split occurred. If the count equals the number
of nodes, every class is a singleton. The importer checks the comparison
loop and translates its eligibility guard and the stopping condition.

[CClassTable](../formal/CClassTable.lean) models the bucket heads,
links, representatives and assigned class numbers. A link encodes zero
for the end of a chain or one plus an earlier class index. Following
links therefore terminates. Inserting a new key leaves earlier lookups
unchanged, including those in the same bucket. The proof allows every
key to hash to the same slot. The resulting class numbers have no gaps
and agree exactly when the keys agree.

[CPartition](../formal/CPartition.lean) applies the table proof to
`k_same`. A signature includes the node identity only for open nodes
and variables. The model starts with all successor numbers zero and
uses the C counter's initial sentinel. Every continuing pass increases
the count, which cannot exceed the number of nodes. The importer checks
the hash calculation, chain traversal, insertion and array swaps in
Clang's syntax tree.

[CNumbering](../formal/CNumbering.lean) proves that visiting the final
classes from the selected root yields the normal form, independently
of their temporary numbers. The traversal follows the representative's
edges in label order. Every target is encoded with its first-visit
index in this traversal. The importer checks the corresponding stack
operations and target lookups in `k_header`.

Why traverse again after minimization? In the [recursive test graph](../tests/helpers/pattern-shapes.mjs),
nodes 0 and 2 have identical rows.

| Node | Constructor | Edges |
| --- | --- | --- |
| 0 | Closed union | a → 1, b → 3 |
| 1 | Closed union | a → 2, b → 4 |
| 2 | Closed union | a → 1, b → 3 |
| 3 | Closed product | None |
| 4 | Closed union | v → 3 |

The original DFS visits 0, 1, 2, 3, 4. In the quotient, the edge
from 1 to 2 returns to the active root. The next edge goes from 1 to
4. The canonical order of representatives is therefore **0, 1, 4, 3**.
Discarding repeated classes from the original visit order would put
3 before 4.

**Individual C results.** The [probe](../formal/c-binding.h) captures
both operands just before `k_bind`, after any payload-driven product
closure. It checks null parents, local IDs, ordered labels and the
actual pointer of each numbered target. Lean checks every observed
row against the [instance generator's](../formal/c-unification.mjs)
two input graphs in disjoint scopes. This includes rejected bindings.

After `k_bind` succeeds, the probe reads the parent pointers before
minimization. It checks root preservation across calls to `k_find` and
exports every class, row and projected child. Lean checks the observed
answer against its own worklist, allowing a change of class numbers.
No JavaScript unification result is needed to decide a pair.

For each successful certificate [CBindResult](../formal/CBindResult.lean)
proves that the observed map is a most general solution. Every solution
factors uniquely through it. Two original nodes have the same image
exactly when their equality is forced. The observed graph is isomorphic
to the least quotient, so every original node admits the same values
in both presentations. For each rejection the theorem excludes a solution
in any target graph. A negative check merges two independent variables
in an otherwise valid solution. The checker rejects that extra equality.

For every successful pair the probe calls `k_header` at the unified
root. The [C grammar check](../factorization/README.md#checking-the-standalone-c-boundary)
uses the signature's output port instead. [CHeader](../formal/CHeader.lean)
checks a partial map from the solved graph to the decoded rows. It must
cover the root and all its successors, preserve labels and transitions,
and keep distinct open nodes and variables separate. A finite
distinguishing observation excludes each remaining pair of distinct
rows from every bisimulation. The DFS must enumerate all wire rows in
index order. Together these checks prove equality with `Pattern.bind`.

[CHeaderWire](../formal/CHeaderWire.lean) specifies the header bits from
[core.k](../core.k), including Unicode labels and canonical target indices.
The `emitted` theorem compares that encoding of the reference result with
every bit emitted by C, up to the start of the payload. A decoder only
proposes witness rows. The kernel checks both the rows and their encoding.
[Negative controls](../formal/CHeaderChecks.lean) cover incorrect merges,
missed merges, noncanonical numbering and unreachable rows.

**Scope.** The general theorem `Refine.header_rows` starts with a
finite graph of representatives with dense indices and a common label
order. It computes the partitions and proves that traversing the final
classes yields the reference normal form. The per-run checks establish
the result independently from the emitted header bits. The proofs rely
on faithful extraction and on the stated interpretation of C arrays,
pointer operations and scalar comparisons. The header check ends before
payload and byte padding.

### Checking C memory operations

Both `--c` runners check the native branch of
[storage.h](../factorization/runtime/storage.h). The Clang importer
checks the control structure of `k_alloc`, `k_grow`, `k_reset` and the
vector appends in the unifier and header writer. It sends the rounding
constants, page threshold, minimum page size and growth factors to Lean.
The [probe](../formal/c-arena-layout.h) checks the native layouts of pages,
nodes, labels, edges and pending pairs at compile time.

**Native arena.** [CArena](../formal/CArena.lean) models the chain of
pages, the bytes of their payloads and the live objects. A page with
capacity `cap` has a zeroed prefix `[0,left)`. Every object on that page
lies entirely in `[left,cap)`. A request for 17 bytes, for example,
consumes 32 bytes at the top of the free prefix. Only the requested
17 bytes belong to the new object.

* `kAlloc_ok` covers the size guard, the zero-count return and allocation
  on either the current page or a fresh page. The proof relates the
  64-bit mask to rounding up to a multiple of 16. Each successful
  nonempty request gets a distinct, aligned and zeroed block. All
  existing blocks stay live with the same contents.
* `grow_request` applies this result to a full vector. Doubling the old
  capacity fits in 32 bits. On an admitted request, copying the old
  extent preserves the original, reproduces its bytes and leaves the
  new tail zero. This describes the data copy before the caller's
  capacity and pointer fields are updated.
* `trace_ok` preserves the invariant through arbitrary finite sequences
  of allocations, writes confined to live blocks, and resets.
  `reset_ok` shows that the release sequence contains each live page
  exactly once. `expires` distinguishes lifetimes even if a later
  allocation has exactly the same address and size. The lifetime
  number exists only in the proof. The C caller must discard stale
  pointers.

**Parsing the header.** [`k_parse`](../factorization/runtime/wire.h)
first stores an edge as a label pointer, a target ordinal and a null
pointer. Once the node table is complete, the second pass replaces the
null pointer with the address at that ordinal. A forward reference
and a back edge therefore use the same operation. The input and
signature each have their own node zero.

* [CParseMemory](../formal/CParseMemory.lean) checks the byte layouts
  of the three kinds of vector entries. A node pointer occupies eight
  bytes and a scalar occupies four. In a 24-byte edge the target
  ordinal occupies bytes 8 through 11. The node's parent stays null
  because the allocator zeroes it and the parser writes other fields.
* [CParseTrace](../formal/CParseTrace.lean) follows a single history
  of allocations, vector appends and object writes. It proves that
  changing one active block preserves the others, including when a
  vector grows. [CParseFirst](../formal/CParseFirst.lean) derives
  the first-pass memory invariant from that history and the reader
  events. Checking each label against its predecessor suffices to
  establish strict order for the whole row.
* [CParseFix](../formal/CParseFix.lean) reads each stored ordinal,
  tests it against the local table length and writes only bytes
  16 through 23 of the edge. The remaining ordinals and every earlier
  pointer survive the write. [CParse](../formal/CParse.lean) proves
  that this pass succeeds exactly when all targets are in range.
  On success it establishes `Decoded`, including every original node,
  the returned root of each header and the decoded label arrays.
  `Parse.bind` then applies `Loop.bind` to any two selected nodes.
* [CParseChecks](../formal/CParseChecks.lean) constructs a history
  from an empty arena for a one-node union with an empty label.
  Target zero produces a self-loop. Target one fails the bounds check.

The Clang importer checks both loops and translates the kind, ordering
and target guards. The general proof starts at the results of the read
primitives. `ReadOK` records nonempty tables, local numbering, the
variable case and the adjacent-label tests. The proof assumes that
`k_get`, `k_scalar`, `k_nat` and `k_cmp` supply the intended values and
comparison signs. It represents an object's fields by their final
writes and groups the first-pass histories of separate headers before
resolving their targets. Relating every C execution to this history,
including the timing of writes across separate parser calls, remains
open.

**Closing visited products.** Before binding, the executable must supply
the effective pattern $P_v$ for the envelope $(P,v)$. A product closes
everywhere its node occurs if the payload reaches it at least once.
A product used only by unselected alternatives stays as declared.

[Visit.traversal](../formal/CVisitGrammar.lean) starts with a finite
`WireFits` value and rows with distinct labels. The encoder concatenates
product fields in wire order. For a union it writes the selected tag's
ordinal, high bit first, followed by the payload of that alternative.
The generated visitor calls every field of a product and just the
selected child of a union. Induction on the value proves that execution
consumes exactly its encoding, leaves any suffix untouched and enters
precisely the nodes specified by [Visits](../formal/ProductEnvelope.lean).
The graph may contain cycles.

[Visit.coverage](../formal/CVisitCache.lean) proves the same result for
the set of entries after caching. The machine records a rule as empty
only after it succeeds without consuming bits. Its entire derivation
then works at any cursor, and all its nodes already appear in the log.
For example, two fields can share a zero-bit subtree even when a third
field consumes bits between them. Determinism also rules out reentry at
an active cursor. A proper subcall has a shorter derivation, whereas
the same rule at the same cursor would have the same derivation.

[Visit.parse_bind](../formal/CVisitBind.lean) connects these results to
the parser and unifier. All visits stay within the input header, so
[`k_boundary`](../factorization/runtime/executable.h) can skip the pass
when that header has no open products. Otherwise a separate cursor
reads the payload. The [arena proof](../formal/CParseVisit.lean) applies
the recorded entries in order. Only the four kind bytes of a visited
open product can change. Workspace operations must preserve the blocks
present at the start of the visit. The resulting graph equals $P_v$,
the original value fits it, and the unifier starts with `Decoded`.

**Building the visitor.** A rule key is the triple of mode and two
node pointers. In `K_VISIT` the mode is fixed and the second pointer
is null, so the source node alone distinguishes the rules.

* [CRuleIntern](../formal/CRuleIntern.lean) models `k_rule` with a
  vector in insertion order and chains of earlier indices. A hit
  returns the existing index. A miss appends exactly one key. The
  table starts with 16 buckets and doubles before lookup when full,
  even if the lookup succeeds. Rebuilding all chains preserves the
  indices for any hash function, including a constant one.
* [CRuleBuild](../formal/CRuleBuild.lean) models `k_build` starting
  from an empty grammar. Each call interns its target while the
  current production is being defined. Every emitted index still
  names its target after all later insertions. The cursor advances
  once per definition and the vector contains no duplicate keys.
  The size of any finite enumeration of the key space therefore
  bounds the number of definitions, even for cyclic graphs.
  At termination the keys are exactly those reachable from the root
  through **all** arms. The payload may visit a strict subset.
* [CRuleImage](../formal/CRuleImage.lean) reads the visitor from
  projected allocation and write histories. The source pointer
  identifies the parsed node. The rule count and arms pointer lead
  to a 16-byte `KWord` descriptor for the selected ordinal. Each
  `K_CALL` append stores the address of the rule at the emitted
  index. The vector proof recovers the whole word, including calls
  that precede a relocation. The two cache words still have the
  zero bytes of the original rule allocation.
* [CRuleLinks](../formal/CRuleLinks.lean) checks lookup in the
  published index separately. Given the final head and link writes,
  reading the native pointers and testing the key returns the
  original rule address or null. A chain is exhausted within the
  rule count. A null link and a timeout are distinct outcomes.

**From stores to a visitor.** A rehash may rewrite a rule's link
while its production is still being assembled. Appending the very next
call may relocate the instruction vector. The proof follows one ordered
sequence of edits through both changes.

* [CRuleStore](../formal/CRuleStore.lean) proves that initialization and
  field stores preserve the other fields and other allocations. In
  particular, writing `next` at offset 48 preserves the count, the arms
  pointer and the two cache words.
* [CRuleEdits](../formal/CRuleEdits.lean) gives each rule, bucket
  array, descriptor array and vector an owner. A step either allocates
  a new block, writes to the owner's current block or appends through
  the vector growth model. Induction proves that the current blocks
  of distinct owners never overlap and that the parser's blocks and
  bytes survive every step. This covers arbitrary interleavings of
  those edits, including page refills.
* [Store.checked](../formal/CRuleAssembly.lean) takes such a trace and
  agreement of its logical contents with the output of the rule
  builder. It derives the insertion vector, the physical chains and
  the visitor's rule and word histories together. It then applies
  the native lookup and execution theorems.
* [CRuleReplay](../formal/CRuleReplay.lean) checks a concrete sequence
  of edits and the logical agreement. The checker computes allocation
  addresses, capacities and lengths. It checks the previous bucket
  head at publication, when a later rehash can still overwrite the
  link. A successful check supplies a trace and its projections.
* [CRuleTransfer](../formal/CRuleTransfer.lean) transports the edits
  to any valid initial arena with the same page list, including bases,
  capacities and free-space cursors. The contents and subdivision of
  the occupied space may differ. Given a decoded parser state with
  that layout, `Replay.visitor` establishes execution on its nodes.

The [Clang importer](../formal/c-bind-source.mjs) checks the hash
expression, growth, both chain loops, the initializer, the visit paths
of rule definition and the frame loop. For the [C boundary checks](../factorization/README.md#checking-the-standalone-c-boundary),
a [test-only copy](../formal/c-rule-source.mjs) of the grammar header
records builder edits at statement boundaries. The observer groups
the stores of a rule initializer, an arm allocation or a vector append.
The fixtures use one 64 KiB page and rebase its addresses while
preserving the low twelve bits. The checker accepts masks below 256.
The initial replay represents the occupied suffix by one allocation.

**Native grammar stack.** A caller retains the remainder of its
production across a nested call. Advancing the instruction pointer
before the call matters because pushing the child can move the stack.
On return the machine reads the top of the current buffer.

* [CStack](../formal/CStack.lean) gives the native byte layout of
  `KFrame`. Its 32 bytes hold the rule pointer, a `KWord` descriptor,
  the starting bit position and the saved event count. A push uses
  the arena vector growth proof. An instruction fetch advances the
  step pointer by 48 bytes and decrements the remaining count. The
  two stores affect only bytes 8 through 19 of the top frame.
  The original capacity stays fixed as the cursor advances.
* [CStackVisit](../formal/CStackVisit.lean) splits a production into
  the prefix already consumed and the remaining calls. Every fetch
  reads a complete `KStep` in a live block outside the stack and
  resolves the call pointer to the expected rule. A cursor one past
  the final slot can occur only in an exhausted word. Stack growth
  preserves the parsed graph and the step arrays. Closing a product
  preserves suspended frames.
* [CRuleBytes](../formal/CRuleBytes.lean) separates the parsed graph
  from the visitor rules allocated afterwards. In the native layout
  each rule occupies 56 bytes. Its two mutable words are `active` at
  offset 28 and `empty` at offset 32. A cache store preserves the
  parser's blocks, the instruction vectors, the stack, every other
  rule and all fields of the same rule outside those two words.
* [CRuleCache](../formal/CRuleCache.lean) relates both words to the
  visitor's cache. Entry checks `empty` first. Otherwise `active`
  records the starting bit position plus one, reserving zero for
  inactivity. All saved suffixes end at the same bit, so comparing
  positions detects exactly the same reentry as comparing suffixes.
  A recursive call at a later position replaces the previous position.
  Its return clears `active` even if an older frame of that rule is
  still suspended. Each frame retains its own start position.
* [Frames.visitor](../formal/CStackRun.lean) derives a schedule from
  successful cached execution on a finite `WireFits` value. Even a
  cache hit consumes its instruction in the parent. Each return reads
  an exhausted frame with the original rule, cursor and event count.
  Comparing the saved cursor with the current one gives the same
  empty flag as comparing the unread suffixes. For every permitted
  choice of allocation bases, replay ends with an empty stack, all
  active words cleared and the unifier's precondition on $P_v$.
  Every final `empty` flag agrees with membership in the abstract cache.
  Each cached rule has a zero-bit derivation whose visits are already
  accounted for.

[Image.generated](../formal/CRuleImage.lean) applies the execution
theorem to the builder's result. It derives the initial cache state,
table contents and agreement on every node visited by the value.
The store proof discharges the preservation and last-writer premises
for a matching trace. The remaining C obligation is to show that every
successful builder execution produces such a trace. The concrete
checks trust the observer and its grouping of C stores. They do not
establish that obligation for all graphs and allocations. The proof
also assumes correct bit reads and ordinal widths, representable
one-past pointers and sufficient space. The stack descriptor is local.
The general replay theorem covers the call-only visitor.
Actions, event counts and their mutable buffers in the other grammar
modes still need a separate connection to the stack and cache proofs.
Padding is checked by the caller.

**Parent pointers.** [CFindMemory](../formal/CFindMemory.lean)
interprets the imported chains of `->rep` reads and writes on a heap
of pointer words. [CArenaFind](../formal/CArenaFind.lean) derives that
heap from the eight bytes of the parent field in each live node.
Each node occupies its own block. The arena invariant gives non-null,
distinct addresses. A new parent field decodes to null and later
allocation preserves existing links. `store_agrees` proves that
writing the bytes of a new parent implements the word store.

For every start in a ranked forest and enough steps, `find_bytes`
proves that the imported loop returns the root address, preserves the
roots, and leaves the page chain, live objects and all bytes outside
the parent fields unchanged. There is no fixed path-length bound.

**Binding two roots.** [CArenaBind](../formal/CArenaBind.lean) compares
two views of the same state. The logical store uses the original node
indices. The arena can contain additional representatives. The invariant
`Represents` requires that two original indices have the same logical
representative exactly when their physical roots coincide. The four
bytes at the start of the root must encode its logical constructor.

* `start_ok` starts with the original nodes, null parents and the
  specified constructors. `keep_reps` covers allocations and copies
  that preserve the earlier blocks.
* `compare_roots` runs the second search in the memory returned by the
  first. Comparing the returned addresses implements the skip test
  even when their paths overlap.
* `install` handles a successful row merge between distinct classes.
  A variable links directly to the other root. Otherwise a 40-byte
  node is allocated, its constructor is written and both parents
  point to it. The extended set of physical indices includes one
  new index. Every old index still denotes the same object. In all
  three branches the resulting state represents `CBind.link`.
* The importer checks the link assignments and constructor decision.
  `Imported.bind_link` pairs the memory result with `CBind.advance`,
  which preserves the set of solutions with the additional equations
  from the row merge. This assumes a successful abstract merge.

**Edge vectors and pending equations.** The edge scan in `k_bind`
appends edges and pushes equations in increasing label order. The
worklist pops the last equation first. If the first two labels match
and the third is forbidden by a closed row, the function has already
linked both roots, appended two edges and pushed two equations. It
returns failure without processing either equation. The caller discards
the invocation's workspace. The solver makes no rollback guarantee.

* [CVector](../formal/CVector.lean) interprets the active part of a
  vector as a list. Each `KPair` occupies 16 bytes. Each `KEdge` occupies
  24 bytes, with the label pointer at offset 0 and the target pointer at
  offset 16. The scan ignores the old target ordinal and padding.
  `add_ok` covers an initial allocation, doubling a full vector and
  reusing a spare slot. Appending preserves the other vector.
  `pop_ok` proves that predecrement selects the first pending equation.
* [CWorklist](../formal/CWorklist.lean) derives the comparison sequence
  from the two ordered rows. The importer checks the queue, rejection,
  edge selection and both cursor decisions against these events.
  A shared label produces exactly one equation and retains the left
  edge. A rejected comparison changes neither vector. The completed
  prefix determines the contents of both vectors even on rejection.
* [CVectorFields](../formal/CVectorFields.lean) relates input records
  to the two target pointers of a queued pair. It checks that the final
  pointer, length and capacity of `KNode.edges` fit in bytes 8 through
  23 of the node. Storing these fields preserves the constructor,
  parent pointers and both vector payloads.
* `merge_bytes` combines the fresh representative, the two parent
  writes, and a run of the vector operations for one equation. On
  success the resulting row and pending stack preserve exactly the
  original solutions. On rejection the original equation has no
  solution and the partially written arena remains valid for reset.
  The latter conclusion concerns the original problem, independently
  of any tentative links.

**From the first pair to the result.** The theorem
[`Loop.bind`](../formal/CBindEntry.lean) starts with a finite, decoded
graph, two original node addresses and an empty worklist. It checks
the bytes of the first pair and proves that pushing it preserves the
graph. For any sufficient pop bound and admitted allocations, the
following conclusions hold.

* If the stack empties, take the distinct root addresses as the nodes
  of the result. Redirect each retained edge to the root of its original
  target. The map from original nodes to these addresses is a principal
  unifier. Every solution of the input equation factors uniquely through
  this map. This result applies before header minimization.
* If the kinds disagree or an edge violates a closed row, the original
  equation has no solution. This holds even after earlier equations
  succeeded and part of the last row was copied. The arena can be
  reset after either outcome.

The key invariant concerns addresses that remain on the stack. Suppose
the pair `(x,z)` is pending while the solver merges `x` with `y` and then
`y` with `z`. The pair still names the original nodes. When popped, both
searches return the same address and the solver skips the equation.

* [CBindFrame](../formal/CBindFrame.lean) identifies the bytes preserved
  by a scan, including when either vector grows. The solver may change
  old parent slots and reuse the work buffer.
* [CBindInvariant](../formal/CBindInvariant.lean) relates every logical
  class to the constructor and ordered edge vector at its physical root.
  It fixes the original node addresses and label spellings for the
  lifetime of the arena. Two labels may occupy different blocks and
  spell the same string. The proof preserves their lengths and all
  decoded scalars, including when the representative changes.
* [CBindSupply](../formal/CBindSupply.lean) obtains each appended edge
  from a stored row and each queued pair from the two matching targets.
  A scan has a run or a prefix ending at a vector request for which
  no capacity or allocation is available.
* [CBindLoop](../formal/CBindLoop.lean) proves the invariant by induction
  on the pop bound. Each iteration reads the top pair, runs the searches
  in sequence and compares the resulting addresses and kind words.
  The proof covers both direct links, a fresh representative, a skipped
  pair and both rejection paths. The finite graph supplies a sufficient
  bound independently of the page addresses.

The binding scan uses the order of the decoded strings and models
the edge descriptor by its final fields. It assumes that `k_cmp` gives
the corresponding comparison sign and that C copies the selected
records. The proof covers all
admitted vector operations and page refills. A failed reservation or
an insufficient proof bound gives no evidence of incompatibility.

**Array indices.** [CArrayBounds](../formal/CArrayBounds.lean) derives
the index bounds used in the C checks. Before
iteration `i` there are at most `i` classes. The bucket index lies
within the table and each one-based link lies between zero and the
class count. The write on a hit or a miss implements `Bucket.assign`.
A fresh DFS visit has room for one more class in the output vector.

For symbolic checks of the C operations, run the following optional
command with Clang, Node and CBMC 6.11.0. Set `CBMC` to the binary
path if needed. This is separate from the Lean and npm checks.

```sh
./formal/check-memory.sh
```

The [runner](../formal/check-memory.sh) first runs a [native integration
test](../formal/c-arena.c) with the production allocator. It parses two
cyclic headers in the same arena, grows all three vector types, checks
local targets and verifies that reading stops at the payload. Negative
cases include duplicate and descending labels, a truncated header and
an invalid target after earlier writes. The native visitor checks
also reject a spare ordinal, a truncated tag, a selected variable and
a singleton cycle that consumes no bits.

A 35-node graph forces every key into one bucket through two
resizes. The test checks the entire chain, growth on a hit, repeated
calls to a shared child, a back edge and reuse of an existing entry.
It also distinguishes keys that differ only in mode or second pointer.

A recursive visitor suspends a second field behind each of 4,096
recursive calls. The deepest leaf brings the stack to 8,194 live
frames. The test checks growth to 16,384 slots, the fields read during
unwinding, the untouched input suffix and the original productions.
It reuses the buffer for two zero-bit calls that emit bits. Both must
run because an action changes the event count.

The test also binds two 8,193-node cycles and follows a parent chain of
the same length. It checks the canonical header and every representative,
then resets and repeats.
The node vectors grow from one full 64 KiB page to 128 KiB. Another
case pairs one variable with 8,193 different variables across shared
labels. The surviving root depends on the order of the pops. A second
run adds one forbidden label and checks that both earlier parent
writes and the partial edge vector remain, with no queued equation
processed before rejection. Two further cases exercise the pending
`(x,z)` example with separately allocated equal labels. They check
path shortening, both direct link directions and a rejection in a
later iteration with a child equation still pending.

The symbolic checks validate the Clang control structure before
[extracting](../formal/c-memory-source.mjs) the original statements. The [harnesses](../formal/c-memory.c) use a
64-bit C model with successful allocations. Bounds, pointer validity,
signed overflow and loop unwinding assertions are enabled. The rule
and header hashes and the final unsigned postdecrement in `k_get` use
wraparound. The product and union definitions of a two-rule cycle
are checked separately. Those two checks and the self-call build
use distinct static objects and check each allocation request for
size and first use.

| Check | Quantified inputs and result |
| --- | --- |
| `check_halve` | One path-halving step on separate objects, with or without a grandparent. Checks the store, the subsequent read and preservation of other fields. |
| `check_bucket` | Symbolic array lengths up to the pointer-vector allocation limit, valid indices and a hit or miss. Checks the inserted representative, chain, head and class number, with an arbitrary observer index for unchanged cells. |
| `check_number` | The pass swap, reuse of the inactive array and node vector, and one fresh visit at symbolic class and traversal indices. The active class map is preserved. |
| `check_find` | All starts in five-node forests where each parent has a smaller index. Checks the entire loop and the roots of all nodes afterwards. |
| `check_scalar` | All bit offsets and truncations of one wire scalar in five bytes. The decoder consumes at most 24 bits and returns at most `0x10ffff`, keeping the signed subtraction in `k_cmp` in range. |
| `check_parse` | A two-node header with one empty label and a variable in the second row. Covers first tags 1 through 7, targets 0 through 3 and bit limits 0 through 18. Checks acceptance, cursor, open-product flag, label slice, IDs, null parents and self or forward pointers. |
| `check_scan` | The extracted edge loop and pop. A shared first label and optional one-scalar second labels cover both exhaustion cases, all comparison signs, successful scans and late rejection. Checks partial writes, the order of both pointers in each pair, pop order and preservation of earlier work in preallocated buffers. |
| `check_bind` | Two initially independent nodes, all constructor pairs and zero or one self-loop per non-variable node with one common label. Checks success, direct links, fresh representatives and the retained edge. |
| `check_header` | Two reachable nodes with arbitrary initial IDs. One empty-string edge leads to the second node, which may have one such edge to either node. Checks minimization and the emitted bits, including the unused bits of the first three buffer bytes. |
| `check_arena` | Two native byte allocations of 1 through 65,537 bytes each. Checks zero initialization and independent writes at arbitrary byte positions, then page release. |
| `check_arena_step` | A nonempty page with symbolic capacity and free space. Checks any admitted byte count including zero, exact fits and rollover, preservation of a byte in the used suffix, and reset. |
| `check_rule_chain` | Two colliding recoder keys and four choices of the next pointer pair. Checks either hit or a fresh insertion, chain order and preservation of a cache flag. |
| `check_rule_resize` | A full 16-entry chain splits across two buckets after growth. Checks either new head, every link, the insertion vector and the original rule counts. |
| `check_rule_product` | One product definition interns a colliding child, then emits a second call to that child or to itself. Checks the new link, both targets and the pending child. |
| `check_rule_union` | A pending union definition calls itself or its parent. Checks the new arm, the two existing calls in the parent and the collision chain. |
| `check_rule_build` | A product with one or two self-calls. Checks the complete build loop, one definition, cache initialization and every call target. |
| `check_cache_entry` | Arbitrary representable cursor plus one, active word, empty flag, rule count and node kind. Checks that a hit takes priority, same-position reentry and a zero count reject, and a successful entry records the cursor while preserving unrelated fields. |
| `check_recursive_cache` | Two entries of one rule at strictly increasing positions, a rejected same-position entry and two returns. Checks the intermediate cache word while the older caller is still suspended and the final cleared state. |
| `check_dispatch` | Depths one through four, all cursors in a word of up to four instructions and arbitrary saved and current counters. Checks a fetch or return, the frame fields and the cache decision. |
| `check_frame_grow` | The extracted push on a full four-frame stack, with either arm and arbitrary saved counters. Checks the copied parent, child return, next fetch from the relocated stack and independence of the old buffer. |
| `check_stack_visit` | The complete visitor loop for two calls to one zero-bit leaf, at all start positions in one byte. Checks both product updates, both cache flags, the unchanged cursor and the exhausted parent word. Any action or growth request fails this check. |
| `check_native_grow` | The native allocator, growth from four to eight bytes, copy, a write through the new pointer and reset. |
| `check_arena_find` | Three nodes allocated in a 144-byte free prefix, with a chain of one or two links. Checks initial null parents, path halving and reset. |
| `check_bind_leaf` | Every pair of constructors without edges. A 112-byte free prefix holds the worklist and, when required, the fresh representative. |
| `check_grow` | Doubling a full four-byte vector. Checks the copy, the new zeroed space and independence of the old buffer. |

**Limits.** The model assumes positive element widths, successful
`calloc` of fresh, 16-byte-aligned extents, conventional `free` and
`memcpy`, and 64-bit little-endian pointers with all-zero null.
Page headers are modelled as records. The proof depends on faithful
extraction. It does not establish C pointer provenance or show that
every caller observes the bounds and lifetime rules.

The `check_arena_find` and `check_bind_leaf` harnesses run the actual
allocator with only the free prefix and page header materialized.
The `check_parse`, `check_bind` and `check_header` harnesses use separate
zeroed objects to expose each allocation boundary. The header harness
asserts the requested sizes and implements the two-word head reset
explicitly. `check_grow` and `check_frame_grow` use `calloc` for
the fresh block in the extracted growth routine. The
whole-loop theorem concerns the native memory model. Verifying every C statement of the parser,
unifier and header writer, the Wasm allocator and translation to
machine code remains open.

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
