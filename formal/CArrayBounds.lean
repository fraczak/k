/- Interface between the graph proofs and the C array operations.
   Count is the next unused index. h and heads contain a one-based
   index or the sentinel zero. Slot arithmetic may wrap before mod n. -/
import formal.CPartition

namespace Pattern.CBind
open Refine Bucket
variable {n m : Nat} {g : ProductEnvelope.Graph (Fin n)}

-- At the start of iteration i, representatives give witnesses among
-- the i preceding nodes for every code below the current count.
theorem count_bound {key : Fin n → Signature n m} {s : State (Fin n)} {seen}
    (v : Valid key slot s seen) : s.table.count ≤ seen.length := by
  have h : s.table.count ≤ (seen.map s.code).length := by
    apply lowerBound
    intro j lt
    exact List.mem_map.mpr ⟨_,v.representatives j lt⟩
  simpa using h

def cursor {K : Type} [DecidableEq K] (f : Fin n → K) (hash : K → Nat)
    (s : State (Fin n)) (i : Fin n) :=
  ((lookup f hash s.table (f i)).map Nat.succ).getD 0

theorem bucket_bounds (d : Enumeration g) (code : Fin n → Fin m) (root i : Fin n) :
    let f := signature d code
    let s := build f slot root ((List.finRange n).take i.val)
    let b := slot (f i)
    b < n ∧ s.table.count ≤ i.val ∧ s.table.head b ≤ s.table.count ∧
      cursor f slot s i ≤ s.table.count := by
  let xs := (List.finRange n).take i.val
  let f := signature d code
  let s := build f slot root xs
  have v : Valid f slot s xs.reverse :=
    build_ok _ _ _ _ ((ids_once n).sublist (List.take_sublist _ _))
  have bound := count_bound v
  rw [List.length_reverse,show xs.length = i.val from
    List.length_take_of_le (by simp)] at bound
  have head := v.bounded.heads (slot (f i))
  refine ⟨Nat.mod_lt _ (Nat.zero_lt_of_lt i.isLt),bound,head,?_⟩
  change cursor f slot s i ≤ s.table.count
  unfold cursor
  cases h : lookup f slot s.table (f i) with
  | none => exact Nat.zero_le _
  | some j =>
    exact (hit (test := fun x => decide (f x = f i)) v.bounded head
      (fuel := s.table.count) (j := j) h).1

-- Abstract the actual C writes checked by check_bucket at each index.
-- The h=0 case writes link and rep before publishing the new head.
def record (s : State (Fin n)) (i : Fin n) (b h : Nat) : State (Fin n) :=
  let c := s.table.count
  let next := if h = 0 then c+1 else h
  let t := if h = 0 then insert s.table b i else s.table
  ⟨t, fun j => if j = i then next-1 else s.code j⟩

theorem bucket_step (f : Fin n → Signature n m) (s : State (Fin n)) (i : Fin n) :
    record s i (slot (f i)) (cursor f slot s i) = assign f slot s i := by
  unfold record cursor assign
  cases h : lookup f slot s.table (f i) <;> rfl

-- On first visit there is room to append, even for the last class.
theorem order_space {seen : List (Fin m)} (nd : seen.Nodup) {c} (fresh : c ∉ seen) :
    seen.length < m := by
  let xs := c :: seen
  have unique : xs.Nodup := List.nodup_cons.mpr ⟨fresh,nd⟩
  have bound : xs.length ≤ ((List.finRange m).map (fun i => idx i xs)).length := by
    apply lowerBound
    intro j lt
    let i := xs[j]
    have mem : i ∈ List.finRange m := List.mem_iff_getElem?.mpr
      ⟨i.val,by rw [List.getElem?_eq_getElem (by simp),List.getElem_finRange]; rfl⟩
    exact List.mem_map.mpr ⟨i,mem,get_idx unique (List.getElem?_eq_getElem lt)⟩
  simpa [xs] using bound

#print axioms bucket_bounds
#print axioms bucket_step
#print axioms order_space
end Pattern.CBind
