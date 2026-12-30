/- Reading the visitor image. Project the arena history onto individual
   rule allocations, the final writes to KWord descriptors, and the K_ADD
   history of each word. Calls contain pointers to interned slots. -/
import formal.CRuleBuild
import formal.CStackRun

namespace Pattern.CBind.Arena.Frames.Image
open Vec Visit Intern
open FactorHandles (Bits)
open Boundary (levels)
open Boundary.C (number)
open ProductEnvelope (WireFits Fits effective)

variable {I : Type} {p m : State} {d : Nodes I} {env : Loop.Context I}
  {rows : I → Row I} {v : Desc} {callsAt : Nat → Nat} {js : List Nat}

attribute [local irreducible] word

-- Last-writer projections. No constraint on padding or other fields
-- such as next, which can be changed by a later rehash.
def Bytes (m : State) (q n x : Nat) :=
  ∀ k < n, m.bytes (q+k) = byte x k

def callBytes (ptr k : Nat) := if k < 8 then 0 else byte ptr (k-8)

theorem decoded_call {ptr : Nat} (small : ptr < 256^8) :
    calls.decode (window (callBytes ptr) 0 48) = some ptr := by
  let f := window (callBytes ptr) 0 48
  have op : word f 0 4 = 0 := by
    apply word_load (by decide)
    intro j lt
    have zero : byte 0 j = 0 := by clear lt; induction j <;> simp_all [byte]
    simp [f,window,callBytes,show j < 48 by omega,show j < 8 by omega,zero]
  have target : word f 8 8 = ptr := by
    apply word_load small
    intro j lt
    simp [f,window,callBytes,show 8+j < 48 by omega,show ¬8+j < 8 by omega,show 8+j-8 = j by omega]
  change (if word f 0 4 = 0 then some (word f 8 8) else none) = _
  rw [op,if_pos rfl,target]

-- A pause covers interleaved work that leaves the active vector intact.
inductive Word (ptr : Nat → Nat) : State → Desc → List Nat → Prop where
  | zero {m} : Valid m → Word ptr m Vec.empty []
  | call {m v js base j} : Word ptr m v js → Room calls m v base →
      ptr j < 256^8 →
      Word ptr (add calls m v base (callBytes (ptr j))).1
        (add calls m v base (callBytes (ptr j))).2 (js ++ [j])
  | pause {m t v js} : Word ptr m v js → Valid t →
      (0 < v.cap → v.data ∈ t.blocks ∧ Loop.Same m t v.data) → Word ptr t v js

theorem word_history (h : Word callsAt m v js) :
    Parse.Built calls m v (js.map callsAt) := by
  induction h with
  | zero ok => exact .zero ok
  | call _ room small ih =>
    rw [List.map_append,List.map_singleton]
    exact .append ih ⟨_,_,room,decoded_call small,rfl⟩
  | pause _ valid keep ih => exact .pause ih valid keep

-- Reconstruct a descriptor at an actual array offset. Block size is
-- ghost information recovered from the capacity and sizeof(KStep).
def readWord (m : State) (q : Nat) : Desc :=
  let cap := word m.bytes (q+12) 4
  ⟨⟨word m.bytes q 8,cap*48⟩,word m.bytes (q+8) 4,cap⟩

structure Arm (m : State) (ptr : Nat → Nat) (q : Nat) (js : List Nat) : Prop where
  writes : ∃ v, Word ptr m v js ∧ Bytes m q 8 v.data.ptr ∧
    Bytes m (q+8) 4 v.n ∧ Bytes m (q+12) 4 v.cap ∧ v.data.ptr + v.data.size < 256^8

theorem read_arm {q : Nat} (a : Arm m callsAt q js) :
    Stores calls m (readWord m q) (js.map callsAt) ∧
      (readWord m q).data.ptr + (readWord m q).data.size < 256^8 := by
  obtain ⟨⟨⟨ptr,size⟩,n,cap⟩,hist,b₀,b₁,b₂,limit⟩ := a.writes
  obtain ⟨valid,stored⟩ := (word_history hist).ok
  obtain ⟨x,y,z⟩ := Parse.bounds valid stored
  have sz : size = cap*48 := stored.size
  unfold readWord
  rw [word_load x b₀,word_load y b₁,word_load z b₂]
  dsimp only
  rw [← sz]
  exact ⟨stored,limit⟩

