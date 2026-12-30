/- The first pass records target numbers in the local namespace of
   each header. I ranges over all original nodes of all headers, L
   over label allocations (including repeated spellings), H over headers. -/
import formal.CParseTrace

namespace Pattern.CBind.Arena.Parse
open Loop Vec
open ProductEnvelope (Kind)

structure Input (I L H : Type) where
  table : H → List I
  group : I → H
  ordinal : I → Nat
  kind : I → Kind
  refs : I → List (L × Nat)
  name : L → String
  node : I → Block
  head : L → Block
  index : H → Desc
  row : I → Desc
  chars : L → Desc
  raw : L → Nat → UInt8

variable {I L H : Type} {p : Input I L H} {m t : State}

def Input.target (p : Input I L H) (i : I) (n : Nat) :=
  (p.table (p.group i))[n]?.getD i

def Input.rows (p : Input I L H) (i : I) : Row I :=
  ⟨p.kind i,(p.refs i).map fun e => (p.name e.1,p.target i e.2)⟩

def Input.record (p : Input I L H) (e : L × Nat) := ((p.head e.1).ptr,e.2)

-- The actual guard looks back just one edge.
def ascending : List String → Bool
  | [] | [_] => true
  | x::y::ys => decide (x < y) && ascending (y::ys)

theorem ordered {xs : List String} (ok : ascending xs = true) : Ordered xs := by
  match xs with
  | [] => exact .nil
  | [x] => exact List.pairwise_singleton _ _
  | x::y::ys =>
    simp only [ascending,Bool.and_eq_true,decide_eq_true_eq] at ok
    have tail := ordered ok.2
    refine List.pairwise_cons.mpr ⟨?_,tail⟩
    intro z seen
    rcases List.mem_cons.mp seen with rfl|mem
    · exact ok.1
    exact String.lt_trans ok.1 ((List.pairwise_cons.mp tail).1 _ mem)

-- A key is stable even when the corresponding vector grows.
inductive Key (I L H : Type) where
  | node (i : I)
  | label (l : L)
  | index (g : H)
  | row (i : I)
  | chars (l : L)

def inventory (p : Input I L H) : Key I L H → Piece
  | .node i => .object (p.node i) (nodeBytes (p.kind i) (p.ordinal i) (p.row i))
  | .label l => .object (p.head l) (labelBytes (p.raw l) (p.chars l))
  | .index g => .vector pointers (p.index g) ((p.table g).map fun i => (p.node i).ptr)
  | .row i => .vector pending (p.row i) ((p.refs i).map p.record)
  | .chars l => .vector scalars (p.chars l) ((p.name l).toList.map Char.toNat)

-- Only the reader events, with their local numbering and guards,
-- are assumed here. No address, vector or heap invariant is required.
structure ReadOK (p : Input I L H) : Prop where
  present : ∀ g, p.table g ≠ []
  number : ∀ i, (p.table (p.group i))[p.ordinal i]? = some i
  localIds : ∀ g i, i ∈ p.table g → p.group i = g
  variableEmpty : ∀ i, p.kind i = .any → p.refs i = []
  sorted : ∀ i, ascending ((p.refs i).map fun e => p.name e.1) = true

-- Separation and the contents of each active buffer follow from the
-- same history, including interleaved appends to different vectors.
structure First (p : Input I L H) (m : State) : Prop extends ReadOK p where
  valid : Valid m
  node : ∀ i, Owner m (p.node i) (nodeBytes (p.kind i) (p.ordinal i) (p.row i))
  label : ∀ l, Owner m (p.head l) (labelBytes (p.raw l) (p.chars l))
  nodes : ∀ i j, p.node i = p.node j → i = j
  heads : ∀ l k, p.head l = p.head k → l = k
  distinct : ∀ l i, p.head l ≠ p.node i
  index : ∀ g, Built pointers m (p.index g) ((p.table g).map fun i => (p.node i).ptr)
  rows : ∀ i, Built pending m (p.row i) ((p.refs i).map p.record)
  text : ∀ l, Built scalars m (p.chars l) ((p.name l).toList.map Char.toNat)
  rowsApart : ∀ i j, 0 < (p.row i).cap → 0 < (p.row j).cap →
    (p.row i).data = (p.row j).data → i = j
  tableApart : ∀ g i, 0 < (p.index g).cap → 0 < (p.row i).cap →
    (p.index g).data ≠ (p.row i).data
  charsApart : ∀ l i, 0 < (p.chars l).cap → 0 < (p.row i).cap →
    (p.chars l).data ≠ (p.row i).data
  charsNode : ∀ l i, 0 < (p.chars l).cap → (p.chars l).data ≠ p.node i

