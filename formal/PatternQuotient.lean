/- Structural K patterns. The node type can contain cycles. A solution
   is a map preserving every positive and exact-label constraint. -/
import Std
import formal.ProductEnvelope

namespace Pattern
open ProductEnvelope
open scoped Classical
noncomputable section

variable {N M : Type} {G : Graph N} {H : Graph M}

def closed (k : Kind) := k = .closedProduct ∨ k = .closedUnion

def WellFormed (g : Graph N) := ∀ i, g.kind i = .any → ∀ a, ¬g.lists i a

structure Hom (g : Graph N) (h : Graph M) (f : N → M) : Prop where
  prod : ∀ i, (g.kind i).product → (h.kind (f i)).product
  sum : ∀ i, (g.kind i).union → (h.kind (f i)).union
  exactKind : ∀ i, closed (g.kind i) → closed (h.kind (f i))
  exactLabels : ∀ i, closed (g.kind i) → ∀ a, h.lists (f i) a → g.lists i a
  listed : ∀ i a, g.lists i a → h.lists (f i) a
  child : ∀ i a, g.lists i a → f (g.child i a) = h.child (f i) a

theorem disjointKinds {k : Kind} (p : k.product) (u : k.union) : False := by
  rcases p with h|h <;> rcases u with e|e <;> rw [h] at e <;> contradiction

def Hom.refinement {f : N → M} (r : Hom G H f) : Refinement G H where
  image := f
  product i e := by
    have c : closed (G.kind i) := Or.inl e
    refine ⟨?_, fun a => ⟨r.listed i a, r.exactLabels i c a⟩⟩
    rcases r.exactKind i c with h | h
    · exact h
    · exact (disjointKinds (r.prod i (Or.inr e)) (Or.inr h)).elim
  union := r.sum
  edge i a h := ⟨r.listed i a h, r.child i a h⟩

theorem Hom.fits {f : N → M} (r : Hom G H f) {i v} (h : Fits G i v) :
    Fits H (f i) v := refine r.refinement h

/-- Each quotient class combines all the constraints carried by its members. -/
def holds (s : Setoid N) (q : Quotient s) (p : N → Prop) :=
  ∃ i, Quotient.mk s i = q ∧ p i

def makeKind (p u c : Prop) : Kind :=
  if p then (if c then .closedProduct else .openProduct)
  else if u then (if c then .closedUnion else .openUnion)
  else .any

def merged (g : Graph N) (s : Setoid N) : Graph (Quotient s) where
  kind q := makeKind (holds s q fun i => (g.kind i).product)
    (holds s q fun i => (g.kind i).union) (holds s q fun i => closed (g.kind i))
  lists q a := holds s q fun i => g.lists i a
  child q a :=
    if e : holds s q (fun i => g.lists i a) then Quotient.mk s (g.child e.choose a)
    else q

/-- All the possible conflicts. The equality of child classes is separate. -/
structure Compatible (g : Graph N) (s : Setoid N) : Prop where
  kinds : ∀ i j, s.r i j → (g.kind i).product → (g.kind j).union → False
  labels : ∀ i j, s.r i j → closed (g.kind i) → ∀ a, g.lists j a → g.lists i a

def Congruent (g : Graph N) (s : Setoid N) :=
  ∀ i j, s.r i j → ∀ a, g.lists i a → g.lists j a → s.r (g.child i a) (g.child j a)

variable {S : Setoid N}

theorem merged_prod (q : Quotient S) :
    ((merged G S).kind q).product ↔ holds S q (fun i => (G.kind i).product) := by
  simp only [merged, makeKind]
  repeat' split
  all_goals simp_all [Kind.product]

theorem merged_sum (h : Compatible G S) (q : Quotient S) :
    ((merged G S).kind q).union ↔ holds S q (fun i => (G.kind i).union) := by
  have dis : holds S q (fun i => (G.kind i).product) →
      ¬holds S q (fun i => (G.kind i).union) := by
    rintro ⟨i, ei, p⟩ ⟨j, ej, u⟩
    exact h.kinds i j (Quotient.exact (ei.trans ej.symm)) p u
  simp only [merged, makeKind]
  repeat' split
  all_goals simp_all [Kind.union]

theorem merged_closed (q : Quotient S) :
    closed ((merged G S).kind q) ↔ holds S q (fun i => closed (G.kind i)) := by
  have nonempty : holds S q (fun i => closed (G.kind i)) →
      holds S q (fun i => (G.kind i).product) ∨ holds S q (fun i => (G.kind i).union) := by
    rintro ⟨i, e, p|u⟩
    · exact .inl ⟨i, e, .inr p⟩
    · exact .inr ⟨i, e, .inr u⟩
  simp only [merged, makeKind]
  repeat' split
  all_goals simp_all [closed]

theorem merged_child (h : Congruent G S) {i a} (l : G.lists i a) :
    Quotient.mk S (G.child i a) = (merged G S).child (Quotient.mk S i) a := by
  have e : holds S (Quotient.mk S i) (fun j => G.lists j a) := ⟨i, rfl, l⟩
  simp only [merged, dif_pos e]
  exact Quotient.sound (h _ _ (Quotient.exact e.choose_spec.1.symm) _ l e.choose_spec.2)

theorem projection (h : Compatible G S) (c : Congruent G S) :
    Hom G (merged G S) (Quotient.mk S) where
  prod i p := (merged_prod _).mpr ⟨i, rfl, p⟩
  sum i u := (merged_sum h _).mpr ⟨i, rfl, u⟩
  exactKind i k := (merged_closed _).mpr ⟨i, rfl, k⟩
  exactLabels i k a e := by
    obtain ⟨j, hj, l⟩ := e
    exact h.labels i j (Quotient.exact hj.symm) k a l
  listed i _ l := ⟨i, rfl, l⟩
  child _ _ l := merged_child c l

