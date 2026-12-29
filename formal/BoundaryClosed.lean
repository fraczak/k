/- Both boundary transformations use the same concrete encoding at
   signature roles. This definition has no source or destination graph,
   table or actions. A private alternative or field is always last. -/
import formal.BoundaryRoundtrip

namespace Boundary
open FactorHandles

inductive Closed (sig : Graph) : List Nat → Bits → Prop where
  | nil : Closed sig [] []
  | join : Closed sig xs b → Closed sig ys c → Closed sig (xs ++ ys) (b ++ c)
  | handle : sig d = .any → Closed sig [d] (encode i)
  | listed : sig d = .sum ext ds → (l, j) ∈ ds → Closed sig [j] b →
      Closed sig [d] (tag ds l ext ++ b)
  | hidden : sig d = .sum true ds → Closed sig [d] (privateTag ds ++ encode i)
  | prod : sig d = .prod false ds → Closed sig (ds.map Prod.snd) b → Closed sig [d] b
  | row : sig d = .prod true ds → Closed sig (ds.map Prod.snd) b →
      Closed sig [d] (b ++ encode i)

def InJob.role : InJob → Option Nat
  | .visit _ d => some d
  | _ => none

def OutJob.role : OutJob → Option Nat
  | .visit d _ => some d
  | _ => none

theorem listed_order (ss ds : Edges) (ext : Bool) :
    (ss.map (inField ext ds)).filterMap InJob.role = (project ss ds).map Prod.snd ∧
    (ss.map (outField ext ds)).filterMap OutJob.role = (project ss ds).map Prod.snd := by
  induction ss with
  | nil => exact ⟨rfl, rfl⟩
  | cons e es ih =>
    cases ext <;> cases h : child ds e.1 <;>
      simp [inField, outField, h, InJob.role, OutJob.role, project,
        List.filterMap_map, Function.comp_def] at ih ⊢ <;> exact ih

variable {L : Layout} {E : Table} {b u : Bits}

theorem Pre.closed {jobs p F fs} (h : Pre L jobs b p E u F fs) :
    Closed L.sig (jobs.filterMap InJob.role) u := by
  induction h with
  | nil | extra => exact .nil
  | join _ _ ih jh =>
    rw [List.filterMap_append]
    exact .join ih jh
  | save role _ => exact .handle role
  | listed _ role _ edge _ ih => exact .listed role (child_mem edge) ih
  | hidden _ role _ _ _ => exact .hidden role
  | prod _ role order _ ih =>
    rw [(listed_order ..).1, order] at ih
    exact .prod role ih
  | row _ role order _ ih =>
    rw [(listed_order ..).1, order] at ih
    exact .row role ih

theorem Post.closed {jobs r fs n} (h : Post L E r jobs fs b u n) :
    Closed L.sig (jobs.filterMap OutJob.role) b := by
  induction h with
  | nil | gap => exact .nil
  | join _ _ ih jh =>
    rw [List.filterMap_append]
    exact .join ih jh
  | load role _ _ _ => exact .handle role
  | listed role _ mem _ _ ih => exact .listed role mem ih
  | hidden role _ _ _ => exact .hidden role
  | prod role _ order _ ih =>
    rw [(listed_order ..).2, order] at ih
    exact .prod role ih
  | row role _ order _ _ ih =>
    rw [(listed_order ..).2, order] at ih
    exact .row role ih

#print axioms Pre.closed
#print axioms Post.closed
end Boundary
