/- Relate the normalized solution to ordinary solutions and to envelopes. -/
import formal.PatternNormalForm

namespace Pattern
open ProductEnvelope
open scoped Classical
noncomputable section

variable {N M T : Type} {G : Graph N} {H : Graph M} {U : Graph T}
  {f : N → M} {xs : List (N × N)}

theorem Hom.closedKind (m : Hom G H f) (i : N) (c : closed (G.kind i)) :
    G.kind i = H.kind (f i) := by
  rcases c with p|u
  · exact p.trans (m.refinement.product i p).1.symm
  · rcases m.exactKind i (.inr u) with p|k
    · exact (disjointKinds (.inr p) (m.sum i (.inr u))).elim
    · exact u.trans k.symm

theorem Hom.closedLists (m : Hom G H f) (i : N) (c : closed (G.kind i)) (a : String) :
    G.lists i a ↔ H.lists (f i) a :=
  ⟨m.listed i a, m.exactLabels i c a⟩

/-- Refining an open node can add arbitrarily many new edges. Including
    equality covers all of them, since related open nodes are identical. -/
def transported (r : N → N → Prop) (f : N → M) (x y : M) :=
  x = y ∨ ∃ i j, r i j ∧ f i = x ∧ f j = y

theorem Hom.transport {r : N → N → Prop} (m : Hom G H f) (b : Bisim G r) :
    Bisim H (transported r f) := by
  constructor
  · rintro _ _ (rfl|⟨i, j, p, rfl, rfl⟩)
    · exact ⟨rfl, fun _ => Iff.rfl, fun _ => rfl⟩
    have s := b.same _ _ p
    by_cases ci : closed (G.kind i)
    · have cj : closed (G.kind j) := s.kind ▸ ci
      exact ⟨(m.closedKind i ci).symm.trans (s.kind.trans (m.closedKind j cj)),
        fun a => (m.closedLists i ci a).symm.trans ((s.lists a).trans (m.closedLists j cj a)),
        fun nc => (nc (m.exactKind i ci)).elim⟩
    · rw [s.rigid ci]
      exact ⟨rfl, fun _ => Iff.rfl, fun _ => rfl⟩
  · rintro _ _ (rfl|⟨i, j, p, rfl, rfl⟩) a l
    · exact .inl rfl
    by_cases ci : closed (G.kind i)
    · have li := m.exactLabels i ci a l
      exact .inr ⟨_, _, b.step i j p a li, m.child _ _ li,
        m.child _ _ (((b.same _ _ p).lists a).mp li)⟩
    · exact .inl (by rw [(b.same _ _ p).rigid ci])

def Reduced (h : Graph M) :=
  ∀ r, Bisim h r → ∀ u v, r u v → u = v

theorem reduced_is_reduced (e : Enumeration H) : Reduced (reduced e) :=
  fun _ b _ _ p => irreducible e b p

theorem Hom.factors_minimal (d : Enumeration G) (m : Hom G H f) (red : Reduced H) :
    ∃ u, Hom (reduced d) H u ∧ (∀ i, u (π d i) = f i) ∧
      ∀ v, (∀ i, v (π d i) = f i) → v = u :=
  factors m (coarsest d).compatible (coarsest d).congruent
    (fun i j p => red _ (m.transport (coarsest d)) _ _ (.inr ⟨i, j, p, rfl, rfl⟩))

abbrev SolutionGraph (g : Graph N) (eqs : List (N × N)) := merged g (least g eqs)
abbrev rootMap (d : Enumeration (SolutionGraph G xs)) := π d ∘ Quotient.mk (least G xs)

theorem normalized_solution (d : Enumeration (SolutionGraph G xs)) (ok : Compatible G (least G xs)) :
    Solves G xs (reduced d) (rootMap d) :=
  ⟨(coarsest d).exact.hom.comp (principal ok).1,
    fun p hp => congrArg (π d) ((principal ok).2 p hp)⟩

theorem normalized_universal (d : Enumeration (SolutionGraph G xs)) (s : Solves G xs H f)
    (red : Reduced H) :
    ∃ u, Hom (reduced d) H u ∧ (∀ i, u (rootMap d i) = f i) ∧
      ∀ v, (∀ i, v (rootMap d i) = f i) → v = u := by
  obtain ⟨g, hom, through, _⟩ := universal s
  obtain ⟨u, m, via, unique⟩ := hom.factors_minimal d red
  refine ⟨u, m, fun i => (via _).trans (through i), ?_⟩
  intro v hv
  apply unique
  intro q
  obtain ⟨i, rfl⟩ := Quotient.exists_rep q
  exact (hv i).trans (through i).symm

theorem normalized_target (d : Enumeration (SolutionGraph G xs)) (s : Solves G xs H f)
    (e : Enumeration H) :
    ∃ u, Hom (reduced d) (reduced e) u ∧ (∀ i, u (rootMap d i) = π e (f i)) ∧
      ∀ v, (∀ i, v (rootMap d i) = π e (f i)) → v = u :=
  normalized_universal d
    ⟨(coarsest e).exact.hom.comp s.1, fun _ p => congrArg (π e) (s.2 _ p)⟩ (reduced_is_reduced e)

