/- Compose the two-pass parser, the optional K_VISIT grammar and k_bind.
   The parser can see open products in an unrelated header. Only the
   source header determines whether k_execute runs the visitor. -/
import formal.CVisitCache

namespace Pattern.CBind.Arena.Visit
open Loop Vec Parse
open ProductEnvelope (Value Visits WireFits Fits effective)

variable {I L H : Type} {p : Input I L H} {m t : State} {groups : List H}
  {root j : I} {v : Value}

def hasOpen (p : Input I L H) (root : I) :=
  (p.table (p.group root)).any fun i => decide (p.kind i = .openProduct)

theorem local_visit (h : First p m) (all : ∀ g, g ∈ groups)
    (success : Parse.run p (order p groups) m = some t)
    (seen : Visits (graph p.rows) root v j) : p.group j = p.group root := by
  have child (i : I) (l : String) :
      p.group ((graph p.rows).child i l) = p.group i := by
    change p.group (((p.rows i).edges.lookup l).getD i) = _
    cases hit : (p.rows i).edges.lookup l with
    | none => rfl
    | some k =>
      obtain ⟨a,b,eq,_⟩ := List.lookup_eq_some_iff.mp hit
      have mem : (l,k) ∈ (p.rows i).edges := by rw [eq]; simp
      obtain ⟨e,edge,atK⟩ := List.mem_map.mp mem
      have target : p.target i e.2 = k := (Prod.mk.inj atK).2
      exact target ▸ (local_target h all success i e edge).2
  induction seen with
  | root => rfl
  | field _ _ ih | tag _ ih => exact ih.trans (child _ _)

variable [DecidableEq I]

-- The caller supplies the two selected nodes. The cursor used for
-- visiting the source does not advance the later input reader.
theorem parse_bind (input : ReadOK p) (events : History _ m (inventory p))
    (all : ∀ g, g ∈ groups) (success : Parse.run p (order p groups) m = some t)
    (wire : WireFits (graph p.rows) root v) (tail : FactorHandles.Bits) (left : I) :
    ∃ limit xs, (∀ fuel ≥ limit, witness (hasOpen p root) (compile p.rows) fuel root
        (payload p.rows v root ++ tail) = some xs) ∧
      graph (adjusted p.rows xs) = effective (graph p.rows) root v ∧
      Fits (graph (adjusted p.rows xs)) root v ∧
      Trace t (first input events).layout xs (replay (first input events).layout t xs) ∧
      ∀ u, Trace t (first input events).layout xs u →
        ∃ bound, ∀ n ≥ bound,
          let rows := adjusted p.rows xs
          let jobs := [(root,left)]
          let r := CBind.run n (CBind.start rows) jobs
          Answer (context p m) rows jobs r ∧
          ∀ base, Room (pairs (context p m).node) u Vec.empty base →
            let d := (first input events).layout
            let init := add (pairs (context p m).node) u Vec.empty base (arguments d root left)
            Checks (context p m) r n (Loop.initial init.1 d) init.2 (CBind.start rows) jobs := by
  have h := first input events
  have ok := parse h all
  rw [success] at ok
  have flag : ∀ j, Visits (graph p.rows) root v j →
      (p.rows j).kind = .openProduct → hasOpen p root := by
    intro j seen op
    have mem := List.mem_of_getElem? (h.number j)
    rw [local_visit h all success seen] at mem
    exact List.any_eq_true.mpr ⟨j,mem,decide_eq_true op⟩
  obtain ⟨limit,xs,run,eq,fit,_,_⟩ := prepare ok.1 wire tail _ flag
  exact ⟨limit,xs,run,eq,fit,replay_trace _ _ _,fun _ tr =>
    Visit.bind ok.1 (h.enumerate all) tr root left⟩

#print axioms local_visit
#print axioms parse_bind
end Pattern.CBind.Arena.Visit
