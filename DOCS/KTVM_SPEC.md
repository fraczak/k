# `kTVM`: Formal Specification and Textual DSL (v0.1)

This document specifies the packed-wire transducer machine, its textual
language, and its execution rules. Section 8 distinguishes validation
from the obligations of lowering and execution. The DSL version is 0.1.
The JSON representation uses `format: "k-tvm"` and `version: 1`.

Related specifications and evidence

- Wire format contract: [WIRE_FORMAT.md](../codecs/WIRE_FORMAT.md), [prefix-codec.mjs](../codecs/runtime/prefix-codec.mjs)
- Patterns & relations: [PATTERNS.md](PATTERNS.md), [KIR_V1.md](KIR_V1.md)
- Register VM reference: [KVM_EXECUTION_MODEL.md](KVM_EXECUTION_MODEL.md)
- [Reproducing experiments](../harness/experiments/README.md) and [archived kVM and kTVM measurements](archive/KVM_VS_KTVM_COMPARATIVE_STUDY.md)
- Throughput criterion (MWTR): [speed-eval.pdf](speed-eval.pdf)

---

## 1. Design Goals and Compilation Architecture

`kTVM` is a formal, target-independent **streaming pushdown transducer virtual machine** designed to execute K relations directly over unmodified, bit-packed `k-wire` bitstreams without materializing heap-allocated value trees.