theorem merged_wellFormed (w : WellFormed G) (h : Compatible G S) :
    WellFormed (merged G S) := by
  rintro q k a ⟨i, hi, l⟩
  have noP : ¬ ((merged G S).kind q).product := by simp [k, Kind.product]
  have noU : ¬ ((merged G S).kind q).union := by simp [k, Kind.union]
  rw [merged_prod] at noP
  rw [merged_sum h] at noU
  cases t : G.kind i with
  | any => exact w i t a l
  | openProduct => exact noP ⟨i, hi, .inl t⟩
  | closedProduct => exact noP ⟨i, hi, .inr t⟩
  | openUnion => exact noU ⟨i, hi, .inl t⟩
  | closedUnion => exact noU ⟨i, hi, .inr t⟩

/-- The maps out of a quotient are exactly the maps respecting its classes. -/
theorem factors {f : N → M} (r : Hom G H f) (h : Compatible G S) (c : Congruent G S)
    (eqs : ∀ i j, S.r i j → f i = f j) :
    ∃ u : Quotient S → M, Hom (merged G S) H u ∧ (∀ i, u (Quotient.mk S i) = f i) ∧
      ∀ v : Quotient S → M, (∀ i, v (Quotient.mk S i) = f i) → v = u := by
  let u := Quotient.lift (s := S) f eqs
  refine ⟨u, ?_, fun _ => rfl, ?_⟩
  · constructor
    · intro q p
      obtain ⟨i, rfl, hi⟩ := (merged_prod _).mp p
      exact r.prod i hi
    · intro q p
      obtain ⟨i, rfl, hi⟩ := (merged_sum h _).mp p
      exact r.sum i hi
    · intro q p
      obtain ⟨i, rfl, hi⟩ := (merged_closed _).mp p
      exact r.exactKind i hi
    · intro q p a l
      obtain ⟨i, rfl, hi⟩ := (merged_closed _).mp p
      exact ⟨i, rfl, r.exactLabels i hi a l⟩
    · rintro q a ⟨i, rfl, hi⟩
      exact r.listed i a hi
    · rintro q a ⟨i, rfl, hi⟩
      rw [← merged_child c hi]
      exact r.child i a hi
  · intro v hv
    funext q
    obtain ⟨i, rfl⟩ := Quotient.exists_rep q
    exact hv i

def Solves (g : Graph N) (eqs : List (N × N)) (h : Graph M) (f : N → M) :=
  Hom g h f ∧ ∀ p ∈ eqs, f p.1 = f p.2

/-- Least congruence for a finite list of required equalities, e.g. one
    root pair in the disjoint union of two operands. -/
inductive Forced (g : Graph N) (eqs : List (N × N)) : N → N → Prop where
  | demand (p) (h : p ∈ eqs) : Forced g eqs p.1 p.2
  | refl (i) : Forced g eqs i i
  | symm {i j} : Forced g eqs i j → Forced g eqs j i
  | trans {i j k} : Forced g eqs i j → Forced g eqs j k → Forced g eqs i k
  | edge {i j a} : Forced g eqs i j → g.lists i a → g.lists j a →
      Forced g eqs (g.child i a) (g.child j a)

def least (g : Graph N) (eqs : List (N × N)) : Setoid N where
  r := Forced g eqs
  iseqv := ⟨.refl, .symm, .trans⟩

variable {E : List (N × N)}

theorem least_congruent : Congruent G (least G E) :=
  fun _ _ e _ l m => Forced.edge e l m

theorem Solves.respects {f : N → M} (r : Solves G E H f) {i j} (h : Forced G E i j) :
    f i = f j := by
  induction h with
  | demand p hp => exact r.2 p hp
  | refl => rfl
  | symm _ ih => exact ih.symm
  | trans _ _ a b => exact a.trans b
  | edge _ l m ih =>
    rw [r.1.child _ _ l, r.1.child _ _ m, ih]

theorem Solves.compatible {f : N → M} (r : Solves G E H f) :
    Compatible G (least G E) where
  kinds i j e p u := disjointKinds (r.1.prod i p) (r.respects e ▸ r.1.sum j u)
  labels i j e k a l := r.1.exactLabels i k a ((r.respects e).symm ▸ r.1.listed j a l)

theorem principal (h : Compatible G (least G E)) :
    Solves G E (merged G (least G E)) (Quotient.mk (least G E)) :=
  ⟨projection h least_congruent, fun p hp => Quotient.sound (Forced.demand p hp)⟩

theorem solvable_iff (w : WellFormed G) :
    (∃ (M : Type) (H : Graph M) (f : N → M), WellFormed H ∧ Solves G E H f) ↔
    Compatible G (least G E) := by
  constructor
  · rintro ⟨_, _, _, _, r⟩
    exact r.compatible
  · intro h
    exact ⟨_, _, _, merged_wellFormed w h, principal h⟩

theorem universal {f : N → M} (r : Solves G E H f) :
    ∃ u : Quotient (least G E) → M, Hom (merged G (least G E)) H u ∧
      (∀ i, u (Quotient.mk (least G E) i) = f i) ∧
      ∀ v, (∀ i, v (Quotient.mk (least G E) i) = f i) → v = u :=
  factors r.1 r.compatible least_congruent (fun _ _ => r.respects)

#print axioms solvable_iff
#print axioms universal
end
end Pattern
