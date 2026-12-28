/- The extra output variable of bindEnvelopePattern adds no restriction.
   This is a statement about simultaneous port equations in one scope. -/
import formal.PatternBinding

namespace Pattern
open ProductEnvelope
open scoped Classical
noncomputable section

variable {N M T : Type} {G : Graph N} {H : Graph M} {U : Graph T}

def ports (g : Graph N) (i o : N) : Graph (Option N) where
  kind := fun | none => .closedProduct | some x => g.kind x
  lists := fun | none, a => a = "input" ∨ a = "output" | some x, a => g.lists x a
  child := fun | none, a => some (if a = "input" then i else o)
               | some x, a => some (g.child x a)

def fresh (g : Graph N) : Graph (Option N) where
  kind := fun | none => .any | some x => g.kind x
  lists := fun | none, _ => False | some x, a => g.lists x a
  child := fun | none, _ => none | some x, a => some (g.child x a)

theorem in_ports {i o : N} : Exact G (ports G i o) some :=
  ⟨fun _ => rfl, fun _ _ => Iff.rfl, fun _ _ _ => rfl⟩

theorem in_fresh : Exact G (fresh G) some :=
  ⟨fun _ => rfl, fun _ _ => Iff.rfl, fun _ _ _ => rfl⟩

theorem ports_wf (w : WellFormed G) (i o : N) : WellFormed (ports G i o) := by
  rintro (_|x)
  · simp [ports]
  · exact w x

theorem fresh_wf (w : WellFormed G) : WellFormed (fresh G) := by
  rintro (_|x)
  · simp [fresh]
  · exact w x

def assign (f : N → M) (y : M) : Option N → M
  | none => y
  | some x => f x

theorem Hom.assign {f : N → M} (h : Hom G H f) (y : M) :
    Hom (fresh G) H (Pattern.assign f y) := by
  constructor <;> rintro (_|x)
  · simp [fresh, Kind.product]
  · exact h.prod x
  · simp [fresh, Kind.union]
  · exact h.sum x
  · simp [fresh, closed]
  · exact h.exactKind x
  · simp [fresh, closed]
  · exact h.exactLabels x
  · simp [fresh]
  · exact h.listed x
  · simp [fresh]
  · exact h.child x

theorem Hom.wrap {f : N → M} (h : Hom G H f) {i o x y} (a : f i = x) (b : f o = y) :
    Hom (ports G i o) (ports H x y) (Option.map f) := by
  subst x y
  constructor <;> rintro (_|n)
  · exact fun p => p
  · exact h.prod n
  · exact fun u => u
  · exact h.sum n
  · exact fun k => k
  · exact h.exactKind n
  · exact fun _ _ l => l
  · exact h.exactLabels n
  · exact fun _ l => l
  · exact h.listed n
  · intro l _
    simp [ports, apply_ite f]
  · exact fun a l => congrArg some (h.child n a l)

theorem input_image {i o : N} {f : Option N → T} (h : Hom (ports G i o) U f) :
    f (some i) = U.child (f none) "input" :=
  h.child none "input" (Or.inl rfl)

theorem output_image {i o : N} {f : Option N → T} (h : Hom (ports G i o) U f) :
    f (some o) = U.child (f none) "output" :=
  h.child none "output" (Or.inr rfl)

theorem ports_iff (i o : N) (j : M) :
    Common (ports G i o) (ports (fresh H) (some j) none) none none ↔ Common G H i j := by
  constructor
  · rintro ⟨_, _, l, r, w, m, n, eq⟩
    have same : l (some i) = r (some (some j)) := by rw [input_image m, input_image n, eq]
    exact ⟨_, _, _, _, w, m.comp in_ports.hom,
      (n.comp in_ports.hom).comp in_fresh.hom, same⟩
  · rintro ⟨_, _, l, r, w, m, n, eq⟩
    exact ⟨_, ports _ (l i) (l o), _, _, ports_wf w _ _, m.wrap rfl rfl,
      (n.assign (l o)).wrap eq.symm rfl, rfl⟩

theorem output_shared {i o : N} {j : M} {l : Option N → T} {r : Option (Option M) → T}
    (m : Hom (ports G i o) U l) (n : Hom (ports (fresh H) (some j) none) U r)
    (eq : l none = r none) : l (some o) = r (some none) := by
  rw [output_image m, output_image n, eq]

theorem joint_reject_iff (g : WellFormed G) (h : WellFormed H) (i o : N) (j : M)
    (d : Enumeration (both (ports G i o) (ports (fresh H) (some j) none)))
    {alphabet} (a : Covers (both (ports G i o) (ports (fresh H) (some j) none)) alphabet) :
    bind d a (pair none none) (.inl none) = none ↔ ¬Common G H i j := by
  have left := ports_wf g i o
  have right := ports_wf (fresh_wf h) (some j) none
  have w : WellFormed (both (ports G i o) (ports (fresh H) (some j) none)) := by
    rintro (k|k)
    · exact left k
    · exact right k
  rw [reject_iff d a _ _ w, solvable_iff w, ← common_iff left right, ports_iff]

#print axioms joint_reject_iff
#print axioms ports_iff
#print axioms output_shared
end
end Pattern
