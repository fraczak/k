/- Second pass of k_parse. Load the target ordinal from the active
   record, check it against this header's n, read nodes.v[target] and
   overwrite just the eight bytes of e.v[j].to. -/
import formal.CParseFirst

namespace Pattern.CBind.Arena.Parse
open Loop Vec

variable {I L H : Type} {p : Input I L H} {m t u : State} {i : I} {j : Nat}
  {e : L × Nat} {b : Block} {done : List (I × Nat)}

def patch (m : State) (v : Desc) (j ptr : Nat) :=
  write m v.data (fun off => if j*24+16 ≤ off ∧ off < j*24+24 then byte ptr (off-(j*24+16))
    else m.bytes (v.data.ptr+off))

theorem patch_ok {v : Desc} {ptr : Nat} (fit : j*24+24 ≤ v.data.size) (small : ptr < 256^8) :
    word (patch m v j ptr).bytes (slot v j+16) 8 = ptr := by
  apply word_load small
  intro k lt
  simp only [patch,write,slot,Nat.add_assoc,Nat.add_sub_cancel_left]
  rw [if_pos (by omega),if_pos (by omega),show j*24+(16+k)-(j*24+16) = k by omega]

theorem patch_off {v : Desc} {ptr q : Nat}
    (outside : q < slot v j+16 ∨ slot v j+24 ≤ q) :
    (patch m v j ptr).bytes q = m.bytes q := by
  simp only [patch,write]
  unfold slot at outside
  split
  · rw [if_neg (by omega),Nat.add_sub_of_le (by omega)]
  rfl

def active (p : Input I L H) (i : I) (j : Nat) := j < (p.row i).n

theorem First.liveRow (h : First p m) (atCell : active p i j) :
    0 < (p.row i).cap ∧ (p.row i).data ∈ m.blocks ∧ j*24+24 ≤ (p.row i).data.size := by
  have cells := (h.rows i).ok.2
  have lt := Nat.lt_of_lt_of_le atCell cells.bound
  have pos := Nat.zero_lt_of_lt lt
  refine ⟨pos,live cells pos,?_⟩
  rw [cells.size]
  have bound := Nat.mul_le_mul_right 24 lt
  rw [Nat.succ_mul] at bound
  exact bound

theorem First.gap (h : First p m) {k : I} {l : Nat} (a : active p i j) (b' : active p k l)
    (ne : (i,j) ≠ (k,l)) :
    slot (p.row i) j+24 ≤ slot (p.row k) l ∨ slot (p.row k) l+24 ≤ slot (p.row i) j := by
  obtain ⟨v,x,fit⟩ := h.liveRow a
  obtain ⟨w,y,fit'⟩ := h.liveRow b'
  unfold slot
  by_cases eq : (p.row i).data = (p.row k).data
  · have same := h.rowsApart i k v w eq
    subst k
    have diff : j ≠ l := fun e' => ne (by rw [e'])
    omega
  have ap := separate h.valid x y eq
  unfold Block.Apart at ap
  omega

-- Keep the label and ordinal of every record, including processed
-- ones. Everything outside the active row buffers is unchanged.
def Frozen (p : Input I L H) (b : Block) :=
  ∀ i, 0 < (p.row i).cap → b ≠ (p.row i).data

structure Through (p : Input I L H) (m t : State) (done : List (I × Nat)) : Prop where
  valid : Valid t
  blocks : t.blocks = m.blocks
  epoch : t.epoch = m.epoch
  frame : ∀ b ∈ m.blocks, Frozen p b → Loop.Same m t b
  prefixBytes : ∀ i j, active p i j → ∀ k < 16,
    t.bytes (slot (p.row i) j+k) = m.bytes (slot (p.row i) j+k)
  filled : ∀ i j e, (i,j) ∈ done → (p.refs i)[j]? = some e →
    e.2 < (p.index (p.group i)).n ∧
    word t.bytes (slot (p.row i) j+16) 8 = (p.node (p.target i e.2)).ptr

theorem beginPass (h : First p m) : Through p m m [] :=
  ⟨h.valid,rfl,rfl,fun _ _ _ _ _ => rfl,fun _ _ _ _ _ => rfl,by simp⟩

theorem Through.edge (s : Through p m t done) (h : First p m) (seen : (p.refs i)[j]? = some e) :
    word t.bytes (slot (p.row i) j) 8 = (p.head e.1).ptr ∧
    word t.bytes (slot (p.row i) j+8) 4 = e.2 := by
  have atCell : active p i j := by
    unfold active; rw [h.count]; exact (List.getElem?_eq_some_iff.mp seen).choose
  obtain ⟨label,target,_⟩ := h.edge seen
  constructor
  · exact (word_eq (fun k lt => s.prefixBytes i j atCell k (by omega))).trans label
  rw [← target]
  apply word_eq
  intro k lt
  rw [Nat.add_assoc]
  exact s.prefixBytes i j atCell _ (by omega)

theorem Through.lookup (s : Through p m t done) (h : First p m) {g : H} {n : Nat} {x : I}
    (seen : (p.table g)[n]? = some x) :
    word t.bytes ((p.index g).data.ptr+n*8) 8 = (p.node x).ptr := by
  have store := (h.index g).ok.2
  have keep := vector_kept (t := t) h.valid store (fun pos =>
    ⟨s.blocks.symm ▸ live store pos,s.frame _ (live store pos) (fun i => h.tableApart g i pos)⟩)
  exact (single keep (i := n) (by rw [List.getElem?_map,seen]; rfl)).2

