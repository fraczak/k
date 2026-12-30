/- The k_header pass and outer loop. The incoming graph consists of
   reachable representatives with dense IDs, as after the first DFS.
   The root supplies the initial representative of the all-zero array. -/
import formal.CClassTable
import formal.CNumbering

namespace Pattern.CBind.Refine
open ProductEnvelope
variable {n m depth : Nat} {g : Graph (Fin n)}

abbrev Signature (n m : Nat) := Kind × Option (Fin n) × List (String × Fin m)

def signature (d : Enumeration g) (code : Fin n → Fin m) (i : Fin n) : Signature n m :=
  (g.kind i, if exactTag (g.kind i) then none else some i, key d code i)

-- Hash arithmetic wraps at 32 bits. Its only semantic obligation is
-- that equal signatures give the same slot, immediate by congruence.
def slot (s : Signature n m) :=
  let bump := fun h x => (h * 31 + x) % 2^32
  let init := (tag s.1 + (s.2.1.map Fin.val).getD 0) % 2^32
  (s.2.2.foldl (fun h e => e.1.toList.foldl (fun v c => bump v c.toNat)
    (bump h e.2.val)) init) % n

theorem exact_closed (k : Kind) : exactTag k = true ↔ closed k := by
  cases k <;> simp [exactTag,tag,closed]

theorem same_key (d : Enumeration g) (code : Fin n → Fin m) {i j} (ne : i ≠ j) :
    signature d code i = signature d code j ↔ candidate d code i j := by
  simp only [signature,Prod.mk.injEq]
  constructor
  · rintro ⟨kind,h,eq⟩
    have len := congrArg List.length eq
    simp only [key,List.length_map] at len
    refine ⟨⟨kind,decide_eq_true len,(exact_closed _).mp ?_⟩,eq⟩
    apply Classical.byContradiction
    intro rigid
    rw [← kind, if_neg rigid,if_neg rigid] at h
    exact ne (Option.some.inj h)
  · rintro ⟨⟨kind,_,c⟩,eq⟩
    exact ⟨kind,by rw [← kind,if_pos ((exact_closed _).mpr c),if_pos ((exact_closed _).mpr c)],eq⟩

-- A chain contains only past representatives. Thus the identity
-- exception for rigid keys is never invoked in the C comparison loop.
theorem chain_test (d : Enumeration g) (code : Fin n → Fin m)
    {s : Bucket.State (Fin n)} {seen i j} (v : Bucket.Valid (signature d code) slot s seen)
    (fresh : i ∉ seen) (bound : j < s.table.count) :
    signature d code (s.table.rep j) = signature d code i ↔
      candidate d code i (s.table.rep j) :=
  eq_comm.trans (same_key d code (fun e => fresh (e.symm ▸ (v.representatives j bound).1)))

def OrderedKeys (d : Enumeration g) :=
  ∀ i j, (∀ l, g.lists i l ↔ g.lists j l) → d.keys i = d.keys j

theorem round_key (d : Enumeration g) (ordered : OrderedKeys d)
    (prev : Codes (Fin n) m (round g depth)) (i j) :
    signature d prev.code i = signature d prev.code j ↔ round g (depth+1) i j := by
  by_cases eq : i = j
  · subst j
    exact ⟨fun _ => retains (coarsest d) _ _ _ ((minimal d).iseqv.refl _),fun _ => rfl⟩
  exact (same_key d _ eq).trans (comparison d ordered prev eq)

theorem ids_once (n) : (List.finRange n).Nodup := by
  rw [List.Nodup,List.pairwise_iff_getElem]
  intro i j hi hj lt eq
  rw [List.getElem_finRange,List.getElem_finRange] at eq
  exact (Nat.ne_of_lt lt) (congrArg Fin.val eq)

def pass (d : Enumeration g) (ordered : OrderedKeys d) (root : Fin n)
    (prev : Codes (Fin n) m (round g depth)) :
    Σ count, Codes (Fin n) count (round g (depth+1)) :=
  let v := Bucket.build_ok (signature d prev.code) slot root (List.finRange n) (ids_once n)
  let c := v.codes (fun i => List.mem_reverse.mpr (List.mem_iff_getElem?.mpr
    ⟨i.val,by rw [List.getElem?_eq_getElem (by simp),List.getElem_finRange]; rfl⟩))
  ⟨_,c.code,c.pick,c.onto,fun i j => (c.same i j).trans (round_key d ordered prev i j)⟩

def initialCodes (g : Graph (Fin n)) (root : Fin n) : Codes (Fin n) 1 (round g 0) :=
  ⟨fun _ => 0,fun _ => root,fun j => by omega,fun _ _ => ⟨fun _ => trivial,fun _ => rfl⟩⟩

-- A pass cannot decrease the count. The representative of each old
-- class gives a witness in the new classes.
theorem monotone {k : Nat} (a : Codes (Fin n) m (round g depth))
    (b : Codes (Fin n) k (round g (depth+1))) : m ≤ k := by
  apply width (a.code ∘ b.pick)
  intro j
  refine ⟨b.code (a.pick j),?_⟩
  exact ((a.same _ _).mpr (refines depth _ _ ((b.same _ _).mp (b.onto _)))).trans (a.onto j)

-- The C sentinel old=0 on the first pass precludes an early exit for
-- unchanged class count. A nonempty graph always has at least one class.
def previous (depth count : Nat) := if depth = 0 then 0 else count

theorem progress {k : Nat} (a : Codes (Fin n) m (round g depth))
    (b : Codes (Fin n) k (round g (depth+1)))
    (h : ¬(k = previous depth m ∨ k = n)) :
    n - previous (depth+1) k < n - previous depth m := by
  have le := monotone a b
  have cap := width b.code (fun j => ⟨_,b.onto j⟩)
  have small : previous depth m ≤ m := by unfold previous; split <;> omega
  rw [show previous (depth+1) k = k by simp [previous]]
  omega

def iterate (d : Enumeration g) (ordered : OrderedKeys d) (root : Fin n)
    (depth m : Nat) (prev : Codes (Fin n) m (round g depth)) :
    Σ count, Codes (Fin n) count (minimal d).r :=
  let next := pass d ordered root prev
  if done : next.1 = previous depth m ∨ next.1 = n then
    have actual : next.1 = m ∨ next.1 = n := by
      have pos := (next.2.code root).isLt
      unfold previous at done
      split at done <;> omega
    ⟨next.1,next.2.code,next.2.pick,next.2.onto,stop d depth prev next.2 actual⟩
  else iterate d ordered root (depth+1) next.1 next.2
termination_by n - previous depth m
decreasing_by exact progress prev next.2 done

-- The computation above supplies all class numbers and representatives.
-- Only the input graph, root, and common label order are hypotheses.
theorem header_rows (d : Enumeration g) (root : Fin n) {alphabet : List String}
    (a : Covers g alphabet)
    (sorted : ∀ i, d.keys i = alphabet.filter (fun l => decide (l ∈ d.keys i))) :
    let ordered : OrderedKeys d := fun i j same => (sorted i).trans
      ((List.filter_congr (fun l _ => decide_eq_decide.mpr
        ((d.labels i l).trans ((same l).trans (d.labels j l).symm)))).trans (sorted j).symm)
    let c := (iterate d ordered root 0 1 (initialCodes g root)).2
    canonical (classOrder c) (c.code root) = normal d a root :=
  canonical_classes _ a root sorted

#print axioms chain_test
#print axioms header_rows
end Pattern.CBind.Refine