-- The call list is the result of define, in emission order. Freshness
-- is derived from an arena grant after the parser's allocations.
structure Record (p m : State) (ptr : Nat → Nat) (addr x : Nat) (arms : Arms Nat) : Prop where
  allocation : ∃ before z, Preserves p before ∧ Grant before z ⟨addr,56⟩ 56 ∧
    ∀ k < 8, m.bytes (addr+28+k) = z.bytes (addr+28+k)
  live : (⟨addr,56⟩ : Block) ∈ m.blocks
  source : Bytes m (addr+8) 8 x
  count : Bytes m (addr+24) 4 arms.length
  small : arms.length < 256^4
  array : ∀ (j : Nat) js, arms[j]? = some js →
    ∃ base, base < 256^8 ∧ Bytes m (addr+40) 8 base ∧
      (⟨base,arms.length*16⟩ : Block) ∈ m.blocks ∧ Arm m ptr (base+j*16) js

variable [DecidableEq I] {s : Output I} {hash : I → Nat} {root : I} {limit : Nat}

noncomputable def address (s : Output I) (ptr : Nat → Nat) (i : I) := ptr (idx i s.pool.keys)

def program (s : Output I) (rows : I → Row I) (i : I) :=
  if i ∈ s.pool.keys then compile rows i else []

noncomputable def layout (env : Loop.Context I) (s : Output I) (ptr : Nat → Nat)
    (m : State) (limit : Nat) : Layout I :=
  { addr := address s ptr
    resolve := fun q => (env.node (word m.bytes (q+8) 8)).filter (fun i => decide (i ∈ s.pool.keys))
    arm := fun i b =>
      let q := address s ptr i
      let n := word m.bytes (q+24) 4
      readWord m (word m.bytes (q+40) 8 + number (b.take (levels n n))*16)
    endBit := limit }

structure History (p m : State) (d : Nodes I) (s : Output I) (ptr : Nat → Nat) : Prop where
  valid : Valid m
  old : Preserves p m
  rule : ∀ i ∈ s.pool.keys,
    Record p m ptr (address s ptr i) (d.obj i).ptr (s.calls i)

theorem linked (dec : Loop.Decoded env p d rows) (mem : History p m d s callsAt) (i : I) :
    Linked (layout env s callsAt m limit) m i ↔ i ∈ s.pool.keys := by
  constructor
  · intro l
    have eq := l.1
    simp only [layout,Option.filter] at eq
    split at eq
    · split at eq
      · cases eq; exact of_decide_eq_true ‹_›
      contradiction
    contradiction
  intro hi
  have recd := mem.rule i hi
  have src := word_load (addressable dec.ready.valid (dec.ready.live i)) recd.source
  have node : env.node (d.obj i).ptr = some i := (dec.addresses.2.1 _ i).mpr rfl
  exact ⟨by simp [layout,src,node,hi],recd.live⟩

theorem built (dec : Loop.Decoded env p d rows) (mem : History p m d s callsAt) :
    Built p m (layout env s callsAt m limit) := by
  refine ⟨mem.valid,mem.old,?_,?_⟩
  · intro i link live
    have recd := mem.rule i ((linked dec mem i).mp link)
    obtain ⟨_,_,old,grant,_⟩ := recd.allocation
    have apart := grant.apart _ (old.live _ live)
    simp [Block.Apart,layout] at apart
    omega
  · intro i link
    have recd := mem.rule i ((linked dec mem i).mp link)
    obtain ⟨_,z,_,grant,same⟩ := recd.allocation
    have cold (off : Nat) (lo : 28 ≤ off) (hi : off ≤ 32) :
        field m (address s callsAt i) off = 0 := by
      apply word_load (by decide)
      intro j lt
      have zero : byte 0 j = 0 := by clear lt; induction j <;> simp_all [byte]
      rw [zero,show address s callsAt i + off + j =
        address s callsAt i + 28 + (off+j-28) by omega,same _ (by omega)]
      rw [show address s callsAt i + 28 + (off+j-28) =
        address s callsAt i + (off+j) by omega]
      exact grant.zero (off+j) (by omega)
    exact ⟨cold 28 (by decide) (by decide),cold 32 (by decide) (by decide)⟩

