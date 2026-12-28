/- Minimization by stable partition refinement. Rigid identities are
   exactly the free variables and open nodes of this graph. -/
import formal.PatternWorklist

namespace Pattern
open ProductEnvelope
open scoped Classical
noncomputable section

variable {N M : Type} {G : Graph N} {H : Graph M} {s : Setoid N}

structure Same (g : Graph N) (i j : N) : Prop where
  kind : g.kind i = g.kind j
  lists : ∀ a, g.lists i a ↔ g.lists j a
  rigid : ¬closed (g.kind i) → i = j

structure Bisim (g : Graph N) (r : N → N → Prop) : Prop where
  same : ∀ i j, r i j → Same g i j
  step : ∀ i j, r i j → ∀ a, g.lists i a → r (g.child i a) (g.child j a)

structure Partition (g : Graph N) where
  rel : Setoid N
  same : ∀ i j, rel.r i j → Same g i j

def initial (g : Graph N) : Partition g where
  rel := {
    r := Same g
    iseqv := by
      constructor
      · intro i
        exact ⟨rfl, fun _ => Iff.rfl, fun _ => rfl⟩
      · intro i j h
        exact ⟨h.kind.symm, fun a => (h.lists a).symm, fun k => (h.rigid (h.kind.symm ▸ k)).symm⟩
      · intro i j k h m
        exact ⟨h.kind.trans m.kind, fun a => (h.lists a).trans (m.lists a),
          fun c => (h.rigid c).trans (m.rigid (h.kind ▸ c))⟩
  }
  same := fun _ _ r => r

def splitClasses (p : Partition G) : Partition G where
  rel := {
    r := fun i j => p.rel.r i j ∧ ∀ a, G.lists i a → p.rel.r (G.child i a) (G.child j a)
    iseqv := by
      constructor
      · exact fun _ => ⟨p.rel.iseqv.refl _, fun _ _ => p.rel.iseqv.refl _⟩
      · rintro i j ⟨h, e⟩
        exact ⟨p.rel.iseqv.symm h, fun a l => p.rel.iseqv.symm
          (e a (((p.same _ _ h).lists a).mpr l))⟩
      · rintro i j k ⟨h, e⟩ ⟨m, f⟩
        exact ⟨p.rel.iseqv.trans h m, fun a l => p.rel.iseqv.trans (e a l)
          (f a (((p.same _ _ h).lists a).mp l))⟩
  }
  same := fun i j r => p.same i j r.1

def size (d : Enumeration G) (p : Partition G) :=
  weight d.pairs fun pair => p.rel.r pair.1 pair.2

theorem split_decreases (d : Enumeration G) (p : Partition G) (h : ¬Congruent G p.rel) :
    size d (splitClasses p) < size d p := by
  unfold Congruent at h
  simp only [Classical.not_forall, not_imp] at h
  obtain ⟨i, j, eq, a, u, _, ne⟩ := h
  exact shrinks (fun _ m => m.1) (d.mem_pairs i j) (fun m => ne (m.2 a u)) eq

def stabilize (d : Enumeration G) (p : Partition G) : Partition G :=
  if Congruent G p.rel then p else stabilize d (splitClasses p)
termination_by size d p
decreasing_by exact split_decreases d p ‹_›

theorem stable (d : Enumeration G) (p : Partition G) :
    Bisim G (stabilize d p).rel.r := by
  fun_induction stabilize d p with
  | case1 p h =>
    rw [stabilize, if_pos h]
    exact ⟨p.same, fun i j eq a l => h i j eq a l (((p.same i j eq).lists a).mp l)⟩
  | case2 p h ih => rw [stabilize, if_neg h]; exact ih

theorem retained (d : Enumeration G) (p : Partition G) {r : N → N → Prop} (b : Bisim G r)
    (incl : ∀ i j, r i j → p.rel.r i j) :
    ∀ i j, r i j → (stabilize d p).rel.r i j := by
  fun_induction stabilize d p with
  | case1 p h => rw [stabilize, if_pos h]; exact incl
  | case2 p h ih =>
    rw [stabilize, if_neg h]
    exact ih fun i j e => ⟨incl i j e, fun a l => incl _ _ (b.step i j e a l)⟩

def minimal (d : Enumeration G) : Setoid N := (stabilize d (initial G)).rel

theorem greatest (d : Enumeration G) {r : N → N → Prop} (b : Bisim G r) :
    ∀ i j, r i j → (minimal d).r i j :=
  retained d (initial G) b b.same

theorem coarsest (d : Enumeration G) : Bisim G (minimal d).r := stable d (initial G)

theorem Bisim.compatible (b : Bisim G s.r) : Compatible G s where
  kinds i j e p u := disjointKinds ((b.same i j e).kind ▸ p) u
  labels i j e _ a := ((b.same i j e).lists a).mpr

theorem Bisim.congruent (b : Bisim G s.r) : Congruent G s :=
  fun i j e a l _ => b.step i j e a l

/-- A map that preserves every observation and all listed transitions.
    Unlike a unifier it cannot add a label or close a node. -/