theorem first (input : ReadOK p) (events : History _ m (inventory p)) : First p m := by
  have inv := history events
  have node (i : I) : Owner m (p.node i) (nodeBytes (p.kind i) (p.ordinal i) (p.row i)) :=
    inv.holds (.node i)
  have label (l : L) : Owner m (p.head l) (labelBytes (p.raw l) (p.chars l)) :=
    inv.holds (.label l)
  have rows (i : I) : Built pending m (p.row i) ((p.refs i).map p.record) := inv.holds (.row i)
  have tables (g : H) : Built pointers m (p.index g) ((p.table g).map fun i => (p.node i).ptr) :=
    inv.holds (.index g)
  have text (l : L) : Built scalars m (p.chars l) ((p.name l).toList.map Char.toNat) :=
    inv.holds (.chars l)
  have apart {x y : Key I L H} (atX : (inventory p x).block ∈ m.blocks)
      (eq : (inventory p x).block = (inventory p y).block) : x = y :=
    inv.separate x y (not_empty inv.valid atX) eq
  refine ⟨input,inv.valid,node,label,?_,?_,?_,tables,rows,text,?_,?_,?_,?_⟩
  · exact fun i j eq => Key.node.inj (apart (x := .node i) (y := .node j) (node i).1 eq)
  · exact fun l k eq => Key.label.inj (apart (x := .label l) (y := .label k) (label l).1 eq)
  · intro l i eq
    cases apart (x := .label l) (y := .node i) (label l).1 eq
  · intro i j pos _ eq
    exact Key.row.inj (apart (x := .row i) (y := .row j) (live (rows i).ok.2 pos) eq)
  · intro g i pos _ eq
    cases apart (x := .index g) (y := .row i) (live (tables g).ok.2 pos) eq
  · intro l i pos _ eq
    cases apart (x := .chars l) (y := .row i) (live (text l).ok.2 pos) eq
  · intro l i pos eq
    cases apart (x := .chars l) (y := .node i) (live (text l).ok.2 pos) eq

def First.layout (h : First p m) : Nodes I :=
  ⟨p.node,24,h.nodes,fun i => by rw [(h.node i).size]; decide⟩

theorem First.normal (h : First p m) (i : I) : Normal (p.rows i) := by
  constructor
  · simpa [labels,Input.rows,Function.comp_def] using ordered (h.sorted i)
  · intro eq
    simp [Input.rows,h.variableEmpty i eq]

theorem First.count (h : First p m) (i : I) : (p.row i).n = (p.refs i).length := by
  simpa using (h.rows i).ok.2.length

theorem First.length (h : First p m) (g : H) : (p.index g).n = (p.table g).length := by
  simpa using (h.index g).ok.2.length

def slot (v : Desc) (j : Nat) := v.data.ptr+j*24

theorem First.edge (h : First p m) {i : I} {j : Nat} {e : L × Nat}
    (seen : (p.refs i)[j]? = some e) :
    word m.bytes (slot (p.row i) j) 8 = (p.head e.1).ptr ∧
    word m.bytes (slot (p.row i) j+8) 4 = e.2 ∧
    word m.bytes (slot (p.row i) j+16) 8 = 0 := by
  have lt := (List.getElem?_eq_some_iff.mp seen).choose
  have cell := (h.rows i).ok.2.cells j (by rw [h.count]; exact lt)
  simp only [Vec.read,pending,List.getElem?_map,seen,Option.map_some,Input.record,
    part (by decide : 16+8 ≤ 24),part (by decide : 0+8 ≤ 24),part (by decide : 8+4 ≤ 24),
    Nat.add_zero,slot] at cell ⊢
  split at cell
  · rename_i zero
    have pair := Prod.mk.inj (Option.some.inj (show _ = some (p.record e) from cell))
    exact ⟨pair.1,pair.2,zero⟩
  exact (Option.noConfusion (show none = some (p.record e) from cell))

theorem First.lookup (h : First p m) {i : I} {n : Nat} (lt : n < (p.index (p.group i)).n) :
    word m.bytes ((p.index (p.group i)).data.ptr+n*8) 8 = (p.node (p.target i n)).ptr ∧
    p.group (p.target i n) = p.group i := by
  rw [h.length] at lt
  have seen : (p.table (p.group i))[n]? = some (p.target i n) := by
    simp [Input.target,List.getElem?_eq_getElem lt]
  exact ⟨(single (h.index (p.group i)).ok.2 (i := n)
    (by rw [List.getElem?_map,seen]; rfl)).2,h.localIds _ _ (List.mem_iff_getElem?.mpr ⟨n,seen⟩)⟩

-- Recover original identities from addresses. No injectivity of
-- spelling is required, just injectivity of the object addresses.
noncomputable def inverse {A : Type} (obj : A → Block) (q : Nat) : Option A := by
  classical
  exact if h : ∃ x, (obj x).ptr = q then some (Classical.choose h) else none

theorem inverse_ok {A : Type} {obj : A → Block} (valid : Valid m)
    (liveB : ∀ i, obj i ∈ m.blocks) (inj : ∀ i j, obj i = obj j → i = j)
    (q : Nat) (i : A) : inverse obj q = some i ↔ q = (obj i).ptr := by
  unfold inverse
  split
  · rename_i ex
    have chosen := Classical.choose_spec ex
    rw [Option.some.injEq]
    constructor
    · intro eq; rw [← eq,chosen]
    intro eq
    apply inj
    apply Classical.byContradiction
    intro ne
    have diff := separate valid (liveB (Classical.choose ex)) (liveB i) ne
    have := (valid.owned _ (liveB (Classical.choose ex))).1
    have := (valid.owned _ (liveB i)).1
    unfold Block.Apart at diff
    omega
  · rename_i no
    exact ⟨by intro h; contradiction,fun e => (no ⟨i,e.symm⟩).elim⟩

noncomputable def context (p : Input I L H) (m : State) : Context I :=
  ⟨inverse p.node,fun q => (inverse p.head q).map p.name,m.epoch⟩

theorem First.nodeAt (h : First p m) (q : Nat) (i : I) :
    (context p m).node q = some i ↔ q = (p.node i).ptr :=
  inverse_ok h.valid (fun x => (h.node x).1) h.nodes q i

theorem First.labelAt (h : First p m) (q : Nat) (l : L) :
    inverse p.head q = some l ↔ q = (p.head l).ptr :=
  inverse_ok h.valid (fun x => (h.label x).1) h.heads q l

#print axioms first
#print axioms First.edge
#print axioms First.lookup
#print axioms inverse_ok
end Pattern.CBind.Arena.Parse
