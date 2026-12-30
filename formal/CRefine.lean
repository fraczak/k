/- The refinement loop in k_header. Class numbers themselves are local
   to a pass. Only equality of numbers is significant across passes. -/
import formal.PatternMinimization
import formal.CBindScan

namespace Pattern.CBind.Refine
open ProductEnvelope

variable {N : Type} {G : Graph N} {n m : Nat}

-- Initially all successor numbers are zero. k_same tests the closed
-- constructor and labelled successors. Distinct rigid nodes never match.
def round (g : Graph N) : Nat → N → N → Prop
  | 0, _, _ => True
  | depth+1, i, j => Same g i j ∧ ∀ l, g.lists i l → round g depth (g.child i l) (g.child j l)

theorem refines (depth : Nat) (i j : N) :
    round G (depth+1) i j → round G depth i j := by
  induction depth generalizing i j with
  | zero => exact fun _ => trivial
  | succ d ih => exact fun h => ⟨h.1,fun l a => ih _ _ (h.2 l a)⟩

theorem retains {r} (b : Bisim G r) (depth : Nat) (i j : N) (p : r i j) : round G depth i j := by
  induction depth generalizing i j with
  | zero => trivial
  | succ d ih => exact ⟨b.same _ _ p, fun l a => ih _ _ (b.step i j p l a)⟩

-- A partition is numbered without gaps. Splitting even one class
-- therefore strictly increases its count.
structure Codes (N : Type) (m : Nat) (r : N → N → Prop) where
  code : N → Fin m
  pick : Fin m → N
  onto : ∀ j, code (pick j) = j
  same : ∀ i j, code i = code j ↔ r i j

theorem lowerBound (xs : List Nat) (n : Nat) (h : ∀ i < n, i ∈ xs) : n ≤ xs.length := by
  induction n generalizing xs with
  | zero => omega
  | succ n ih =>
    have u := ih (xs.erase n) (fun i lt =>
      (List.mem_erase_of_ne (Nat.ne_of_lt lt)).mpr (h _ (by omega)))
    rw [List.length_erase_of_mem (h n (by omega))] at u
    have pos : 0 < xs.length := List.length_pos_of_mem (h n (by omega))
    omega

theorem width {n m : Nat} (f : Fin n → Fin m) (onto : ∀ j, ∃ i, f i = j) : m ≤ n := by
  have h : m ≤ ((List.finRange n).map (fun i => (f i).val)).length := by
    apply lowerBound
    intro j lt
    obtain ⟨i,e⟩ := onto ⟨j,lt⟩
    exact List.mem_map.mpr ⟨i,List.mem_iff_getElem?.mpr
      ⟨i.val,by rw [List.getElem?_eq_getElem (by simp),List.getElem_finRange]; rfl⟩,congrArg Fin.val e⟩
  simpa using h

private theorem noCollision (f : Fin n → Fin n) (onto : ∀ j, ∃ i, f i = j)
    (i j) (eq : f i = f j) : i = j := by
  by_cases ne : i = j
  · exact ne
  have mem (x : Fin n) : x ∈ List.finRange n := by
    apply List.mem_iff_getElem?.mpr
    exact ⟨x.val,by rw [List.getElem?_eq_getElem (by simp), List.getElem_finRange]; rfl⟩
  let xs := (List.finRange n).erase i
  have h : n ≤ (xs.map (fun x => (f x).val)).length := by
    apply lowerBound
    intro t lt
    obtain ⟨a,ha⟩ := onto ⟨t,lt⟩
    by_cases same : a = i
    · subst a
      exact List.mem_map.mpr ⟨j,(List.mem_erase_of_ne (Ne.symm ne)).mpr (mem j),
        congrArg Fin.val (eq.symm.trans ha)⟩
    exact List.mem_map.mpr ⟨a,(List.mem_erase_of_ne same).mpr (mem a),congrArg Fin.val ha⟩
  unfold xs at h
  rw [List.length_map,List.length_erase_of_mem (mem i), List.length_finRange] at h
  omega