structure Exact (g : Graph N) (h : Graph M) (f : N → M) : Prop where
  kind : ∀ i, g.kind i = h.kind (f i)
  lists : ∀ i a, g.lists i a ↔ h.lists (f i) a
  child : ∀ i a, g.lists i a → f (g.child i a) = h.child (f i) a

theorem Bisim.exact (b : Bisim G s.r) :
    Exact G (merged G s) (Quotient.mk s) where
  kind i := by
    have all (P : Kind → Prop) :
        holds s (Quotient.mk s i) (fun j => P (G.kind j)) ↔ P (G.kind i) := by
      constructor
      · rintro ⟨j, eq, hj⟩
        rw [(b.same _ _ (Quotient.exact eq)).kind] at hj
        exact hj
      · exact fun h => ⟨i, rfl, h⟩
    simp only [merged, all, makeKind]
    cases G.kind i <;> simp [Kind.product, Kind.union, closed]
  lists i a := by
    refine ⟨fun l => ⟨i, rfl, l⟩, ?_⟩
    rintro ⟨j, eq, l⟩
    exact ((b.same _ _ (Quotient.exact eq)).lists a).mp l
  child _ _ l := merged_child b.congruent l

theorem Exact.hom {f : N → M} (e : Exact G H f) : Hom G H f where
  prod i p := e.kind i ▸ p
  sum i u := e.kind i ▸ u
  exactKind i k := e.kind i ▸ k
  exactLabels i _ a := (e.lists i a).mpr
  listed i a := (e.lists i a).mp
  child := e.child

theorem Exact.fits_iff {f : N → M} (e : Exact G H f) {i v} : Fits G i v ↔ Fits H (f i) v := by
  refine ⟨e.hom.fits, ?_⟩
  intro fit
  generalize he : f i = j at fit
  induction fit generalizing i with
  | product k fields _ ih =>
    cases he
    refine .product ((e.kind i).trans k) (fun a => (fields a).trans (e.lists i a).symm) ?_
    intro a ha
    exact ih a ha (e.child i a ((e.lists i a).mpr ((fields a).mp ha)))
  | variant k label _ ih =>
    cases he
    have l := (e.lists i _).mpr label
    exact .variant ((e.kind i).symm ▸ k) l (ih (e.child i _ l))

/-- No two different quotient vertices admit a further identity-preserving
    bisimulation. This also proves idempotence up to renaming. -/
theorem irreducible (d : Enumeration G) {r : Quotient (minimal d) → Quotient (minimal d) → Prop}
    (b : Bisim (merged G (minimal d)) r) {u v} (h : r u v) : u = v := by
  let q := Quotient.mk (minimal d)
  have e := (coarsest d).exact
  have lift : Bisim G (fun i j => r (q i) (q j)) := by
    constructor
    · intro i j p
      have s := b.same _ _ p
      refine ⟨(e.kind i).trans (s.kind.trans (e.kind j).symm), ?_, ?_⟩
      · exact fun a => (e.lists i a).trans ((s.lists a).trans (e.lists j a).symm)
      · intro nc
        have eq := s.rigid (fun c => nc ((e.kind i).symm ▸ c))
        exact ((coarsest d).same i j (Quotient.exact eq)).rigid nc
    · intro i j p a l
      have l' := (e.lists i a).mp l
      have l'' := (e.lists j a).mpr (((b.same _ _ p).lists a).mp l')
      dsimp only [q]
      rw [e.child _ _ l, e.child _ _ l'']
      exact b.step _ _ p a l'
  obtain ⟨i, rfl⟩ := Quotient.exists_rep u
  obtain ⟨j, rfl⟩ := Quotient.exists_rep v
  exact Quotient.sound (greatest d lift i j h)

theorem Hom.comp {L : Type} {F : Graph L} {f : L → N} {g : N → M}
    (b : Hom G H g) (a : Hom F G f) : Hom F H (g ∘ f) where
  prod i h := b.prod _ (a.prod i h)
  sum i h := b.sum _ (a.sum i h)
  exactKind i h := b.exactKind _ (a.exactKind i h)
  exactLabels i h l r := a.exactLabels i h l (b.exactLabels _ (a.exactKind i h) l r)
  listed i l h := b.listed _ l (a.listed i l h)
  child i l h := by
    simp only [Function.comp_apply, a.child i l h, b.child _ _ (a.listed i l h)]

/-- The closure rule for visited products, followed by unification and
    minimization. The input graph embeds in the combined equation graph G. -/
theorem entry {A : Graph M} {root v} {f : M → N} {eqs : List (N × N)}
    (wire : WireFits A root v) (inc : Hom (effective A root v) G f)
    (ok : Compatible G (least G eqs)) (d : Enumeration (merged G (least G eqs))) :
    Fits (merged (merged G (least G eqs)) (minimal d))
      (Quotient.mk (minimal d) (Quotient.mk (least G eqs) (f root))) v :=
  (coarsest d).exact.fits_iff.mp (((principal ok).1.comp inc).fits (fits_effective wire))

#print axioms greatest
#print axioms coarsest
#print axioms irreducible
#print axioms Exact.fits_iff
#print axioms entry
end
end Pattern
