/- Finite product values and closed product nodes at visited positions.
   The hypotheses about a solved graph are explicit. No implementation
   of type inference, serialization or unification is assumed here. -/
namespace ProductEnvelope

inductive Value where
  | product (labels : List String) (get : (l : String) → l ∈ labels → Value)
  | variant (tag : String) (payload : Value)

def project (l : String) : Value → Option Value
  | .product labels get => if h : l ∈ labels then some (get l h) else none
  | .variant .. => none

inductive Kind where
  | any | openProduct | closedProduct | openUnion | closedUnion

def Kind.product (k : Kind) := k = .openProduct ∨ k = .closedProduct
def Kind.union (k : Kind) := k = .openUnion ∨ k = .closedUnion

-- Child is consulted only at listed labels. Cycles and sharing are allowed.
structure Graph (N : Type) where
  kind : N → Kind
  lists : N → String → Prop
  child : N → String → N

variable {N M : Type} {G : Graph N} {U : Graph M}

/-- Only the selected union edge must carry a value. Every product
    actually reached has a closed node and exactly its listed fields. -/
inductive Fits (g : Graph N) : N → Value → Prop where
  | product {i labels get} (closed : g.kind i = .closedProduct)
      (exactFields : ∀ l, l ∈ labels ↔ g.lists i l)
      (fields : ∀ l h, Fits g (g.child i l) (get l h)) :
      Fits g i (.product labels get)
  | variant {i l x} (union : (g.kind i).union) (edge : g.lists i l)
      (payload : Fits g (g.child i l) x) : Fits g i (.variant l x)

/-- A decoded frame uses every listed product field and one listed variant.
    Either product marker is legal in the original graph. -/
inductive WireFits (g : Graph N) : N → Value → Prop where
  | product {i labels get} (kind : (g.kind i).product)
      (exactFields : ∀ l, l ∈ labels ↔ g.lists i l)
      (fields : ∀ l h, WireFits g (g.child i l) (get l h)) :
      WireFits g i (.product labels get)
  | variant {i l x} (union : (g.kind i).union) (edge : g.lists i l)
      (payload : WireFits g (g.child i l) x) : WireFits g i (.variant l x)

inductive Visits (g : Graph N) : N → Value → N → Prop where
  | root {i x} : Visits g i x i
  | field {i labels get l j} (h : l ∈ labels)
      (below : Visits g (g.child i l) (get l h) j) : Visits g i (.product labels get) j
  | tag {i l x j} (below : Visits g (g.child i l) x j) : Visits g i (.variant l x) j

open scoped Classical in
noncomputable def effective (g : Graph N) (root : N) (v : Value) : Graph N :=
  { g with kind := fun i =>
      if g.kind i = .openProduct ∧ Visits g root v i then .closedProduct else g.kind i }

theorem fits_effective {i x} (w : WireFits G i x) :
    Fits (effective G i x) i x := by
  suffices ∀ j y, WireFits G j y → (∀ k, Visits G j y k → Visits G i x k) →
      Fits (effective G i x) j y from this i x w (fun _ h => h)
  intro j y h
  induction h with
  | @product j labels get kind exactFields _ ih =>
    intro sub
    refine .product ?_ exactFields (fun l hl => ih l hl (fun _ v => sub _ (.field hl v)))
    have here := sub j .root
    rcases kind with h|h <;> simp [effective, h, here]
  | @variant j l x kind edge _ ih =>
    intro sub
    refine .variant ?_ edge (ih (fun _ v => sub _ (.tag v)))
    rcases kind with h|h <;> simp [effective, Kind.union, h]

/-- Laws required of the map from the effective pattern into the unified graph. -/
structure Refinement (g : Graph N) (u : Graph M) where
  image : N → M
  product : ∀ i, g.kind i = .closedProduct →
    u.kind (image i) = .closedProduct ∧ (∀ l, g.lists i l ↔ u.lists (image i) l)
  union : ∀ i, (g.kind i).union → (u.kind (image i)).union
  edge : ∀ i l, g.lists i l →
    u.lists (image i) l ∧ image (g.child i l) = u.child (image i) l

theorem refine (r : Refinement G U) {i x} (h : Fits G i x) : Fits U (r.image i) x := by
  induction h with
  | @product i labels get closed exactFields fields ih =>
    obtain ⟨hc, he⟩ := r.product i closed
    refine .product hc (fun l => (exactFields l).trans (he l)) ?_
    intro l hl
    rw [← (r.edge i l ((exactFields l).mp hl)).2]
    exact ih l hl
  | @variant i l x union edge payload ih =>
    obtain ⟨he, hc⟩ := r.edge i l edge
    exact .variant (r.union i union) he (hc ▸ ih)

theorem projection_total {i x l} (h : Fits G i x)
    (kind : (G.kind i).product) (edge : G.lists i l) :
    ∃ y, project l x = some y ∧ Fits G (G.child i l) y := by
  cases h with
  | product closed exactFields fields =>
    have hl := (exactFields l).mpr edge
    exact ⟨_, dif_pos hl, fields l hl⟩
  | variant union _ _ =>
    rcases kind with h|h <;> rcases union with u|u <;> rw [h] at u <;> contradiction

/- Successful paths in a solved graph. Calls unfold their bodies, choice
   keeps the successful arm, and a discharged filter uses pass. A finite
   successful derivation needs no rule for failure or divergence. -/
inductive Path (g : Graph N) : N → Value → N → Value → Prop where
  | pass {i x} : Path g i x i x
  | field {i x l y} (kind : (g.kind i).product) (edge : g.lists i l)
      (found : project l x = some y) : Path g i x (g.child i l) y
  | wrap {i l x} (kind : (g.kind i).union) (edge : g.lists i l) :
      Path g (g.child i l) x i (.variant l x)
  | unwrap {i l x} (kind : (g.kind i).union) (edge : g.lists i l) :
      Path g i (.variant l x) (g.child i l) x
  | make {i x j labels get} (closed : g.kind j = .closedProduct)
      (exactFields : ∀ l, l ∈ labels ↔ g.lists j l)
      (fields : ∀ l h, Path g i x (g.child j l) (get l h)) :
      Path g i x j (.product labels get)
  | seq {i x j y k z} (first : Path g i x j y) (next : Path g j y k z) :
      Path g i x k z

theorem preserve {i x j y} (p : Path G i x j y) (h : Fits G i x) : Fits G j y := by
  induction p with
  | pass => exact h
  | field kind edge found =>
    obtain ⟨v, hv, child⟩ := projection_total h kind edge
    rw [found] at hv
    exact (Option.some.inj hv).symm ▸ child
  | wrap kind edge => exact .variant kind edge h
  | unwrap _ _ => cases h with | variant _ _ payload => exact payload
  | make closed exactFields _ ih =>
    exact .product closed exactFields (fun l hl => ih l hl h)
  | seq _ _ first next => exact next (first h)

theorem output {i x j y} (r : Refinement G U) (h : Fits G i x)
    (p : Path U (r.image i) x j y) : Fits U j y :=
  preserve p (refine r h)

-- The prefix ends *before* the projection. There is no hypothesis that
-- the projection, its enclosing choice arm, or the whole call succeeds.
theorem field_after_prefix {i x j y l} (r : Refinement G U) (h : Fits G i x)
    (p : Path U (r.image i) x j y) (kind : (U.kind j).product) (edge : U.lists j l) :
    ∃ z, project l y = some z ∧ Fits U (U.child j l) z :=
  projection_total (output r h p) kind edge

#print axioms fits_effective
#print axioms field_after_prefix
#print axioms output
end ProductEnvelope
