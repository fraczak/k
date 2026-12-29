/- The direct input specification is total on compatible finite payloads.
   Compatibility is local to the paired nodes of a successful binding. -/
import formal.BoundaryInput

namespace Boundary
open FactorHandles

def InJob.source : InJob → Nat
  | .visit s _ | .extra _ s => s
  | .invalid => 0

def InJob.label : InJob → Option Nat
  | .extra l _ => some l
  | _ => none

def InJob.allowed (link : Nat → Nat → Prop) : InJob → Prop
  | .visit s d => link s d
  | .extra _ _ => True
  | .invalid => False

def Children (link : Nat → Nat → Prop) (ss ds : Edges) (ext : Bool) :=
  ∀ e ∈ ss, match child ds e.1 with
    | some j => link e.2 j
    | none => ext = true

structure Compatible (L : Layout) where
  link : Nat → Nat → Prop
  prod : ∀ {s d ss}, link s d → L.src s = .prod false ss →
    L.sig d = .any ∨ ∃ ext ds, L.sig d = .prod ext ds ∧ project ss ds = ds ∧ Children link ss ds ext
  sum : ∀ {s d o ss}, link s d → L.src s = .sum o ss →
    L.sig d = .any ∨ ∃ ext ds, L.sig d = .sum ext ds ∧ Children link ss ds ext

variable {L : Layout}

theorem field_jobs {link ss ds ext} (ok : Children link ss ds ext) :
    let jobs := ss.map (inField ext ds)
    jobs.map InJob.source = ss.map Prod.snd ∧ ∀ j ∈ jobs, InJob.allowed link j := by
  dsimp only
  constructor
  · rw [List.map_map]
    apply List.map_congr_left
    intro e mem
    have h := ok e mem
    cases found : child ds e.1 <;> simp [inField, found, InJob.source] at h ⊢
    simp [h, InJob.source]
  · rw [List.forall_mem_map]
    intro e mem
    have h := ok e mem
    cases found : child ds e.1 <;> simp [inField, found, InJob.allowed] at h ⊢
    · simp [h, InJob.allowed]
    · exact h

theorem extra_labels (ss ds : Edges) (ext : Bool) :
    (ss.map (inField ext ds)).filterMap InJob.label =
      (ss.filter (fun e => ext && (child ds e.1).isNone)).map Prod.fst := by
  induction ss with
  | nil => rfl
  | cons e es ih =>
    cases ext <;> cases h : child ds e.1 <;>
      simp [inField, h, InJob.label, List.filter_cons, ih, List.filterMap_map]

theorem Pre.labels {jobs b p E u F fs} (pre : Pre L jobs b p E u F fs) :
    fs.map Prod.fst = jobs.filterMap InJob.label := by
  induction pre <;> simp_all [InJob.label, List.filterMap_append]

theorem Pre.extends {jobs b p E u F fs} (pre : Pre L jobs b p E u F fs) :
    ∃ more, F = E ++ more := by
  induction pre with
  | join _ _ ih jh =>
    obtain ⟨a, rfl⟩ := ih
    obtain ⟨b, rfl⟩ := jh
    exact ⟨a ++ b, List.append_assoc ..⟩
  | row _ _ _ _ ih =>
    obtain ⟨a, rfl⟩ := ih
    exact ⟨_, List.append_assoc ..⟩
  | prod _ _ _ _ ih | listed _ _ _ _ _ ih => exact ih
  | save | hidden => exact ⟨_, rfl⟩
  | nil | extra => exact ⟨[], by simp⟩

theorem prepare_exists (C : Compatible L) {ss b} (payload : Payload L.src ss b)
    {jobs : List InJob} (nodes : jobs.map InJob.source = ss)
    (allowed : ∀ j ∈ jobs, InJob.allowed C.link j) (p : Nat) (E : Table) :
    ∃ u F fs, Pre L jobs b p E u F fs := by
  induction payload generalizing jobs p E with
  | nil =>
    simp at nodes
    subst jobs
    exact ⟨_, _, _, .nil⟩
  | join _ _ ih jh =>
    obtain ⟨xs, ys, rfl, a, b⟩ := List.map_eq_append_iff.mp nodes
    obtain ⟨u, F, fs, pre⟩ := ih a (fun j m => allowed j (List.mem_append_left _ m)) p E
    obtain ⟨v, G, gs, next⟩ := jh b (fun j m => allowed j (List.mem_append_right _ m)) _ F
    exact ⟨_, _, _, .join pre next⟩
  | @prod s ss b eq body ih =>
    obtain ⟨j, rfl, rfl⟩ := List.map_eq_singleton_iff.mp nodes
    have ok := allowed j (by simp)
    cases j with
    | invalid => exact False.elim ok
    | extra => exact ⟨_, _, _, .extra (.prod eq body)⟩
    | visit s d =>
      rcases C.prod ok eq with any | ⟨ext, ds, role, order, children⟩
      · exact ⟨_, _, _, .save any (.prod eq body)⟩
      obtain ⟨shape, active⟩ := field_jobs children
      obtain ⟨u, F, fs, pre⟩ := ih shape active p E
      cases ext with
      | true => exact ⟨_, _, _, .row eq role order pre⟩
      | false =>
        have empty := pre.labels
        rw [extra_labels] at empty
        rw [List.filter_eq_nil_iff.mpr (by simp)] at empty
        simp at empty
        subst fs
        exact ⟨_, _, _, .prod eq role order pre⟩
  | @sum s o ss l i b eq mem body ih =>
    obtain ⟨j, rfl, rfl⟩ := List.map_eq_singleton_iff.mp nodes
    have ok := allowed j (by simp)
    cases j with
    | invalid => exact False.elim ok
    | extra => exact ⟨_, _, _, .extra (.sum eq mem body)⟩
    | visit s d =>
      rcases C.sum ok eq with any | ⟨ext, ds, role, children⟩
      · exact ⟨_, _, _, .save any (.sum eq mem body)⟩
      have next := children (l, i) mem
      cases found : child ds l with
      | none =>
        simp [found] at next
        subst ext
        exact ⟨_, _, _, .hidden eq role mem found body⟩
      | some k =>
        simp [found] at next
        obtain ⟨u, F, fs, pre⟩ := ih (jobs := [.visit i k]) rfl
          (by simpa [InJob.allowed]) (p + (tag ss l).length) E
        have empty := pre.labels
        simp [InJob.label] at empty
        subst fs
        exact ⟨_, _, _, .listed eq role mem found pre⟩

theorem input_total (C : Compatible L) {s d b} (paired : C.link s d)
    (payload : Payload L.src [s] b) (pos : Nat) :
    ∃ u E, Pre L [.visit s d] b pos [] u E [] := by
  obtain ⟨u, E, fs, pre⟩ := prepare_exists C payload (jobs := [.visit s d]) rfl
    (by simpa [InJob.allowed]) pos []
  have empty := pre.labels
  simp [InJob.label] at empty
  subst fs
  exact ⟨u, E, pre⟩

#print axioms input_total
end Boundary
