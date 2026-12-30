/- k_rule. An index denotes the stable identity of an allocated rule.
   Rehash replaces all chains in insertion order, even on a subsequent
   hit. The key may be the full (mode,x,y) triple. -/
import formal.CClassTable

namespace Pattern.CBind.Intern
open Bucket

structure Pool (I : Type) where
  mask : Nat
  keys : List I
  table : Table I

variable {I : Type} [DecidableEq I] (hash : I → Nat)

def slot (mask : Nat) (i : I) := hash i &&& mask

omit [DecidableEq I] in
theorem slot_bound (mask : Nat) (i : I) : slot hash mask i < mask+1 :=
  Nat.lt_succ_of_le Nat.and_le_right

def find (p : Pool I) := lookup id (slot hash p.mask) p.table

structure Ok (p : Pool I) : Prop where
  bounded : Bounded p.table
  count : p.table.count = p.keys.length
  unique : p.keys.Nodup
  entry : ∀ j < p.table.count, p.keys[j]? = some (p.table.rep j)
  index : ∀ i j, find hash p i = some j ↔ p.keys[j]? = some i

def zero (root : I) (mask : Nat) : Pool I := ⟨mask,[],(empty root).table⟩

theorem zero_ok (root : I) (m : Nat) : Ok hash (zero root m) := by
  refine ⟨⟨fun _ => Nat.le_refl _,fun j h => by exact False.elim (Nat.not_lt_zero j h)⟩,
    rfl,by simp [zero],fun j h => False.elim (Nat.not_lt_zero j h),?_⟩
  intro i j
  simp [find,lookup,zero,empty,Bucket.scan]

def push (p : Pool I) (i : I) : Pool I :=
  ⟨p.mask,p.keys ++ [i],insert p.table (slot hash p.mask i) i⟩

variable {hash} {p : Pool I} {i : I}

theorem push_ok (ok : Ok hash p) (fresh : i ∉ p.keys) : Ok hash (push hash p i) := by
  refine ⟨inserted ok.bounded _ _,by simp [push,Bucket.insert,ok.count],?_,?_,?_⟩
  · rw [push,List.Nodup,List.pairwise_append]
    refine ⟨ok.unique,by simp,?_⟩
    intro a ha b hb
    obtain rfl := List.mem_singleton.mp hb
    exact fun e => fresh (e ▸ ha)
  · intro j lt
    change j < p.table.count+1 at lt
    by_cases eq : j = p.table.count
    · subst j
      simp [push,Bucket.insert,ok.count]
    have old : j < p.table.count := by omega
    simp only [push,Bucket.insert,if_neg eq]
    rw [List.getElem?_append_left (by rw [← ok.count]; exact old),ok.entry j old]
  intro k j
  change lookup id (slot hash p.mask)
    (insert p.table (slot hash p.mask (id i)) i) k = some j ↔ (p.keys ++ [i])[j]? = some k
  rw [lookup_insert _ _ ok.bounded,ok.count,List.getElem?_append]
  by_cases eq : i = k
  · subst k
    have absent : p.keys[j]? ≠ some i := fun e => fresh (List.mem_of_getElem? e)
    by_cases lt : j < p.keys.length
    · rw [if_pos lt]; simp [absent,Nat.ne_of_gt lt]
    by_cases same : j = p.keys.length
    · simp [same]
    have nil : [i][j-p.keys.length]? = none := List.getElem?_eq_none (by simp; omega)
    simp [lt,nil,Ne.symm same]
  · rw [if_neg (show id i ≠ k from eq),← show find hash p k =
        lookup id (slot hash p.mask) p.table k from rfl,ok.index]
    split
    · rfl
    · rw [List.getElem?_eq_none (by omega)]
      exact iff_of_false (by simp) (fun h => eq (List.mem_singleton.mp (List.mem_of_getElem? h)).symm)

-- The rebuild loop does no lookup and starts from zeroed buckets.
theorem rebuild (ok : Ok hash p) (xs : List I) (nd : (p.keys ++ xs).Nodup) :
    let q := xs.foldl (push hash) p
    Ok hash q ∧ q.keys = p.keys ++ xs ∧ q.mask = p.mask := by
  induction xs generalizing p with
  | nil => simp [ok]
  | cons i xs ih =>
    have rearr : (p.keys ++ [i]) ++ xs = p.keys ++ i::xs := by simp
    have unique : ((p.keys ++ [i]) ++ xs).Nodup := rearr.symm ▸ nd
    have fresh : i ∉ p.keys := by
      rw [List.Nodup,List.pairwise_append] at nd
      exact fun hi => nd.2.2 i hi i (by simp) rfl
    obtain ⟨a,b,c⟩ := ih (push_ok ok fresh) unique
    exact ⟨a,b.trans rearr,c⟩

def nextMask (m : Nat) := if m = 0 then 15 else 2*m+1

-- An existing nonempty bucket allocation has already passed k_alloc's
-- size guard. Computing the next request fits C unsigned even when
-- the allocator will decline that larger request.
theorem growth_bound (m : Nat) (room : (m+1)*8 ≤ 2147483647-16) :
    nextMask m + 1 < 2^32 ∧ (m ≠ 0 → nextMask m + 1 = 2*(m+1)) := by
  unfold nextMask
  split <;> omega

def resize (hash : I → Nat) (p : Pool I) (root : I) : Pool I :=
  if p.mask = 0 ∨ p.mask < p.keys.length then
    p.keys.foldl (push hash) (zero root (nextMask p.mask))
  else p

theorem resize_ok (ok : Ok hash p) (root : I) :
    Ok hash (resize hash p root) ∧ (resize hash p root).keys = p.keys := by
  unfold resize
  split
  · obtain ⟨a,b,_⟩ := rebuild (zero_ok hash root (nextMask p.mask))
      p.keys (by simpa [zero] using ok.unique)
    exact ⟨a,by simpa [zero] using b⟩
  · exact ⟨ok,rfl⟩

def intern (hash : I → Nat) (p : Pool I) (i : I) : Pool I × Nat :=
  let q := resize hash p i
  match find hash q i with
  | some j => (q,j)
  | none => (push hash q i,q.keys.length)

theorem intern_ok (ok : Ok hash p) (i : I) :
    let (q,j) := intern hash p i
    Ok hash q ∧ q.keys[j]? = some i ∧
      q.keys = (if i ∈ p.keys then p.keys else p.keys ++ [i]) := by
  obtain ⟨valid,same⟩ := resize_ok ok i
  unfold intern
  dsimp only
  cases h : find hash (resize hash p i) i with
  | some j =>
    have atIndex := (valid.index _ _).mp h
    have mem : i ∈ p.keys := same ▸ List.mem_of_getElem? atIndex
    exact ⟨valid,atIndex,by simp [mem,same]⟩
  | none =>
    have fresh : i ∉ (resize hash p i).keys := by
      intro mem
      obtain ⟨j,hj⟩ := List.mem_iff_getElem?.mp mem
      rw [(valid.index i j).mpr hj] at h
      contradiction
    refine ⟨push_ok valid fresh,by simp [push],?_⟩
    rw [same] at fresh
    simp [push,same,fresh]

#print axioms resize_ok
#print axioms intern_ok
end Pattern.CBind.Intern