theorem table (dec : Loop.Decoded env p d rows) (mem : History p m d s callsAt)
    (inv : Progress hash (compile rows) root s) (endAt : s.built = s.pool.keys.length)
    (small : limit+1 < 256^4) :
    Table (layout env s callsAt m limit) m (program s rows) := by
  have count (i) (hi : i ∈ s.pool.keys) :
      word m.bytes (address s callsAt i+24) 4 = (compile rows i).length := by
    have recd := mem.rule i hi
    rw [word_load recd.small recd.count,(produced inv endAt hi).2,List.length_map]
  refine ⟨small,fun i link => ?_,?_⟩
  · have hi := (linked dec mem i).mp link
    rw [program,if_pos hi]
    exact count i hi
  intro i b body c step
  by_cases hi : i ∈ s.pool.keys
  · rw [program,if_pos hi] at step
    unfold select at step
    dsimp only at step
    split at step
    · contradiction
    obtain ⟨xs,hit,eq⟩ := Option.map_eq_some.mp step
    obtain ⟨rfl,rfl⟩ := Prod.mk.inj eq
    obtain ⟨closed,refs⟩ := produced inv endAt hi
    have fetch := (mem.rule i hi).array (number (b.take
      (levels (compile rows i).length (compile rows i).length)))
      (xs.map (fun k => idx k s.pool.keys)) (by rw [refs,List.getElem?_map,hit]; rfl)
    obtain ⟨base,bound,ptr,_,arm⟩ := fetch
    refine ⟨(linked dec mem i).mpr hi,fun k hk => (linked dec mem k).mpr
      (closed k (List.mem_flatten.mpr ⟨xs,List.mem_of_getElem? hit,hk⟩)),?_⟩
    simp only [layout,count i hi,word_load bound ptr]
    have result := read_arm arm
    rw [List.map_map] at result
    exact result
  · rw [program,if_neg hi] at step
    simp [select] at step

-- Establish agreement only on reachable inputs. A parsed graph can
-- also contain nodes for the other operand of the unifier.
theorem covered {xs path : List I} {b c : Bits} (walk : Walk (compile rows) xs b c path)
    (inv : Progress hash (compile rows) root s) (endAt : s.built = s.pool.keys.length)
    (seed : ∀ i ∈ xs, i ∈ s.pool.keys) : ∀ i ∈ path, i ∈ s.pool.keys := by
  induction walk with
  | nil => simp
  | @call i b body c mid inside rest tail after read _ _ sub next =>
    have hi := seed i (by simp)
    unfold select at read
    dsimp only at read
    split at read
    · contradiction
    obtain ⟨_,hit,eq⟩ := Option.map_eq_some.mp read
    obtain ⟨rfl,rfl⟩ := Prod.mk.inj eq
    have inner := sub (fun k hk => (produced inv endAt hi).1 k
      (List.mem_flatten.mpr ⟨_,List.mem_of_getElem? hit,hk⟩))
    have later := next (fun k hk => seed k (List.mem_cons_of_mem _ hk))
    intro j hj
    rcases List.mem_cons.mp hj with rfl|more
    · exact hi
    exact (List.mem_append.mp more).elim (inner j) (later j)

def Success (env : Loop.Context I) (d : Nodes I) (rows : I → Row I) (root : I)
    (value : ProductEnvelope.Value) (tail : Bits) (left : I) (out : Output I)
    (ptr : Nat → Nat) (m : State) (limit : Nat) : Prop :=
    let g := layout env out ptr m limit
    let t := program out rows
    let input := payload rows value root ++ tail
    ∃ fuel r ops, (∀ n ≥ fuel, exec t n [root] input {} = some (tail,r)) ∧
      Script t true [root] input {} tail r ops ∧ Sound t r ∧
      graph (adjusted rows r.log) = effective (graph rows) root value ∧
      Fits (graph (adjusted rows r.log)) root value ∧
      Check g d (fun z w => Stable m z ∧ Matches g m z r tail ∧
        (∀ i, Linked g m i → Linked g z i ∧ field z (g.addr i) 28 = 0 ∧
          (field z (g.addr i) 32 = 1 ↔ i ∈ r.empty)) ∧
        ReadyToBind env d (adjusted rows r.log) root left z w) ops m Vec.empty

-- The execution theorem now takes the builder's memory history. No
-- separate grammar, resolver, cold-cache or program agreement premise.
theorem generated {value : ProductEnvelope.Value}
    (dec : Loop.Decoded env p d rows) (finite : Enumeration (graph rows))
    (wire : WireFits (graph rows) root value) (tail : Bits) (left : I)
    (hash : I → Nat) (ptr : Nat → Nat) (limit : Nat)
    (mem : History p m d (build hash (compile rows) root finite.nodes.length) ptr)
    (small : limit+1 < 256^4) (size : (payload rows value root ++ tail).length ≤ limit) :
    Success env d rows root value tail left
      (build hash (compile rows) root finite.nodes.length) ptr m limit := by
  obtain ⟨inv,endAt⟩ := Intern.complete hash (compile rows) root finite.nodes finite.allNodes
  apply visitor dec finite wire tail left (built dec mem) (table dec mem inv endAt small) size
  obtain ⟨path,walk,seen⟩ := Visit.traversal (fun i => Loop.unique (dec.normal i)) wire tail
  have all := covered walk inv endAt (by simpa using inv.start)
  intro i visit
  exact if_pos (all i ((seen i).mpr visit))

#print axioms built
#print axioms table
#print axioms generated
end Pattern.CBind.Arena.Frames.Image