def step (p : Input I L H) (t : State) (i : I) (j : Nat) : Option State :=
  let idx := p.index (p.group i)
  let n := word t.bytes (slot (p.row i) j+8) 4
  if n ≥ idx.n then none
  else some (patch t (p.row i) j (word t.bytes (idx.data.ptr+n*8) 8))

theorem step_eq (h : First p m) (s : Through p m t done) (seen : (p.refs i)[j]? = some e) :
    step p t i j = if e.2 ≥ (p.table (p.group i)).length then none
      else some (patch t (p.row i) j (p.node (p.target i e.2)).ptr) := by
  simp only [step,(s.edge h seen).2,h.length]
  split
  · rfl
  rename_i ok
  have hit : (p.table (p.group i))[e.2]? = some (p.target i e.2) := by
    simp [Input.target,List.getElem?_eq_getElem (Nat.lt_of_not_ge ok)]
  rw [s.lookup h hit]

theorem advance (h : First p m) (s : Through p m t done) (seen : (p.refs i)[j]? = some e)
    (lt : e.2 < (p.index (p.group i)).n) :
    Through p m (patch t (p.row i) j (p.node (p.target i e.2)).ptr) ((i,j)::done) := by
  have cell : active p i j := by
    unfold active; rw [h.count]; exact (List.getElem?_eq_some_iff.mp seen).choose
  obtain ⟨cap,row,fit⟩ := h.liveRow cell
  have small := addressable h.valid (h.node (p.target i e.2)).1
  refine ⟨write_valid s.valid (s.blocks.symm ▸ row) _,s.blocks,s.epoch,?_,?_,?_⟩
  · intro z hz frozen q hit
    exact (write_frame (separate h.valid hz row (frozen i cap)) _ hit).trans
      (s.frame z hz frozen q hit)
  · intro k l act n bound
    rw [← s.prefixBytes k l act n bound]
    apply patch_off
    by_cases eq : (i,j) = (k,l)
    · cases eq; omega
    have := h.gap cell act eq
    omega
  · intro k l edge mem found
    by_cases eq : (i,j) = (k,l)
    · cases eq
      rw [seen] at found
      cases found
      exact ⟨lt,patch_ok fit small⟩
    have act : active p k l := by
      unfold active; rw [h.count]; exact (List.getElem?_eq_some_iff.mp found).choose
    have gap := h.gap cell act eq
    obtain ⟨bound,old⟩ := s.filled k l edge ((List.mem_cons.mp mem).resolve_left (Ne.symm eq)) found
    refine ⟨bound,Eq.trans ?_ old⟩
    apply word_eq
    intro n hn
    exact patch_off (by omega)


def run (p : Input I L H) : List (I × Nat) → State → Option State
  | [], t => some t
  | (i,j)::todo, t => (step p t i j).bind (run p todo)

def Bad (p : Input I L H) (todo : List (I × Nat)) :=
  ∃ i j e, (i,j) ∈ todo ∧ (p.refs i)[j]? = some e ∧ (p.table (p.group i)).length ≤ e.2

theorem pass (h : First p m) (s : Through p m t done)
    (todo : List (I × Nat)) (cells : ∀ pair ∈ todo, active p pair.1 pair.2) :
    match run p todo t with
    | none => Bad p todo
    | some last => Through p m last (todo.reverse ++ done) := by
  induction todo generalizing t done with
  | nil => exact s
  | cons pair rest ih =>
    obtain ⟨x,y⟩ := pair
    obtain ⟨valid,tail⟩ := List.forall_mem_cons.mp cells
    have lt : y < (p.refs x).length := by rw [← h.count]; exact valid
    have seen := List.getElem?_eq_getElem lt
    rw [run,step_eq h s seen]
    by_cases bad : (p.refs x)[y].2 ≥ (p.table (p.group x)).length
    · rw [if_pos bad]
      exact ⟨x,y,_,List.mem_cons_self,seen,bad⟩
    rw [if_neg bad]
    have next := advance h s seen (by rw [h.length]; exact Nat.lt_of_not_ge bad)
    have branch := ih next tail
    simp only [Option.bind_some,Option.bind,List.reverse_cons,List.append_assoc,
      List.singleton_append]
    split at branch
    · obtain ⟨a,b,z,mem,ord,bad⟩ := branch
      exact ⟨a,b,z,List.mem_cons_of_mem _ mem,ord,bad⟩
    exact branch

-- The fields read from the node descriptors already give these
-- lengths. Each header has its own loop starting at ordinal zero.
def order (p : Input I L H) (groups : List H) :=
  (groups.flatMap p.table).flatMap fun i => (List.range (p.row i).n).map fun j => (i,j)

theorem sites {groups : List H} (h : First p m) (all : ∀ g, g ∈ groups) :
    (i,j) ∈ order p groups ↔ active p i j := by
  constructor
  · intro atSite
    obtain ⟨x,_,mem⟩ := List.mem_flatMap.mp atSite
    obtain ⟨n,bound,eq⟩ := List.mem_map.mp mem
    cases eq
    exact List.mem_range.mp bound
  intro act
  have mem := List.mem_iff_getElem?.mpr ⟨_,h.number i⟩
  exact List.mem_flatMap.mpr ⟨i,List.mem_flatMap.mpr ⟨_,all _,mem⟩,
    List.mem_map.mpr ⟨j,List.mem_range.mpr act,rfl⟩⟩

#print axioms step_eq
#print axioms advance
#print axioms pass
end Pattern.CBind.Arena.Parse