There are two routes to a concrete module. The direct compiler takes an
object or KIR-P and a concrete input layout together. The template route
first builds a `kTVM-P` module and then specializes its schema parameters.
Both routes can feed the same optimizer. A third choice, the
[polymorphic wire adapter](STANDALONE.md#reuse-a-compiled-relation-across-input-schemas),
lets one closed kernel operate on private indices into a table of input
spans across several input layouts. The adapter restores the selected
payloads. [Live resource handles](STANDALONE.md#host-a-live-relation)
belong to a separate host interface.

```mermaid
flowchart LR
  K["K object or KIR-P"] --> D["compileKIRToKTVM"]
  K --> T["lowerKIRToKTVMP"]
  T --> P["kTVM-P template"]
  P --> S["specializeKTVM"]
  E["Concrete input layout"] --> S
  E --> D
  D --> M["Concrete kTVM module"]
  S --> M
  M --> O["Optional fusion and tables"]
  O --> B["JS, native C or Wasm"]
```

The network layer instantiates local acyclic graphs over packed channels.
It schedules recursive calls on demand and preserves ordered choice
through speculative evaluation and replay. The kernel layer runs fused
loops using registers, bit stacks, and optional transition tables.
[The compiler paper](../paper/k-transducer-compiler.pdf) explains the
trade-offs and proves the local splice invariant.

---

## 2. Schema and Wire Type System

`kTVM` schemas correspond directly to K's regular pattern graphs ([WIRE_FORMAT.md](../codecs/WIRE_FORMAT.md), [PATTERNS.md](PATTERNS.md)), extended with explicit schema parameters for `kTVM-P`.

### 2.1 Schema Algebra

A schema expression $\sigma$ is formed over a finite set of named recursive schema definitions (`schema $Name[$P1, ...] = body`) and schema parameters `$X`:

| Form | K Pattern Node | `k-wire` Bit Representation | Allowed Layer |
| --- | --- | --- | --- |
| `unit` | `closed-product []` | $0$ bits | `kTVM-P`, `kTVM` |
| `product { f1: S1, ..., fm: Sm }` | `closed-product` | Concatenation of `S1 .. Sm` in canonical label order ($0$ framing bits) | `kTVM-P`, `kTVM` |
| `union { t1: S1, ..., tn: Sn }` | `closed-union` | For $n>0$, the zero-based ordinal in $\lceil\log_2 n\rceil$ bits, most significant first, then the selected payload. An empty union has no value. | `kTVM-P`, `kTVM` |
| `open_product { f1: S1, ..., ... }` | `open-product` | Concrete layout resolved during specialization | `kTVM-P` only |
| `open_union { t1: S1, ..., ... }` | `open-union` | Tag width and ordinal resolved during specialization | `kTVM-P` only |
| `any` | `any` | Unconstrained; cannot encode bits without refinement | `kTVM-P` only |
| `$X` | Schema parameter | Bound to a concrete layout at specialization | `kTVM-P` only |
| `$Name[A1, ...]` | Named / recursive schema | Regular tree graph (expanded lazily by Moore graph) | `kTVM-P`, `kTVM` |

**Canonical Label Order:** Within any `product` or `union`, labels are unique and sorted strictly in canonical K Unicode code-point order (matching `prefix-codec.mjs`). An empty union `union {}` has no valid values ($\mathcal{L}(\texttt{union \{\}}) = \emptyset$).

### 2.2 Structural Wire Equivalence and Bit-Level $s$-Language Equivalence

Every closed schema $\sigma$ denotes a finite deterministic tree automaton (property-list graph) $G(\sigma) = (V, E, v_0)$. Two closed schemas $\sigma_1, \sigma_2$ are **structurally wire-equivalent** (written $\sigma_1 \equiv \sigma_2$) iff their rooted labeled graphs are bisimilar (equivalently, their minimal quotients under bisimulation, computed by `mooreMinimize` / `schemasEquivalent`, are isomorphic):
- Same node kind (`closed-product` or `closed-union`) at every related vertex pair;
- Identical ordered edge label lists at every related vertex pair;
- Related target vertices for every edge.

Labeled equivalence implies equality of payload languages. The converse
fails. Two unions of two unit variants both admit $\{0,1\}$ even when
they have different tags. A splice requires labeled equivalence and the
boundary conditions in Section 3.3.

At the raw bit-language level ($\mathcal{L}(\sigma) \subseteq \{0,1\}^*$), `schema.mjs` additionally provides a strictly coarser label-erased equivalence (`wireLanguageKey` / `wireLanguagesEqual`) that flattens associative product nesting, eliminates empty units and $1$-tag ($0$-bit) unions, prunes empty branches, expands multi-bit tags into binary $\{0,1\}$ decision tries, and applies sound right-suffix factoring before minimization.

### 2.3 Prefix Derivatives as Node Lists

Every closed `k-wire` payload language $\mathcal{L}(\sigma) \subseteq \{0,1\}^*$ is a simple language ($s$-language); by the characterization of $s$-languages via finite prime generators in Fraczak & Podolak (*Inf. Process. Lett.* 89(2), 2004) and Bastien–Czyzowicz–Fraczak–Rytter (*TCS* 363(2), 2006), every left quotient $w^{-1}\mathcal{L}(\sigma)$ factors as a finite concatenation of sub-languages. Directly on $G(\sigma) = (V, E, v_0)$, writing $\mathcal{L}([v_1, \dots, v_k]) = \mathcal{L}(v_1)\cdots\mathcal{L}(v_k)$ (with $\mathcal{L}([]) = \{\varepsilon\}$), the residual pattern at any *aligned* offset (after complete union tags or sub-values, without stopping mid-tag) is represented by a finite list of graph nodes $[v_1, \dots, v_k] \in V^*$: $v_1$ is the schema of the sub-value starting at that offset and $[v_2, \dots, v_k]$ is the continuation of remaining sibling and ancestor sub-patterns.
- **Head-Rewriting Prefix Derivative Rules (`normalizeNodeList`, `stepNodeListTag`, `stepNodeListLabel`, `scanBufferAlignedOffset`):**
  1. **Unit elimination ($\varepsilon$):** $[v_{\{\}},\, \vec{u}] \equiv \vec{u}$.
  2. **Product expansion:** $[v_{\{u_0\,f_0, \dots, u_{m-1}\,f_{m-1}\}},\, \vec{u}] \equiv [u_0, \dots, u_{m-1},\, \vec{u}]$.
  3. **Tag step:** $[v_{\langle u_0\,t_0, \dots, u_{n-1}\,t_{n-1}\rangle},\, \vec{u}] \xrightarrow{|t_i} [u_i,\, \vec{u}]$ ($0 \le i < n$, consuming $\mathrm{bits}_{\lceil\log_2 n\rceil}(i)$).
  4. **Complete sub-value step:** $[v_1,\, \vec{u}] \xrightarrow{d \in \mathcal{L}(v_1)} \vec{u}$.

For a complete sub-value, the [packed scanner](../ktvm/wire.mjs) tracks
unfinished products and singleton unions. Revisiting one of these nodes
at the same bit position before completing it forces an infinite descent.
Completed siblings may share both the node and the position. For example,
the fields of `{<{} only> = S a, S b}` both consume zero bits.

Reaching the empty list $[]$ completes the encoding with residual language $\{\varepsilon\}$. In particular, emitting a union tag $|t_i$ reduces $[v_{\langle\dots\rangle}]$ to the singleton $[u_i]$, and emitting fields $f_0 \dots f_{m-2}$ of an $m$-field product reduces $[v_{\{u_0\dots u_{m-1}\}}]$ to the singleton $[u_{m-1}]$.

---

## 3. Channel Model: `BitDeque` and Dual-Schema Invariant

### 3.1 Abstract Channel ADT (`BitDeque`)

The uniform communication primitive in `kTVM` is a **Single-Producer, Single-Consumer (SPSC)** bit-addressable double-ended queue (`BitDeque`). Each live channel $c$ has abstract 8-tuple state:

$$c = \langle \text{buf} \in \{0,1\}^*,\; \text{status} \in \{\mathsf{OPEN}, \mathsf{CLOSED}, \mathsf{FAILED}\},\; \sigma_{\text{prod}},\; \sigma_{\text{cons}},\; \text{aligned} \in \mathbb{B},\; \text{prod},\; \text{cons},\; \text{scope} \rangle$$

Where:
- `buf` $\in \{0,1\}^*$: Unread bit sequence. Producers append at the back (`push_bits`); consumers read/remove from the front (`peek_bits`, `shift_bits`). Prefix constructors, tail-splicers, and speculative rollbacks prepend at the front (`unshift_bits`, `unshift_deque`).
- `status` $\in \{\mathsf{OPEN}, \mathsf{CLOSED}, \mathsf{FAILED}\}$: Strictly monotone lifecycle:
  $$\mathsf{OPEN} \longrightarrow \mathsf{CLOSED} \qquad \text{or} \qquad \mathsf{OPEN} \longrightarrow \mathsf{FAILED}$$
  Once `CLOSED` or `FAILED`, `status` is immutable, `prod = NONE`, and no further producer writes occur (a `CLOSED` channel may still hold unread bits in `buf`).
- $\sigma_{\text{prod}}, \sigma_{\text{cons}} \in \mathcal{S}_{\text{closed}}$: Closed schema states in the module's pattern graphs. $\sigma_{\text{cons}}$ is the full schema expected by the consumer starting at its last value boundary; $\sigma_{\text{prod}}$ is the suffix schema still owed by the producer at the back of `buf` at producer value boundaries (initially $\sigma_{\text{prod}} = \sigma_{\text{cons}}$).
- `aligned` $\in \mathbb{B} = \{\mathrm{true}, \mathrm{false}\}$: `true` iff the consumer has not partially consumed bits from the current $\sigma_{\text{cons}}$ boundary (so bit $0$ of `buf` starts a complete $\sigma_{\text{cons}}$ encoding). Shifting raw bits mid-value sets `aligned := false`; advancing $\sigma_{\text{cons}}$ along a prefix derivative to a clean sub-value boundary (`match /tag`, final-field `demux`, `shift_tag`) restores `aligned := true`.
- `prod` $\in \mathrm{NodeId} \cup \{\mathsf{EXT\_IN}, \mathsf{NONE}\}$: Unique owning producer handle—an active transducer node ID in $N$, the external wire input `EXT_IN`, or `NONE` once closed, failed, or retired.
- `cons` $\in \mathrm{NodeId} \cup \{\mathsf{EXT\_OUT}, \mathsf{NONE}\}$: Unique owning consumer handle—an active transducer node ID in $N$, the external wire output `EXT_OUT`, or `NONE` when detached or retired.
- `scope` $\in \mathbb{N}$: Enclosing speculation scope ID in the rooted scope tree $S$ (root scope is `0`).

**Required ADT Operations (Complexity Targets):**

| Operation | Signature | Semantics | Target Cost |
| --- | --- | --- | --- |
| `push_bits(c, word, k)` | $k \in [0, 32]$ | Append $k$ LSBs of `word` (MSB-first) to back of `c.buf` | $O(1)$ amortized |
| `unshift_bits(c, word, k)` | $k \in [0, 32]$ | Prepend $k$ LSBs of `word` (MSB-first) to front of `c.buf` | $O(1)$ amortized |
| `peek_bits(c, off, k)` | $k \in [0, 32]$ | Read $k$ bits starting at bit offset `off` from front (non-destructive) | $O(1)$ |
| `shift_bits(c, k)` | $k \in [0, 32]$ | Discard $k$ bits from front of `c.buf` | $O(1)$ |
| `unshift_deque(dst, src)` | $c, c'$ | Prepend all bits of `src.buf` in front of `dst.buf`; empty `src` | $O(\lceil\lvert\mathrm{src}\rvert/32\rceil)$ amortized |
| `push_deque(dst, src)` | $c, c'$ | Append all bits of `src.buf` to back of `dst.buf`; empty `src` | $O(\lceil\lvert\mathrm{src}\rvert/32\rceil)$ amortized |
| `close(c)` / `fail(c)` | $c$ | Transition `OPEN` → `CLOSED` or `FAILED`; clear `c.prod := NONE` | $O(1)$ |

The JavaScript implementation uses a growable ring of words. The Wasm
and native runtimes can keep short sequences inline. The abstract
operations describe logical bits. Buffer growth, recycling, and quotas
depend on the target.

### 3.2 Dual-Schema Suffix Invariant $\mathcal{I}(c)$

Separating producer suffix schema $\sigma_{\text{prod}}(c)$ from consumer schema $\sigma_{\text{cons}}(c)$ is essential whenever a prefix constructor (`wrap |tag`) or partial product emitter (`mux`) emits prefix bits ahead of an upstream producer.

Let $w_{\text{read}}(c) \in \{0,1\}^*$ denote the ghost history of bits already shifted by `c.cons` since the last aligned boundary ($w_{\text{read}}(c) = \varepsilon$ whenever `c.aligned = true`), and let $R_c \subseteq \{0,1\}^*$ denote the residual language of suffixes still owed by the producer. By Section 2.3, at any aligned producer position $R_c = \mathcal{L}(\vec{p}_c) = \mathcal{L}(p_1)\cdots\mathcal{L}(p_k)$ for a finite list of schema nodes $\vec{p}_c = [p_1, \dots, p_k] \in V^*$ maintained by the producer's control or DPDA cursor; at a producer value boundary, $\vec{p}_c = [\sigma_{\text{prod}}(c)]$ is a singleton, so $R_c = \mathcal{L}(\sigma_{\text{prod}}(c))$. Every well-formed channel $c$ maintains:

$$\mathcal{I}(c) :\quad \begin{cases}
\forall w_{\text{rem}} \in R_c.\; w_{\text{read}}(c) \cdot c.\text{buf} \cdot w_{\text{rem}} \in \mathcal{L}(\sigma_{\text{cons}}(c)) & \text{if } c.\text{status} = \mathsf{OPEN} \\
w_{\text{read}}(c) \cdot c.\text{buf} \in \mathcal{L}(\sigma_{\text{cons}}(c)) & \text{if } c.\text{status} = \mathsf{CLOSED}
\end{cases}$$

*(Where if `c.status = CLOSED` and `c.buf` has not yet been fully consumed, `c.prod = NONE`.)*

### 3.3 The Unified `splice(src -> dst)` Primitive

Forwarding a value, removing or adding a tag, passing the last field of
a product and handing off a kernel suffix can all use `splice(src -> dst)`.
A failed source propagates failure to the destination and is released.
For a nonfailed source the following rules apply.

**Preconditions:**
1. `src.aligned = true` (the consumer side of `src` is at a fresh value boundary of $\sigma_{\text{cons}}(\text{src})$, so $w_{\text{read}}(\text{src}) = \varepsilon$).
2. `dst` is at a producer value boundary ($R_{\text{dst}} = \mathcal{L}(\sigma_{\text{prod}}(\text{dst}))$) with $\sigma_{\text{cons}}(\text{src}) \equiv \sigma_{\text{prod}}(\text{dst})$ (the full value produced by `src` matches the remaining suffix obligation of `dst`).
3. `src` and `dst` are in compatible scopes (either same scope, or committing an outer `spec` staging buffer).

**Operational Effect of `splice(src -> dst)`:**
1. **Buffer merge.** Preserve the bit order `dst.buf · src.buf`.
   - If the destination buffer is empty, adopt the source buffer. If
     the source buffer is empty, keep the destination buffer.
   - Otherwise prepend the destination bits to the source if the
     destination is shorter or equal, or append the source bits to the
     destination if the source is shorter. The JavaScript counter
     `spliceBitsCopied` counts these logical bits moved. Growing a
     backing store can incur additional copies.
2. **Metadata & Ownership Transfer:**
   - `dst.consSchema` and `dst.aligned` remain unchanged.
   - `dst.prodSchema := src.prodSchema` (if `src` is `OPEN`), transferring $R_{\text{dst}}' := R_{\text{src}}$.
   - `dst.status := src.status`.
   - `dst.prod := src.prod` (and if `src.prod != NONE`, rebind that producer's output port handle from `src` to `dst`).
   - Retire channel `src`.

**Corollary (Inductive Preservation of $\mathcal{I}$):**
Since `src.aligned = true`, $\mathcal{I}(\text{src})$ gives $\forall w_{\text{rem}} \in R_{\text{src}}.\; \text{src.buf} \cdot w_{\text{rem}} \in \mathcal{L}(\sigma_{\text{cons}}(\text{src}))$ (or $\text{src.buf} \in \mathcal{L}(\sigma_{\text{cons}}(\text{src}))$ when `CLOSED`). Because $R_{\text{dst}} = \mathcal{L}(\sigma_{\text{prod}}(\text{dst})) = \mathcal{L}(\sigma_{\text{cons}}(\text{src}))$, substituting $\text{src.buf} \cdot w_{\text{rem}}$ into $\mathcal{I}(\text{dst})$ yields:
$$w_{\text{read}}(\text{dst}) \cdot (\text{dst.buf} \cdot \text{src.buf}) \cdot w_{\text{rem}} \in \mathcal{L}(\sigma_{\text{cons}}(\text{dst}))$$
Thus $\mathcal{I}(\text{dst})$ is preserved under the preconditions above, whether `dst` had a prepended tag (`|+`), a serialized `car` field (`|cons · car`), a mid-value producer on `src`, or a consumer already mid-stream (`aligned = false`).

---

## 4. Polymorphism and Boundary Envelope Specialization (`kTVM-P` → `kTVM`)

K supports parametric polymorphism (e.g., `reverse : list[X] -> list[X]`, `btrie_get : { bits[] key, btrie[V] trie } -> V`) and open structural patterns (`{ X a, ... }`, `< {} nil, ... >`). `kTVM` handles polymorphism in two coordinated stages:

### 4.1 Polymorphic Modules (`kTVM-P`)

A `kTVM-P` module may contain:
- Parameterized schema templates: `schema $list[$X] = union { cons: product { car: $X, cdr: $list[$X] }, nil: unit }`.
- Parameterized procedures: `proc @reverse[$X](%in: $list[$X]) -> (%out: $list[$X])`.
- Open schema positions (`open_product`, `open_union`, `any`) and schema-symbolic instructions (`project .f`, `guard ?$P`, `dpda_copy $X`, `dpda_skip $X`, `dpda_coerce $X -> $Y`).

The [template specializer](../ktvm/specialize.mjs) accepts one closed
input property list per entry port. For an already concrete module it
checks the port count and structural equivalence of each input, then
returns the declared output layouts. Where the incoming wire header
has open markers, distinguish its listed wire layout from the
[effective pattern](PRODUCT_ENVELOPES.md) used by the polymorphic
adapter. The latter closes product nodes visited by the value and
preserves open unions and unused constraints. At the K relation boundary,
[`executeObjectWithKTVM`](../ktvm/lower-kir.mjs) computes the effective
pattern for both frames and enveloped host values. If that pattern
remains open, the adapter binds it before compiling the closed carrier.
See [wire framing](../ktvm/wire.mjs).

### 4.2 Boundary compatibility and shape refinement

For a polymorphic template, `specializeKTVM` performs these operations.

1. Bind schema parameters by unifying the entry contracts with the
   supplied input layouts. Repeated bindings must be compatible.
   A structural contradiction raises `KTVMSchemaError`. Ordinary
   relation failure occurs during evaluation.
2. Instantiate reachable procedures. Memoize each instance by procedure,
   parameter schemas, and actual input schemas using Moore keys. Recursive
   calls can reuse an existing instance. This reuse alone gives no
   termination guarantee for an unbounded sequence of distinct schemas.
3. Record local uses of `project`, `demux`, and `mux` in `accessProfiles`.
   Procedure signatures retain their ports. A projection on a singleton
   product becomes a `demux`. On a larger product the specializer also
   drains the other fields and gates the selected output on a barrier.
   An opaque parameter can still travel as one channel.
4. Specialize guards and coercions. Equal concrete layouts allow a
   `splice`. Different compatible layouts can require a `coerce`.
   Remove unreachable `switch` arms when the concrete tag list permits it.
5. Validate the resulting module by default. A separate optimization
   pass may fuse loops and synthesize tables.

The template cache uses the printed module, entry name, and canonical
keys of the input layouts. A hit avoids regenerating the module but
still requires key construction.

The [direct lowerer](../ktvm/lower-kir.mjs) specializes KIR-P at the
given input layout. Its cache is scoped to the supplied object and
includes the entry, input key, and call-order option. It can retry
derivation for an eligible object. Neither route promises an automatic
switch to another engine. The caller chooses any fallback.

The direct lowerer keeps a tag test inside a choice when its failure can
select a local fallback. Product fields are laid out in wire order. Where
an earlier recursive computation can prevent a later failure from being
reached, or an earlier failure can prevent recursion, the lowerer uses
completion barriers to preserve source order. This applies to composition
as well. The [factorization prototype](../factorization/README.md) uses
this route with a closed KIR-P factor and its fixed input layout.

---

## 5. Formal Abstract Machine and Operational Semantics

### 5.1 Machine State $\Sigma$

At runtime, a `kTVM` instance operates over the abstract machine state:

$$\Sigma = \langle N,\; C,\; B,\; S,\; \mathcal{M},\; \text{root\_in},\; \text{root\_out} \rangle$$

Where:
- $\mathcal{M}$ is the immutable loaded `kTVM` module (schemas, DPDA tables, `proc` definitions, `kernel` definitions, static bit-chunk `table`s).
- $N$ is the finite map of active transducer nodes `nid -> NodeState`. Every node carries a `scope: sid`, `status ∈ {ACTIVE, RETIRED}`, and node-kind state.
- $C$ is the finite map of active `BitDeque` channels `cid -> ChannelState`.
- $B$ is the finite map of active partiality barriers `bid -> BarrierState`, where `BarrierState = { guards: Set<cid>, status: PENDING | PASSED | FAILED, waiters: Set<nid> }`.
- $S$ is the tree of active speculation scopes `sid -> ScopeState`, where scope `0` is the root scope, and each child scope `s > 0` records `{ parent: sid, owner: spec_nid, nodes: Set<nid>, chans: Set<cid>, bars: Set<bid>, taps: [(parent_cid, child_cid, replay_buf)], staged: [(child_out_cid, parent_out_cid)] }`.
- `root_in` is the external input `BitDeque` fed from the `k-wire` payload bitstream (`CLOSED` once EOF is reached); `root_out` is the external output `BitDeque` drained to the `k-wire` output bitstream.

### 5.2 Demand-Driven Pull Scheduler & Sequential Settlement

Execution is **demand-driven** from `root_out` (and from the active staging outputs of any active `spec` scope):

1. **Pull Step $\mathsf{pull}(c)$:** Given a channel $c$ whose consumer needs bits (or needs `c.status != OPEN`):
   - If `c.status != OPEN` or `c.prod == NONE`: return immediately (channel is settled or failed).
   - Otherwise, let $u = N[c.\text{prod}]$.
   - **Pre-expansion settlement.** Before expanding a spawn with `after %tok`, drive the outputs of the spawn marked `as %tok` until each closes or fails. Expanding the earlier spawn retires its stub, but its body may still be producing output. If a splice moves a live producer to another channel, the JavaScript scheduler follows the transfer when checking the token. This also applies to a chain of splices.
   - **Single input before expansion.** Settle any `after` dependency first. While the sole input is open, empty and produced by a `match`, step that `match` inline (pulling upstream on demand and counting each step against the quota) before expanding. If the sole input has failed, fail all outputs and retire the call. This lets `/a q` test the tag before expanding `q` without an extra scheduler round-trip. A mismatch fails the call and lets any enclosing choice handle the failure. A buffered prefix or several input channels leave the next read to the callee.
   - **Step $u$:** Execute one small-step transition of node $u$. If $u$ itself blocks waiting for bits on one of its input channels $c_{\text{in}}$, push $u$ onto the explicit iterative demand stack and call $\mathsf{pull}(c_{\text{in}})$.
   - **Cooperative Yield:** When a streaming `kernel` executes `yield out_q, threshold` (because `|out_q.buf| >= threshold` and `out_q.cons != NONE`), stepping $u$ returns control to `out_q.cons` immediately so downstream drains `out_q` before $u$ resumes.
2. **Termination:** Execution finishes when `root_out.status` becomes `CLOSED` (success: output payload is `root_out.buf`, framed with $S_{\text{out}}$) or `FAILED` (ordinary K partial failure: relation is undefined on this input).
3. **Explicit stacks.** The pull scheduler and schema traversal use explicit stacks. Recursive expansion can still exhaust runtime memory, quotas, or target limits.

   `maxSteps` bounds scheduler work. Exact step counts can vary by backend,
   optimization and runtime version. For example, stepping a pending guard
   inline charges the match and saves a retry of the spawn. A fixed budget
   can therefore reach ordinary failure where an earlier runtime exhausted
   its quota.

### 5.3 Network Layer Instructions & Small-Step Rules

Every `proc` body instantiates a finite acyclic local subgraph when expanded, replacing the `spawn` node in-place inside the same scope.

| Instruction | Signature / Syntax | Small-Step Operational Semantics |
| --- | --- | --- |
| **`chan`** | `chan %c : $S` | Allocate fresh `BitDeque` `%c` in current scope: `buf = ε`, `status = OPEN`, `prodSchema = consSchema = $S`, `aligned = true`. |
| **`barrier`** | `barrier %b` | Allocate barrier `%b` (`guards = ∅`, `status = PENDING`, `waiters = ∅`). |
| **`drain`** | `drain %c : $S [-> %b]` | Register `%c` in `%b.guards` (if `%b` given). Runs iterative `dpda_skip($S)` on `%c`. When `%c` reaches valid end-of-value and `CLOSED`: mark guard done; if all guards of `%b` done, set `%b.status := PASSED` and wake all `%b.waiters`. If `%c` fails or has invalid wire bits: set `%b.status := FAILED`, wake waiters, and retire. |
| **`gate`** | `gate %b, %in -> %out` | Wait until `%b.status != PENDING` (pulling `%b`'s pending guard drains first). If `PASSED`: execute `splice(%in -> %out)` and retire. If `FAILED`: `fail(%out)`, cancel `%in`, and retire. |
| **`splice`** | `splice %in -> %out` | Execute `splice(%in -> %out)` (Section 3.3) and retire. Requires $\sigma_{\text{cons}}(\%in) \equiv \sigma_{\text{prod}}(\%out)$ and `%in.aligned = true`. |
| **`coerce`** | `coerce %in : $S1 -> %out : $S2` | If $S_1 \equiv S_2$, degrade to `splice(%in -> %out)`. Otherwise run iterative paired-stack `dpda_coerce($S1 -> $S2)`: read tag/fields under $S_1$, re-encode under $S_2$, close `%out` on completion (or fail `%out` on `%in` failure / incompatible tag). |
| **`const_unit`** | `const_unit -> %out` | Immediately execute `close(%out)` ($0$ bits written) and retire. Requires $\sigma_{\text{prod}}(\%out) \equiv \texttt{unit}$. |
| **`tee`** | `tee %in -> (%o0, ..., %ok)` | Pull chunks (up to 32 bits) from `%in` and `push_bits` to every non-cancelled `%oj`. On `%in.status == CLOSED` (and `buf.length == 0`): `close` all `%oj` and retire immediately. On `%in.status == FAILED`: `fail` all `%oj` and retire. *(Note: if all consumers fail/cancel except one, `tee` may degrade to `splice`.)* |
| **`wrap`** | `wrap \|tag %in -> %out` | Let `w = code(tag, prodSchema(%out))` of width $k$, with payload schema $\sigma_{\text{tag}}$. Push `w` onto `%out` (`push_bits(%out, w, k)`), narrow `prodSchema(%out) := σ_tag`. If `%in.consSchema ≡ σ_tag`, execute `splice(%in -> %out)` immediately and retire. Otherwise degrade to `coerce %in -> %out`. |
| **`match`** | `match /tag %in -> %out` | Pull until `%in.buf.length >= w` (where $w$ is tag width of `consSchema(%in)`). Peek $w$ bits: if invalid code or `!= code(tag)`, set `fail(%out)`, cancel `%in`, and retire. If equal: `shift_bits(%in, w)`, update `consSchema(%in) := σ_tag` keeping **`%in.aligned := true`** (at a value boundary), then execute `splice(%in -> %out)` (or `coerce` if schemas differ) and retire. If `%in` is `FAILED` or `CLOSED` with $< w$ bits: `fail(%out)` and retire. |
| **`demux`** | `demux %in : $P -> (f0: %c0, ..., f_last: %last)` | **Fusion Rule:** If `%in.buf == ε`, `%in.aligned == true`, `%in.prod` is a `mux` in the **same scope** with matching product schema `$P` and fields `(f0: %a0, ..., f_last: %a_last)`, then for all $i$: `splice(%ai -> %ci)` and retire both `mux` and `demux`. The cost depends on the number of fields and the buffers at each splice. **Streaming Rule:** Otherwise, for $i = 0 \dots m-2$ in canonical order, run `dpda_copy(S_i)` from `%in` to `%ci` (closing `%ci` at end of field $i$); after field $m-2$ finishes, `%in` stands at the fresh boundary of `S_{m-1}` (`consSchema := S_{m-1}`, `aligned := true`), so execute **`splice(%in -> %last)`** and retire. If `%in` fails at any step, fail all remaining unclosed `%ci` and retire. |
| **`mux`** | `mux (f0: %c0, ..., f_last: %last) -> %out : $P` | **Fusion Rule:** See `demux` above. **Streaming + Tail-Splice Rule:** For $i = 0 \dots m-2$ in canonical order, stream `%ci` to `%out` (`push_bits` / `push_deque`) until `%ci.status == CLOSED` (failing `%out` if any `%ci` fails). Once fields $0 \dots m-2$ are all `CLOSED`, `prodSchema(%out)` has narrowed to `S_{m-1}`: execute **`splice(%last -> %out)`** and retire. See Section 3.3 for the cost of merging the buffered prefix and tail. |
| **`switch`** | `switch (%i0, ...) { case (t0, ...): { body } ... }` | Deterministic prefix-disjoint multi-port branch. Peeks the leading tag code(s) of `%i0, ...` (non-destructively; never shifts bits!). If any inspected `%ij` fails (or closes prematurely), fail all outputs and retire. Once sufficient peek bits exist: if a unique `case` matches, instantiate `body` directly on parent `(in, out)` channels in the current scope and retire `switch`; if none match (and no `default`), fail all outputs and retire. |
| **`spec`** | `spec (%i0, ...) -> (%o0, ...) { branch 0: { ... } ... branch k-1: { ... } }` | Ordered speculative backtracking choice (exact rules in Section 5.4). |
| **`spawn`** | `spawn @proc[$S...](%i...) -> (%o...) [after %tok] [as %tok]` | Allocate a lazy stub in the current scope owning `%o...` and consuming `%i...`. On first pull of any `%oj`, apply the pre-expansion rules of Section 5.2 and expand the stub into the body of `@proc`. |
| **`exec`** | `exec @kernel(%i...) -> (%o...)` | Instantiate a single-node compiled `kernel` in the current scope with initial state `entry`, zeroed local registers, and empty local stacks (Section 5.5). |

**`kTVM-P`-Only Polymorphic Network Instructions** (eliminated during specialization, or executed via runtime schema descriptors):
- `project .f %in : $S -> %out : $Sf`: extracts field `.f` from an `open_product` (draining all other fields via `barrier`).
- `guard ?$P %in -> %out`: verifies/intersects runtime schema against `$P` (`SchemaError` on contradiction; `splice` when satisfied).

### 5.4 Exact Operational Semantics of `spec` (Speculative Choice)

Let `spec (in_0, ..., in_{m-1}) -> (out_0, ..., out_{r-1})` have branches $B_0, \dots, B_{k-1}$ in scope $s_{\text{par}}$:

1. **Empty Choice ($k = 0$):** Immediately `fail(out_l)` for all $l$, cancel inputs, and retire.
2. **Last-Branch Tail Splice ($i = k - 1$):** Instantiate $B_{k-1}$ directly inside $s_{\text{par}}$ wired to the parent `(in_0..in_{m-1})` and `(out_0..out_{r-1})`, and **retire `spec` immediately**. No child scope, replay buffer, or staging buffer is allocated.
3. **Speculative Branch ($i < k - 1$):**
   - Create fresh child scope $s_i$ with `parent = s_par`.
   - For each input $j \in [0, m-1]$, allocate tap channel `in'_j` in $s_i$ backed by a `TAP` producer that pulls from `in_j`, records every bit transferred into `replay_j`, and forwards to `in'_j`.
   - For each output $l \in [0, r-1]$, allocate staging channel `out'_l` in $s_i$ (`prodSchema = consSchema = prodSchema(out_l)`).
   - Instantiate $B_i$ inside $s_i$ connected to `(in'_0..in'_{m-1}) -> (out'_0..out'_{r-1})`.
   - Drive $s_i$ by pulling `out'_0 .. out'_{r-1}` until either:
     - **Case A (All `out'_l` are `CLOSED` — Commit):** Discard all `replay_j`, detach `TAP` nodes (splicing any remaining unread `in'_j` bits back if needed — note: valid K branches drain or consume their inputs cleanly; any still-unread bits in `in'_j` are unshifted back to `in_j` only if unconsumed, otherwise `in_j` advances to the post-branch position), `splice(out'_l -> out_l)` for all $l$, destroy child scope $s_i$, and retire `spec`.
     - **Case B (Some `out'_l` is `FAILED` AND some parent `in_j.status == FAILED` — Upstream Failure Abort):** Destroy child scope $s_i$ (all nodes, channels, barriers in $s_i$), immediately `fail(out_l)` for all $l$, and retire `spec`. **Do NOT try branch $i+1$.**
     - **Case C (Some `out'_l` is `FAILED` AND no parent `in_j` is `FAILED` — Local Mismatch Rollback):** Destroy child scope $s_i$. For every input $j \in [0, m-1]$, restore the parent channel bit-for-bit via `unshift_deque(in_j, replay_j)` (preserving `in_j.consSchema`, `in_j.aligned`, and `in_j.status`). Advance to branch $i + 1$.

*Notice:* If branch $B_i$ diverges (loops forever without closing or failing `out'_l`), Case A/B/C is never reached and $B_{i+1}$ is never tried—preserving exact K branch-order divergence semantics.

### 5.5 Kernel Layer Instructions & Small-Step Rules

A `kernel` is a single transducer node compiled from an acyclic subgraph, a self-tail loop, or a TMC streaming loop. Its local state consists of:
- Input channel handles `%i0 .. %i{m-1}` and output channel handles `%o0 .. %o{r-1}`;
- Current basic-block label `pc` (starts at `entry`);
- Bounded finite-enum registers `reg r : enum(K)` (initialized to `0` or explicit init);
- Optional kernel-local LIFO bit-stacks `stack s : bits` (initially empty; used by virtual-stack kernels like `_lsb_trim`);
- Optional suspended-read state when an input `BitDeque` lacks enough buffered bits and must pull upstream before retrying the current instruction.

| Instruction | Syntax | Operational Semantics |
| --- | --- | --- |
| **`peek_bits`** | `%w = peek_bits %in, @off, k else on_eof` | Ensure `%in.buf.length >= off + k` (pulling `%in` if `OPEN`). If `%in.status == FAILED`, jump to `fail`. If `%in.status == CLOSED` and `%in.buf.length < off + k`, jump to `on_eof`. Else read `k` bits at offset `off` into `%w`. |
| **`shift_bits`** | `shift_bits %in, k` | Discard `k` bits from front of `%in.buf`; sets `%in.aligned := false` unless an explicit schema boundary reset occurs (`shift_tag`). |
| **`shift_tag`** | `shift_tag %in, k -> $S_next` | Discard `k` tag bits from aligned `%in`, updating `consSchema(%in) := $S_next` while keeping `%in.aligned := true`. |
| **`push_bits`** | `push_bits %out, 0b..., k` | Append `k` constant bits to back of `%out.buf`. |
| **`unshift_bits`** | `unshift_bits %out, 0b..., k` | Prepend `k` constant bits onto front of `%out.buf` (requires `%out.aligned == true`). |
| **`set_reg`** | `set_reg r, imm` | Assign integer constant `imm ∈ [0, K-1]` to local register `r`. |
| **`switch_bits`** | `switch_bits %w { case 0b..: goto L ... default: goto Ld }` | Deterministic dispatch on bit temporary `%w`. |
| **`switch_reg`** | `switch_reg r { case 0: goto L ... }` | Deterministic dispatch on finite-enum register `r`. |
| **`stack_push`** | `stack_push s, 0b..., k` | Push `k` bits onto top of local LIFO bit-stack `s`. |
| **`stack_pop`** | `%w = stack_pop s, k else on_empty` | Pop `k` bits from top of `s` into `%w` (or branch to `on_empty` if `s.length < k`). |
| **`stack_clear`** | `stack_clear s` | Discard all bits on local LIFO bit-stack `s` in $O(1)$. |
| **`drain_guard`** | `drain_guard %in : $S` | Run iterative `dpda_skip($S)` to verify `%in` completes cleanly to `CLOSED`; jump to `fail` if `%in` fails or is malformed. (Prevents silent drop of unit/discarded guard failures.) |
| **`dpda_copy`** | `dpda_copy %in -> %out : $S` | Iteratively copy one complete value of schema `$S` from `%in` to `%out`. |
| **`splice`** | `splice %in -> %out` | Transfer `%in` into `%out` via Section 3.3 (kernel relinquishes both handles). |
| **`close`** | `close %out` | Close `%out` (kernel relinquishes `%out`). |
| **`yield`** | `yield %out, N` | If `%out.buf.length >= N` and `%out.cons != NONE`, suspend this kernel and return control to the scheduler so downstream drains `%out`; resume at the next instruction on subsequent pull. |
| **`goto`** | `goto L` | In-place control transfer to basic block `L` ($O(1)$ stack, zero node allocation). |
| **`handoff`** | `handoff @target(%args...) -> (%outs...)` | Replace this kernel in-place with a fresh `spawn @target` (or `exec @target`) on the remaining channels and retire immediately. Valid only when `@target` is wired to remaining outputs. |
| **`retire`** | `retire` | Finish and retire this kernel (validator checks all outputs are closed/spliced/handed off and all inputs are consumed/drained/spliced). |
| **`fail`** | `fail` | Mark every still-owned output channel `FAILED`, cancel owned inputs, and retire. |
| **`table_step`** | `table_step &T, reg_state, (%i...), (%o...) -> exits { 0: L0, ... }` | Execute one or more accelerated multi-bit transitions from `chunk_table &T` (Section 6). |
| **`stack_table_step`** | `stack_table_step &T, reg_state, %in, s, %out -> exits { ... }` | Execute accelerated virtual-stack chunk transitions from `stack_table &T` (Section 6). |
| **`fsm_table_step`** | `fsm_table_step &T, %in, (%o...) -> exits { ... }` | Execute an acyclic multi-bit FSM table lookup from `fsm_table &T` (Section 6). |

---

## 6. Static Bit-Chunk Tables and MWTR Contract

To achieve multi-bit-per-lookup native speed directly over `k-wire`, `kTVM` makes static read-only transition tables first-class module declarations.

### 6.1 Table Kinds

A `kTVM` module may declare three kinds of immutable tables (`table &name ...`):

1. **`chunk_table` (Multi-Port Streaming / TMC Loop Table):**
   - **Header:**
     - `states`: number of abstract FSM/register states $Q$ (mapped from a kernel's `reg_state : enum(Q)`).
     - `inputs`: list of `(port_idx, raw_bits: W_raw, eff_bits: W_eff, compress: none | mask(M) | lut([...]))`.
       - `compress` supports **automatic don't-care bit compression** (e.g., when only `0/1` vs `_` matters, collapsing `W_raw = 12` bits into `W_eff = 6` bits via SWAR `pext`/mask or a tiny LUT, shrinking table size from $2^{12}$ to $2^6$).
     - `outputs`: list of `(port_idx, mode: push | unshift, max_emit_bits)`.
     - `exits`: numbered exit handlers `0 .. E-1`.
   - **Flat Address Space:** Entry index is packed as:
     $$\text{idx} = \bigl(((q \ll W_{\text{eff},0}) \mid \text{compress}_0(\text{peek}_0)) \ll W_{\text{eff},1}\bigr) \mid \dots$$
     If a closed input has fewer bits than the window needs, the runtime takes the short-input path.
   - **Entry Payload:** `(kind: CONT | EXIT(e) | FAIL | NEED_MORE, next_q, shift[0..m-1], emit_word[0..r-1], emit_len[0..r-1])`.
   - **Hot Loop Semantics (`table_step`):** On each iteration, if any output has `|out.buf| >= yield_threshold` (with an active consumer), suspend cooperatively and resume at `table_step` on the next pull. Otherwise, for every input port with `< W_raw` bits buffered and `status == OPEN`, pull upstream to refill; if any input is `FAILED`, jump to `fail`; if any input is `CLOSED` with `< W_raw` bits (so a full `W_raw`-bit chunk cannot be formed without EOF padding), jump to `short` (the exact bit-level CFG fallback). Once all inputs hold $\ge W_{\text{raw}}$ bits, execute in-place: peek `W_raw` bits → compress → 1 array lookup → `shift_bits` → `push_bits`/`unshift_bits` → `q := next_q`. On `CONT`, continue the hot loop; on `EXIT(e)`, `NEED_MORE` (→ `short`), or `FAIL` (→ `fail`), transfer control to the mapped basic block!

2. **`stack_table` (Virtual-Stack 1-Stream + 1-LIFO-Stack Loop Table):**
   - Models single-pass streaming automata that maintain a local LIFO bit-stack (e.g., `_lsb_trim`'s deferred-zero tally `z`).
   - **Header:** `states: Q`, `stream_bits: W_s`, `stack_bits: W_k`, `output_mode: push | unshift`, `exits: E`.
   - **Address:** `(q, peek(stream, W_s), stack_top_encoding(s, W_k))` where `stack_top_encoding` encodes both the available stack depth $\min(|s|, W_k)$ and the top bits so empty-stack vs. non-empty-stack transitions are resolved in a single lookup.
   - **Entry Payload:** `(kind, next_q, shift_stream, pop_stack, push_stack_word, push_stack_len, emit_word, emit_len)`.

3. **`fsm_table` (Acyclic & Cross-Schema Finite Transducer Table):**
   - Compiles acyclic multi-step helpers (including heterogeneous cross-schema transitions such as `int[] -> bits[]`, `_classify_bits`, `_drop16`) into 1 or a few lookups consuming up to `W_raw` bits at once, followed by `EXIT(e)` to emit/splice/handoff.

### 6.2 Verification & MWTR Optimization Contract

Every `table` declaration may carry optional metadata:
- `verified_against: @kernel_name` — names the reference kernel for
  the table. With verification enabled, the validator symbolically
  compares eligible entries up to its configured verification limit.
  This check concerns the table and its kernel.
- `mwtr` records the selected ratio `rho`, estimated table size `bytes`
  and `budget_class`. For a continuing cycle, divide the sum of the
  transition weights by the number of lookups. The minimum such ratio
  measures worst-case progress in the model. Stack tables also account
  for pops. The [cycle-ratio implementation](../ktvm/optimize/mwtr.mjs)
  uses policy improvement. [Table synthesis](../ktvm/optimize/synthesize-tables.mjs)
  records the ratio rounded to four decimal places.

The default table budget is 65,536 bytes across kernels. This is a
compiler budget. Actual cache residency depends on the machine and
workload. A kernel can retain scalar control flow if no suitable table
fits. See the [speed criterion](speed-eval.pdf) for the underlying model.

---

## 7. Operational Guarantees and Correctness Goals

The abstract machine relies on the structural properties below. The validator
checks the static conditions in Section 8.

1. **SPSC Linearity & Dual-Schema Soundness:** Every channel has at most one producer and at most one consumer at all times, and every operational step preserves $\mathcal{I}(c)$ (Section 3.2). No producer ever writes invalid tag ordinals or clobbers an already-prepended consumer schema.
2. **Scheduling.** Each procedure has an acyclic local dependency graph.
   An `after` edge adds an ordering constraint. With a finite acyclic
   wait graph and nonblocking writes, a ready dependency can advance.
   Recursive expansion can continue indefinitely. Execution is also
   subject to storage and step limits.
3. **Exact K Partiality & Branch-Order Fidelity:**
   - Lowering must preserve failure of discarded computations. For instance, a `drain` can signal a `barrier` that gates a sibling output. A channel-use count alone cannot establish that the gate is in the right place.
   - `spec` evaluates branches sequentially in source order, aborts immediately on upstream input failure without rolling back, and never falls through past a diverging earlier branch.
4. **Compiler correctness goal:** For a compatible closed input, the generated
   program should agree with the K evaluator on the result and partial failure.
   Conformance tests compare selected executions across engines. See
   [compiler verification](SEMANTICS.md) for the remaining proof obligations.

---

## 8. Static Validation Rules

[`validateModule`](../ktvm/validator.mjs) checks module structure.
The following checks have different scopes.

1. **Schemas.** Check references, label uniqueness and canonical UTF-8
   byte order, direct alias cycles and the closure of concrete schemas.
2. **Channels.** Check producer and consumer counts within procedures
   and branch bodies, including the use of input and output ports.
3. **Dependencies.** Check the local graph of channels, barriers and
   `after` dependencies for cycles. Recursive expansion can still diverge.
4. **Instructions.** Check port references and schema annotations,
   including equivalence for concrete network splices. The JavaScript
   interpreter checks source alignment when it executes a splice.
5. **Kernels.** Check references to channels, registers, stacks and
   control-flow targets. Lowering must ensure correct retirement and
   alignment on every path.
6. **Tables.** By default, check tables with a `verified_against`
   reference and explicit entries against the named kernel's fallback
   control flow. The default `maxVerifyEntries` is 65,536 per table.
   Larger tables and tables without explicit entries skip simulation.
   Callers can disable the check with `verifyTables: false`.

Equivalence to the source program and a bound on execution space require
separate arguments. See
[verification scope](SEMANTICS.md).

---

## 9. Concrete Textual DSL Grammar (EBNF)

File extensions: `.ktvmp` (`kTVM-P` polymorphic template), `.ktvm` (`kTVM` specialized executable module). The DSL accepts `--` and `//` line comments and `/* ... */` blocks.

**Dual Canonical Format:** `kTVM` supports one shared AST with two lossless 1-to-1 serializations: (1) this human-readable textual DSL (using `packed_base64` for large static tables) as the primary authoring and testing format, and (2) a JSON artifact (`format: "k-tvm"`, `version: 1`) matching `KIR-P`/`kVM` conventions for `backend-api.mjs` and specialization caches.

```ebnf
module        ::= header decl* EOF ;

header        ::= "ktvm" version layer_kind ("entry" PROC_ID)? ";" ;
version       ::= INT "." INT ;
layer_kind    ::= "poly" | "mono" ;

decl          ::= schema_decl
                | proc_decl
                | kernel_decl
                | table_decl ;

(* --- Schemas --- *)
schema_decl   ::= "schema" SCHEMA_ID schema_params? "=" schema_expr ";" ;
schema_params ::= "[" SCHEMA_ID ("," SCHEMA_ID)* "]" ;

schema_expr   ::= "unit"
                | "any"
                | "product" "{" field_spec_list? "}"
                | "open_product" "{" field_spec_list? "..." "}"
                | "union" "{" field_spec_list? "}"
                | "open_union" "{" field_spec_list? "..." "}"
                | SCHEMA_ID ("[" schema_expr ("," schema_expr)* "]")? ;

field_spec_list ::= label ":" schema_expr ("," label ":" schema_expr)* (",")? ;

(* --- Network Procedures --- *)
proc_decl     ::= "proc" PROC_ID schema_params? "(" port_list? ")" "->" "(" port_list? ")"
                  proc_attr* "{" net_stmt* "}" ;
proc_attr     ::= "acyclic" | "branching" | "total" ;
port_list     ::= port_decl ("," port_decl)* ;
port_decl     ::= VAR_ID ":" schema_expr ;

net_stmt      ::= "chan" VAR_ID ":" schema_expr ";"
                | "barrier" VAR_ID ";"
                | "drain" VAR_ID ":" schema_expr ("->" VAR_ID)? ";"
                | "gate" VAR_ID "," VAR_ID "->" VAR_ID ";"
                | "splice" VAR_ID "->" VAR_ID ";"
                | "coerce" VAR_ID ":" schema_expr "->" VAR_ID ":" schema_expr ";"
                | "const_unit" "->" VAR_ID ";"
                | "tee" VAR_ID "->" "(" var_list ")" ";"
                | "wrap" "|" label VAR_ID "->" VAR_ID ";"
                | "match" "/" label VAR_ID "->" VAR_ID ";"
                | "demux" VAR_ID ":" schema_expr "->" "(" labeled_vars? ")" ";"
                | "mux" "(" labeled_vars? ")" "->" VAR_ID ":" schema_expr ";"
                | "project" "." label VAR_ID ":" schema_expr "->" VAR_ID ":" schema_expr ";"
                | "guard" "?" schema_expr VAR_ID "->" VAR_ID ";"
                | "spawn" PROC_ID schema_args? "(" var_list? ")" "->" "(" var_list? ")"
                    ("after" VAR_ID)? ("as" VAR_ID)? ";"
                | "exec" PROC_ID "(" var_list? ")" "->" "(" var_list? ")" ";"
                | switch_stmt
                | spec_stmt ;

schema_args   ::= "[" schema_expr ("," schema_expr)* "]" ;
var_list      ::= VAR_ID ("," VAR_ID)* ;
labeled_vars  ::= label ":" VAR_ID ("," label ":" VAR_ID)* ;

switch_stmt   ::= "switch" "(" var_list ")" "{" switch_arm+ ("default" ":" "{" net_stmt* "}")? "}" ;
switch_arm    ::= "case" "(" pat_tag ("," pat_tag)* ")" ":" "{" net_stmt* "}" ;
pat_tag       ::= "/" label | "_" ;

spec_stmt     ::= "spec" "(" var_list? ")" "->" "(" var_list? ")" "{" spec_branch* "}" ;
spec_branch   ::= "branch" INT ":" "{" net_stmt* "}" ;

(* --- Compiled Kernels --- *)
kernel_decl   ::= "kernel" PROC_ID "(" port_list? ")" "->" "(" port_list? ")"
                  kernel_attr* "{" kernel_res* kernel_block+ "}" ;
kernel_attr   ::= "total" | "tmc" ;

kernel_res    ::= "reg" IDENT ":" "enum" "(" INT ")" ("=" INT)? ";"
                | "stack" IDENT ":" "bits" ";" ;

kernel_block  ::= IDENT ":" kernel_stmt* kernel_term ;

kernel_stmt   ::= VAR_ID "=" "peek_bits" VAR_ID "," "@" INT "," INT "else" IDENT ";"
                | "shift_bits" VAR_ID "," INT ";"
                | "shift_tag" VAR_ID "," INT "->" schema_expr ";"
                | "push_bits" VAR_ID "," BITS_LIT "," INT ";"
                | "unshift_bits" VAR_ID "," BITS_LIT "," INT ";"
                | "set_reg" IDENT "," INT ";"
                | "stack_push" IDENT "," BITS_LIT "," INT ";"
                | VAR_ID "=" "stack_pop" IDENT "," INT "else" IDENT ";"
                | "stack_clear" IDENT ";"
                | "drain_guard" VAR_ID ":" schema_expr ";"
                | "dpda_copy" VAR_ID "->" VAR_ID ":" schema_expr ";"
                | "dpda_coerce" VAR_ID ":" schema_expr "->" VAR_ID ":" schema_expr ";"
                | "splice" VAR_ID "->" VAR_ID ";"
                | "close" VAR_ID ";"
                | "yield" VAR_ID "," INT ";" ;

kernel_term   ::= "goto" IDENT ";"
                | "retire" ";"
                | "fail" ";"
                | "handoff" PROC_ID "(" var_list? ")" "->" "(" var_list? ")" ";"
                | "switch_bits" VAR_ID "{" bit_case+ ("default" ":" "goto" IDENT ";")? "}"
                | "switch_reg" IDENT "{" int_case+ "}"
                | "table_step" TABLE_ID "," IDENT "," "(" var_list ")" "," "(" var_list? ")"
                    "->" "exits" "{" exit_map "}" ";"
                | "stack_table_step" TABLE_ID "," IDENT "," VAR_ID "," IDENT "," VAR_ID
                    "->" "exits" "{" exit_map "}" ";"
                | "fsm_table_step" TABLE_ID "," VAR_ID "," "(" var_list? ")"
                    "->" "exits" "{" exit_map "}" ";" ;

bit_case      ::= "case" BITS_LIT ":" "goto" IDENT ";" ;
int_case      ::= "case" INT ":" "goto" IDENT ";" ;
exit_map      ::= exit_entry ("," exit_entry)* (",")? ;
exit_entry    ::= (INT | "short" | "fail") ":" IDENT ;

(* --- Static Bit-Chunk Tables --- *)
table_decl    ::= "table" TABLE_ID table_kind "{" table_prop* table_entries "}" ;
table_kind    ::= "chunk_table" | "stack_table" | "fsm_table" ;
table_prop    ::= IDENT ":" table_val ";" ;
table_val     ::= INT | FLOAT | STRING | IDENT | PROC_ID
                | "[" (table_val ("," table_val)*)? "]"
                | "{" (IDENT ":" table_val ("," IDENT ":" table_val)*)? "}" ;
table_entries ::= "entries" "{" entry_row* "}"
                | "packed_base64" STRING ";" ;
entry_row     ::= INT "=>" table_val ";" ;

(* --- Lexical Tokens --- *)
SCHEMA_ID     ::= "$" IDENT ;
PROC_ID       ::= "@" IDENT ;
TABLE_ID      ::= "&" IDENT ;
VAR_ID        ::= "%" IDENT ;
BITS_LIT      ::= "0b" ("0" | "1")+ ;
label         ::= IDENT | INT | "+" | "-" | STRING ;
IDENT         ::= [A-Za-z_] [A-Za-z0-9_?'-]* ;
INT           ::= [0-9]+ ;
FLOAT         ::= [0-9]+ "." [0-9]+ ;
STRING        ::= "\"" ([^"\\] | "\\" .)* "\"" ;
```

---

## 10. Worked End-to-End Examples

### 10.1 Polymorphism & Boundary Specialization: `reverse` (`lib/generic.k`)

**Source K (`lib/generic.k`):**
```k
list[X]  = < {} nil, { X car, L cdr } cons > = L;
reverse  = ?list[X] { () xs, {} |nil acc } _reverse ?list[X];
_reverse = ?{ list[X] xs, list[X] acc } <
  { .xs /nil _, .acc acc } .acc,
  { .xs /cons .cdr xs, { .xs /cons .car car, .acc cdr } |cons acc } _reverse
>;
```

**Stage 1 — Polymorphic `kTVM-P` module (`reverse.ktvmp`)**
```ktvm
ktvm 0.1 poly entry @reverse;

schema $list[$X] = union {
  cons: product { car: $X, cdr: $list[$X] },
  nil:  unit
};

proc @reverse[$X](%in: $list[$X]) -> (%out: $list[$X]) {
  chan %acc_u : unit;
  chan %acc   : $list[$X];
  const_unit -> %acc_u;
  wrap |nil %acc_u -> %acc;
  spawn @_reverse[$X](%in, %acc) -> (%out);
}

proc @_reverse[$X](%xs: $list[$X], %acc: $list[$X]) -> (%out: $list[$X]) {
  switch (%xs) {
    case (/nil): {
      chan %u : unit;
      barrier %b;
      match /nil %xs -> %u;
      drain %u : unit -> %b;
      gate %b, %acc -> %out;
    }
    case (/cons): {
      chan %cell    : product { car: $X, cdr: $list[$X] };
      chan %car     : $X;
      chan %cdr     : $list[$X];
      chan %newcell : product { car: $X, cdr: $list[$X] };
      chan %newacc  : $list[$X];
      match /cons %xs -> %cell;
      demux %cell : product { car: $X, cdr: $list[$X] } -> (car: %car, cdr: %cdr);
      mux (car: %car, cdr: %acc) -> %newcell : product { car: $X, cdr: $list[$X] };
      wrap |cons %newcell -> %newacc;
      spawn @_reverse[$X](%cdr, %newacc) -> (%out);
    }
  }
}
```

**Stage 2 — Boundary specialization for an enveloped `list[int[]]`**
Suppose the input envelope supplies `S_in = $list[$int]`. Boundary refinement checks compatibility against `$list[$X]`, binds `$X := $int`, derives `S_out = $list[$int]`, and notices:
- `cons` is accessed (`demux`/`mux`), so `cons` splits into `(%car: $int, %cdr: $list[$int])`.
- `$int` itself is **never** projected or matched inside `@reverse`, so `%car` stays a **single opaque `BitDeque`** of schema `$int`, and `demux` copies its payload according to the concrete `$int` schema. A tail splice can transfer a buffer when the other buffer is empty. When both contain bits, the implementation can move bits and grow the backing store.
- Tag bit-widths resolve statically: `cons = 0b0` (1 bit), `nil = 0b1` (1 bit).

```ktvm
ktvm 0.1 mono entry @reverse__int;

schema $bits = union { 0: $bits, 1: $bits, _: unit };
schema $int  = union { "+": $bits, "-": $bits };
schema $list_int = union {
  cons: product { car: $int, cdr: $list_int },
  nil:  unit
};

proc @reverse__int(%in: $list_int) -> (%out: $list_int) total {
  chan %acc_u : unit;
  chan %acc   : $list_int;
  const_unit -> %acc_u;
  wrap |nil %acc_u -> %acc;          // pushes 1 bit (0b1), closes %acc
  spawn @_reverse__int(%in, %acc) -> (%out);
}

proc @_reverse__int(%xs: $list_int, %acc: $list_int) -> (%out: $list_int) total {
  switch (%xs) {                     // 1-bit peek: 0 -> cons, 1 -> nil
    case (/nil): {
      chan %u : unit;
      barrier %b;
      match /nil %xs -> %u;
      drain %u : unit -> %b;
      gate %b, %acc -> %out;         // forwards the reversed accumulator
    }
    case (/cons): {
      chan %cell    : product { car: $int, cdr: $list_int };
      chan %car     : $int;          // stays opaque single BitDeque!
      chan %cdr     : $list_int;
      chan %newcell : product { car: $int, cdr: $list_int };
      chan %newacc  : $list_int;
      match /cons %xs -> %cell;
      demux %cell : product { car: $int, cdr: $list_int } -> (car: %car, cdr: %cdr);
      mux (car: %car, cdr: %acc) -> %newcell : product { car: $int, cdr: $list_int };
      wrap |cons %newcell -> %newacc; // prepends the cons ordinal
      spawn @_reverse__int(%cdr, %newacc) -> (%out);
    }
  }
}
```

The reference VM runs both complete modules on the same closed wire
schema. The [documentation test](../tests/test-doc-examples.mjs) runs
them on `[1,2,3]` and checks `[3,2,1]`.

### 10.2 Generated bit-chunk table for `lsb_add`

Run the optimizer suite from the repository root.

```sh
node ktvm/test-optimize.mjs
```

The `lsb_add` test lowers [the integer fixture](../ktvm/fixtures/integer-streaming.k),
generates a populated carry table, round-trips its textual module, and
checks the optimized result against the original. It also checks
register promotion and table lookups.

### 10.3 Virtual-stack excerpt for `_lsb_trim`

This excerpt illustrates the kernel-local LIFO bit stack. The complete
kernel and table are generated from [the integer fixture](../ktvm/fixtures/integer-streaming.k)
and exercised by [the optimizer tests](../ktvm/test-optimize.mjs).

```ktvm
kernel @_lsb_trim_kernel(%in: $bits) -> (%out: $bits) total tmc {
  reg mode : enum(2) = 0;            // 0 = scan, 1 = flush deferred '0's
  stack z  : bits;                   // local LIFO tally of pending '0' tags

  entry:
    yield %out, 64;
    stack_table_step &tab_lsb_trim, mode, %in, z, %out -> exits {
      short: slow_step,
      0:     exit_eof,
      fail:  err
    };

  slow_step:
    switch_reg mode {
      case 0: goto scan;
      case 1: goto flush;
    }

  scan:
    %t = peek_bits %in, @0, 2 else err;
    switch_bits %t {
      case 0b10: goto scan_eof;      // '_': drop all deferred '0's in z!
      case 0b00: goto scan_zero;     // '0': defer onto local stack z
      case 0b01: goto scan_one;      // '1': flush z then emit '1'
      default:   goto err;
    }

  scan_eof:
    shift_tag %in, 2 -> unit;
    drain_guard %in : unit;
    stack_clear z;
    goto exit_eof;

  scan_zero:
    shift_tag %in, 2 -> $bits;
    stack_push z, 0b0, 1;
    goto entry;

  scan_one:
    shift_tag %in, 2 -> $bits;
    %_top = stack_pop z, 1 else emit_one_scan;
    push_bits %out, 0b00, 2;
    set_reg mode, 1;
    goto entry;

  flush:
    %_top = stack_pop z, 1 else emit_one_scan;
    push_bits %out, 0b00, 2;
    goto entry;

  emit_one_scan:
    push_bits %out, 0b01, 2;
    set_reg mode, 0;
    goto entry;

  exit_eof:
    push_bits %out, 0b10, 2;
    close %out;
    retire;

  err:
    fail;
}
```

### 10.4 Branching recursion excerpt for Karatsuba `lsb_mul`

This excerpt illustrates the emitted `after %tok` dependencies between
recursive siblings. The helper declarations live in the generated
module. [The Wasm suite](../ktvm/wasm/test-wasm.mjs) exercises compiled
Karatsuba multiplication.

```ktvm
proc @lsb_mul_karatsuba(%x: $bits, %y: $bits) -> (%out: $bits) branching total {
  chan %x0 : $bits;  chan %x1 : $bits;
  chan %y0 : $bits;  chan %y1 : $bits;
  chan %k  : $bits;  chan %k0 : $bits;  chan %k1 : $bits;  chan %k2 : $bits;
  chan %xlo : $bits; chan %xhi : $bits;
  chan %ylo : $bits; chan %yhi : $bits;
  chan %xlo0 : $bits; chan %xlo1 : $bits; chan %xhi0 : $bits; chan %xhi1 : $bits;
  chan %ylo0 : $bits; chan %ylo1 : $bits; chan %yhi0 : $bits; chan %yhi1 : $bits;
  chan %sx : $bits;  chan %sy : $bits;
  chan %z0 : $bits;  chan %z2 : $bits;  chan %z3 : $bits;

  tee %x -> (%x0, %x1);
  tee %y -> (%y0, %y1);
  spawn @half_max_tally(%x0, %y0) -> (%k);
  tee %k -> (%k0, %k1, %k2);

  spawn @lsb_split(%x1, %k0) -> (%xlo, %xhi);
  spawn @lsb_split(%y1, %k1) -> (%ylo, %yhi);

  tee %xlo -> (%xlo0, %xlo1);
  tee %xhi -> (%xhi0, %xhi1);
  tee %ylo -> (%ylo0, %ylo1);
  tee %yhi -> (%yhi0, %yhi1);

  spawn @lsb_add(%xlo1, %xhi1) -> (%sx);
  spawn @lsb_add(%ylo1, %yhi1) -> (%sy);

  // Sequential sibling settlement: each recursive subtree retires into a plain
  // BitDeque before the next expands -> O(log n) peak live nodes!
  spawn @lsb_mul(%xlo0, %ylo0) -> (%z0) as %t0;
  spawn @lsb_mul(%xhi0, %yhi0) -> (%z2) after %t0 as %t1;
  spawn @lsb_mul(%sx,   %sy)   -> (%z3) after %t1;

  spawn @_karatsuba_combine(%k2, %z0, %z2, %z3) -> (%out);
}
```

---

## 11. Implementation map

1. **Core IR, Validator, Specializer & Reference VM (`ktvm/`):**
   - `ast.mjs`, `parser.mjs`, `printer.mjs`: round-trip `.ktvmp`/`.ktvm` DSL + `format: "k-tvm"` JSON export.
   - `schema.mjs`: Moore quotient minimization (`mooreKey`, `schemasEquivalent`), node-list prefix derivatives (`normalizeNodeList`, `nodeListComplete`, `stepNodeListTag`, `stepNodeListLabel`), bit-level $s$-language wire equivalence (`wireLanguageKey`, `wireLanguagesEqual`), and bridge to K's `intersectPropertyListPatterns`.
   - `validator.mjs` checks module structure and eligible tables as described in Section 8.
   - `bit-deque.mjs`: power-of-2 ring-buffer `BitDeque` ADT (full 8-tuple channel state + `prodNodeList`/`consNodeList` helpers) with configurable byte quotas (`maxBitDequeBytes`).
   - `specialize.mjs`: standalone `specializeKTVM(mod, entry, inputPlist)` returns the specialized module, entry, and boundary schemas or throws a schema error.
   - `vm.mjs` & `wire.mjs`: strictly iterative small-step reference interpreter, unified 1-state DPDA `SchemaCursor`, aligned-offset raw-buffer scanner (`scanBufferAlignedOffset`), iterative `k-wire` boundary codec, and runtime quotas (`maxBitDequeBytes`, `maxNodes`, `maxSteps`).
   - Tested by `ktvm/test-ktvm.mjs`.
2. **KIR-P lowering and standard-library checks (`ktvm/lower-kir.mjs`)**
   - Lowers all `KIR-P` opcodes (`usedPaths`, deterministic `switch` vs. `spec`, `isBranchingRecursive` `after %tok`, optional `retypeObjectRelationForBackend` fallback).
   - Exposed via `backend-api.mjs` and `harness/cli.mjs`. Run `npm run test:full` to include kTVM conformance checks.
   - Tested by `ktvm/test-conformance.mjs` against `conformance/`, `lib/generic.k`, `lib/integer.k`, `lib/ieee.k`, `lib/djson.k`, `ktvm/fixtures/integer-streaming.k`, and differential fuzzing.
3. **`kTVM → kTVM` Optimization Passes (`ktvm/optimize/`):**
   - CPS symbolic `kernel` fusion, bounded short-bit unfolding, entry-guard `spec → switch` compilation, and TMC forward streaming (register & local LIFO `stack` promotion).
   - Bit-chunk / stack-chunk / heterogeneous FSM table synthesis (`SWAR` compression, `64 KiB` default L1 `MWTR` budget, graceful wide-alphabet `CFG` fallback, default symbolic table verification).
   - Tested by `ktvm/test-optimize.mjs`.
4. **WebAssembly & Native C/LLVM Backends (`ktvm/wasm/`, `ktvm/llvm/`):**
   - `ktvm/wasm/` lowers concrete `.ktvm` to WAT/Wasm via `wabt` with a bump arena, `<= 128b`-inline + growable power-of-2 ring-buffer `BitDeque`s with global quota, static data segments for chunk tables, and an iterative worklist pull scheduler. Integrated directly into the terminal and browser REPLs (`:engine ktvm-wasm` / `--engine=ktvm-wasm`) and tested by `ktvm/wasm/test-wasm.mjs`.
   - `ktvm/llvm/` lowers concrete `.ktvm` to C/LLVM IR linked against `ktvm/llvm/runtime.h`. The backend tests are in `ktvm/llvm/test-llvm.mjs`.