theorem same_count {p q : N → N → Prop} (old : Codes N m p) (next : Codes N m q)
    (finer : ∀ i j, q i j → p i j) : ∀ i j, p i j → q i j := by
  let f := old.code ∘ next.pick
  have prev (i : N) : f (next.code i) = old.code i :=
    (old.same _ _).mpr (finer _ _ ((next.same _ _).mp (next.onto _)))
  have onto (k) : ∃ j, f j = k := ⟨next.code (old.pick k),(prev _).trans (old.onto _)⟩
  exact fun i j h => (next.same _ _).mp (noCollision f onto _ _
    ((prev i).trans (((old.same _ _).mpr h).trans (prev j).symm)))

theorem stable (d : Enumeration G) (depth : Nat)
    (old : Codes N m (round G depth)) (next : Codes N m (round G (depth+1))) :
    ∀ i j, round G (depth+1) i j ↔ (minimal d).r i j := by
  have b : Bisim G (round G (depth+1)) :=
    ⟨fun _ _ h => h.1,fun _ _ h l a => same_count old next (refines depth) _ _ (h.2 l a)⟩
  exact fun i j => ⟨greatest d b i j, retains (coarsest d) _ i j⟩

theorem discrete_stop {g : Graph (Fin n)} (d : Enumeration g) (depth : Nat)
    (next : Codes (Fin n) n (round g depth)) :
    ∀ i j, round g depth i j ↔ (minimal d).r i j := by
  refine fun i j => ⟨fun h => ?_,retains (coarsest d) _ i j⟩
  have eq := noCollision next.code (fun k => ⟨_,next.onto k⟩) i j ((next.same _ _).mpr h)
  subst j
  exact (minimal d).iseqv.refl _

-- Compare a candidate only against earlier representatives. The implicit
-- identity case of a partition never has to go through k_same.
def eligible (a b : Kind) (equalLengths : Bool) :=
  a = b ∧ equalLengths = true ∧ closed a

def key (d : Enumeration G) (code : N → Fin m) (i : N) :=
  (d.keys i).map fun l => (l,code (G.child i l))

def candidate (d : Enumeration G) (code : N → Fin m) (i j : N) :=
  eligible (G.kind i) (G.kind j) (decide ((d.keys i).length = (d.keys j).length)) ∧
    key d code i = key d code j

theorem comparison (d : Enumeration G)
    (ordered : ∀ i j, (∀ l, G.lists i l ↔ G.lists j l) → d.keys i = d.keys j)
    {depth : Nat} (prev : Codes N m (round G depth)) {i j} (different : i ≠ j) :
    candidate d prev.code i j ↔ round G (depth+1) i j := by
  constructor
  · rintro ⟨⟨kind,_,c⟩,eq⟩
    have keys : d.keys i = d.keys j := by
      simpa [key,List.map_map,Function.comp_def] using congrArg (List.map Prod.fst) eq
    refine ⟨⟨kind,fun l => by rw [← d.labels,← d.labels,keys],fun nc => (nc c).elim⟩,?_⟩
    intro l h
    unfold key at eq
    rw [← keys] at eq
    exact (prev.same _ _).mp (congrArg Prod.snd
      (List.map_inj_left.mp eq l ((d.labels i l).mpr h)))
  · intro p
    obtain ⟨s,step⟩ := p
    have keys := ordered i j s.lists
    refine ⟨⟨s.kind,decide_eq_true (congrArg List.length keys),?_⟩,?_⟩
    · exact Classical.byContradiction (fun nc => different (s.rigid nc))
    · unfold key
      rw [← keys]
      exact List.map_congr_left fun l h => congrArg (Prod.mk l)
        ((prev.same _ _).mpr (step l ((d.labels i l).mp h)))

-- Both branches of the C stop condition establish the exact coarsest
-- relation. The initial all-zero array is modelled by one class, even
-- though the C sentinel for 'no preceding pass' is zero.
theorem stop {g : Graph (Fin n)} (d : Enumeration g) (depth : Nat)
    {count old : Nat} (before : Codes (Fin n) old (round g depth))
    (after : Codes (Fin n) count (round g (depth+1)))
    (done : count = old ∨ count = n) :
    ∀ i j, after.code i = after.code j ↔ (minimal d).r i j := by
  intro i j
  refine (after.same i j).trans ?_
  rcases done with rfl|rfl
  · exact stable d depth before after _ _
  · exact discrete_stop d _ after _ _

#print axioms comparison
#print axioms stop
end Pattern.CBind.Refine
