/- k_header uses the final class codes only to identify nodes. It visits
   their representatives from the root and writes indices in that new
   traversal. Any gap-free coding of the coarsest partition suffices. -/
import formal.CRefine
import formal.PatternNormalForm

namespace Pattern.CBind.Refine
open ProductEnvelope
noncomputable section
variable {N : Type} {G : Graph N} {m : Nat} {d : Enumeration G}

def classes (c : Codes N m (minimal d).r) : Graph (Fin m) where
  kind j := G.kind (c.pick j)
  lists j := G.lists (c.pick j)
  child j a := c.code (G.child (c.pick j) a)

def classOrder (c : Codes N m (minimal d).r) : Enumeration (classes c) where
  nodes := d.nodes.map c.code
  allNodes j := List.mem_map.mpr ⟨_, d.allNodes (c.pick j), c.onto j⟩
  keys j := d.keys (c.pick j)
  labels j := d.labels (c.pick j)

/-- The first encounter of each class in a DFS of the quotient
    supplies exactly the row and child numbering of the normal form. -/
theorem canonical_classes (c : Codes N m (minimal d).r) {alphabet : List String}
    (a : Covers G alphabet) (root : N)
    (sorted : ∀ i, d.keys i = alphabet.filter (fun l => decide (l ∈ d.keys i))) :
    canonical (classOrder c) (c.code root) = normal d a root := by
  have e : Exact G (reduced d) (π d) := (coarsest d).exact
  have repr (i) : π d (c.pick (c.code i)) = π d i :=
    Quotient.sound ((c.same _ _).mp (c.onto (c.code i)))
  refine canonical_of_iso (r := fun i q => π d (c.pick i) = q) ?_ (repr root)
  constructor
  · rintro i _ rfl
    exact e.kind _
  · rintro i _ rfl
    refine (sorted (c.pick i)).trans (List.filter_congr ?_)
    intro l _
    exact decide_eq_decide.mpr ((d.labels _ _).trans (e.lists _ _))
  · rintro i _ rfl l h
    exact (repr _).trans (e.child _ l h)
  · intro i j q hi hj
    have same := (c.same _ _).mpr (Quotient.exact (hi.trans hj.symm))
    rwa [c.onto,c.onto] at same
  · exact fun h t => h.symm.trans t

theorem numbered_after_stop {n count old : Nat} {g : Graph (Fin n)}
    (d : Enumeration g) (depth : Nat)
    (before : Codes (Fin n) old (round g depth)) (after : Codes (Fin n) count (round g (depth+1)))
    (done : count = old ∨ count = n) {alphabet : List String}
    (a : Covers g alphabet) (root : Fin n)
    (sorted : ∀ i, d.keys i = alphabet.filter (fun l => decide (l ∈ d.keys i))) :
    let c : Codes (Fin n) count (minimal d).r :=
      ⟨after.code,after.pick,after.onto,stop d depth before after done⟩
    canonical (classOrder c) (after.code root) = normal d a root :=
  canonical_classes _ a root sorted

#print axioms numbered_after_stop
end
end Pattern.CBind.Refine