/-- Two independent scopes, even when both operands use the same node IDs. -/
def both (g : Graph N) (h : Graph M) : Graph (N ⊕ M) where
  kind := Sum.elim g.kind h.kind
  lists := Sum.elim g.lists h.lists
  child := Sum.elim (fun i a => Sum.inl (g.child i a)) (fun j a => Sum.inr (h.child j a))

theorem left_scope : Exact G (both G H) Sum.inl :=
  ⟨fun _ => rfl, fun _ _ => Iff.rfl, fun _ _ _ => rfl⟩

theorem right_scope : Exact H (both G H) Sum.inr :=
  ⟨fun _ => rfl, fun _ _ => Iff.rfl, fun _ _ _ => rfl⟩

theorem combine {l : N → T} {r : M → T} (u : Hom G U l) (v : Hom H U r) :
    Hom (both G H) U (Sum.elim l r) := by
  constructor <;> intro i <;> cases i with
  | inl i => first | exact u.prod i | exact u.sum i | exact u.exactKind i
                   | exact u.exactLabels i | exact u.listed i | exact u.child i
  | inr i => first | exact v.prod i | exact v.sum i | exact v.exactKind i
                   | exact v.exactLabels i | exact v.listed i | exact v.child i

def pair (i : N) (j : M) : List ((N ⊕ M) × (N ⊕ M)) := [(Sum.inl i, Sum.inr j)]

def Common (g : Graph N) (h : Graph M) (i : N) (j : M) :=
  ∃ (T : Type) (U : Graph T) (l : N → T) (r : M → T),
    WellFormed U ∧ Hom g U l ∧ Hom h U r ∧ l i = r j

theorem common_iff (g : WellFormed G) (h : WellFormed H) (i : N) (j : M) :
    Common G H i j ↔ Compatible (both G H) (least (both G H) (pair i j)) := by
  constructor
  · rintro ⟨_, _, l, r, _, a, b, eq⟩
    have s : Solves (both G H) (pair i j) _ (Sum.elim l r) :=
      ⟨combine a b, by
        intro p hp
        obtain rfl := List.mem_singleton.mp hp
        exact eq⟩
    exact s.compatible
  · intro ok
    have w : WellFormed (both G H) := by
      rintro (k|k)
      · exact g k
      · exact h k
    have s := principal ok
    exact ⟨_, _, _, _, merged_wellFormed w ok, s.1.comp left_scope.hom,
      s.1.comp right_scope.hom, s.2 _ List.mem_cons_self⟩

/-- A visited product has been closed before the port equation is solved.
    No hypothesis about the refinement from the input to the solution is needed. -/
theorem bound_input {v : Value} {i : N} {j : M} (wire : WireFits H j v)
    (ok : Compatible (both G (effective H j v)) (least (both G (effective H j v)) (pair i j)))
    (d : Enumeration (SolutionGraph (both G (effective H j v)) (pair i j))) :
    Fits (reduced d) (rootMap d (.inl i)) v := by
  have s := normalized_solution d ok
  have eq : rootMap d (.inl i) = rootMap d (.inr j) := s.2 _ List.mem_cons_self
  rw [eq]
  exact (s.1.comp right_scope.hom).fits (fits_effective wire)

theorem bound_output {v w : Value} {i o : N} {j : M} (wire : WireFits H j v)
    (ok : Compatible (both G (effective H j v)) (least (both G (effective H j v)) (pair i j)))
    (d : Enumeration (SolutionGraph (both G (effective H j v)) (pair i j)))
    (path : Path (reduced d) (rootMap d (.inl i)) v (rootMap d (.inl o)) w) :
    Fits (reduced d) (rootMap d (.inl o)) w :=
  preserve path (bound_input wire ok d)

#print axioms normalized_solution
#print axioms normalized_universal
#print axioms normalized_target
#print axioms common_iff
#print axioms bound_output
end
end Pattern

/- Why a target qualification is necessary. The root has two fields,
   each pointing to a different occurrence of the empty product. -/
namespace Pattern.DuplicateUnit
open ProductEnvelope
open scoped Classical
noncomputable section

def graph : Graph (Option Bool) where
  kind _ := .closedProduct
  lists i a := i = none ∧ (a = "a" ∨ a = "b")
  child _ a := some (decide (a = "b"))

def enumeration : Enumeration graph where
  nodes := [none, some false, some true]
  allNodes := by rintro (_|(_|_)) <;> simp
  keys i := if i = none then ["a", "b"] else []
  labels i a := by cases i <;> simp [graph]

theorem no_factor :
    Hom graph graph id ∧ ¬∃ f : Quotient (minimal enumeration) → Option Bool,
      ∀ i, f (π enumeration i) = id i := by
  have leaves : Bisim graph (fun i j => i ≠ none ∧ j ≠ none) := by
    constructor
    · rintro i j ⟨a, b⟩
      exact ⟨rfl, by simp [graph, a, b], by simp [graph, closed]⟩
    · rintro i j h _ l
      exact (h.1 l.1).elim
  have eq : π enumeration (some false) = π enumeration (some true) :=
    Quotient.sound (greatest enumeration leaves _ _ (by simp))
  have exactId : Exact graph graph id := ⟨fun _ => rfl, fun _ _ => Iff.rfl, fun _ _ _ => rfl⟩
  refine ⟨exactId.hom, ?_⟩
  rintro ⟨f, h⟩
  have e := (h _).symm.trans ((congrArg f eq).trans (h _))
  simp at e

#print axioms no_factor
end
end Pattern.DuplicateUnit
