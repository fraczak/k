/-
  Foreign protocols. This models the joint step in foreign/protocols.tex.
  K is a parameter. Each event already carries its resolved participants.
  The base system must enforce freshness, scope and matching settlements.

  Check with lean formal/Protocol.lean (Lean 4, standard library only).
-/
import Std

namespace Protocol

variable {X I E : Type} {S A : I → Type}

/-- Finite paths include prefixes with calls still running. -/
def Path {Q L : Type} (R : Q → L → Q → Prop) : Q → List L → Q → Prop
  | x, [], y => x = y
  | x, e :: w, y => ∃ z, R x e z ∧ Path R z w y

/-- Each affected instance receives one local label, possibly a whole batch. -/
def project {L : Type} (view : E → Option L) : List E → List L
  | [] => []
  | e :: w => match view e with
    | none => project view w
    | some a => a :: project view w

def Tick {Q L : Type} (R : Q → L → Q → Prop) (x : Q) (label : Option L) (y : Q) : Prop :=
  match label with
  | none => x = y
  | some a => R x a y

variable (K : X → E → X → Prop) (D : ∀ i, S i → A i → S i → Prop)
variable (view : ∀ i, E → Option (A i))

abbrev Config (X : Type) {I : Type} (S : I → Type) := X × (∀ i, S i)

def Step (x : Config X S) (e : E) (y : Config X S) : Prop :=
  K x.1 e y.1 ∧ ∀ i, Tick (D i) (x.2 i) (view i e) (y.2 i)

private theorem local_cons {Q L : Type} (R : Q → L → Q → Prop) (v : E → Option L)
    (e : E) (w : List E) (x y : Q) :
    Path R x (project v (e :: w)) y ↔
    ∃ z, Tick R x (v e) z ∧ Path R z (project v w) y := by
  cases h : v e <;> simp [project, h, Tick, Path]

/-- A single common word witnesses K execution and every local execution.
    No determinism, disjointness or finiteness of the state spaces is needed. -/
theorem projection (x y : Config X S) (w : List E) :
    Path (Step K D view) x w y ↔
    Path K x.1 w y.1 ∧ ∀ i, Path (D i) (x.2 i) (project (view i) w) (y.2 i) := by
  induction w generalizing x with
  | nil =>
    simp only [Path, project]
    exact ⟨by rintro rfl; exact ⟨rfl, fun _ => rfl⟩,
      fun h => Prod.ext h.1 (funext h.2)⟩
  | cons e w ih =>
    simp only [Path, Step, ih, local_cons]
    constructor
    · rintro ⟨z, ⟨k, d⟩, t, p⟩
      exact ⟨⟨z.1, k, t⟩, fun i => ⟨z.2 i, d i, p i⟩⟩
    · rintro ⟨⟨q, k, t⟩, p⟩
      let s := fun i => Classical.choose (p i)
      have hs := fun i => Classical.choose_spec (p i)
      exact ⟨(q, s), ⟨k, fun i => (hs i).1⟩, t, fun i => (hs i).2⟩

/-- With no visible events every K execution lifts with unchanged state. -/
theorem pure_lift (q r : X) (s : ∀ i, S i) (w : List E)
    (silent : ∀ i, project (view i) w = []) :
    Path (Step K D view) (q, s) w (r, s) ↔ Path K q w r := by
  rw [projection]
  simp [silent, Path]

/-- Exchange requires K itself to allow the new order with the same endpoint. -/
theorem exchange (x y : Config X S) (a b : E)
    (disjoint : ∀ i, view i a = none ∨ view i b = none)
    (h : Path (Step K D view) x [a, b] y)
    (swap : Path K x.1 [b, a] y.1) :
    Path (Step K D view) x [b, a] y := by
  apply (projection K D view x y _).mpr
  refine ⟨swap, fun i => ?_⟩
  have same : project (view i) [b, a] = project (view i) [a, b] := by
    rcases disjoint i with ha | hb <;> simp [project, *]
  rw [same]
  exact ((projection K D view x y _).mp h).2 i

/-- Any family of inductive local invariants is preserved globally. -/
theorem invariance (P : ∀ i, S i → Prop)
    (closed : ∀ i u a v, P i u → D i u a v → P i v)
    (x y : Config X S) (w : List E)
    (h : Path (Step K D view) x w y) (init : ∀ i, P i (x.2 i)) :
    ∀ i, P i (y.2 i) := by
  induction w generalizing x with
  | nil => cases (show x = y from h); exact init
  | cons e w ih =>
    obtain ⟨z, ⟨_, d⟩, rest⟩ := h
    apply ih z rest
    intro i
    have hi := d i
    cases hv : view i e with
    | none =>
      simp [hv, Tick] at hi
      rw [← hi]
      exact init i
    | some a =>
      simp [hv, Tick] at hi
      exact closed i _ a _ (init i) hi

/-- Local readiness suffices for a joint move. Applied to an admitted call's
    response this is the nonblocking settlement rule. -/
theorem ready (x : Config X S) (e : E) (q : X) (k : K x.1 e q)
    (admits : ∀ i a, view i e = some a → ∃ u, D i (x.2 i) a u) :
    ∃ s, Step K D view x e (q, s) := by
  have next : ∀ i, ∃ u, Tick (D i) (x.2 i) (view i e) u := by
    intro i
    cases h : view i e with
    | none => exact ⟨_, rfl⟩
    | some a => exact admits i a h
  exact ⟨fun i => Classical.choose (next i), k, fun i => Classical.choose_spec (next i)⟩

def Stuck {Q L : Type} (R : Q → L → Q → Prop) (x : Q) := ∀ a y, ¬ R x a y

/-- Relative progress concerns whole configurations, including outstanding
    calls. Local readiness of settlements alone cannot establish it. -/
def Progress (start : Config X S) :=
  ∀ w x, Path (Step K D view) start w x → Stuck (Step K D view) x → Stuck K x.1

/-- Under progress, restrictions on scheduling preserve every property of
    terminal K states. For example, K may have a unique final observation. -/
theorem terminal (start : Config X S) (P : X → Prop)
    (good : ∀ w q, Path K start.1 w q → Stuck K q → P q)
    (progress : Progress K D view start)
    (w : List E) (x : Config X S) (h : Path (Step K D view) start w x)
    (last : Stuck (Step K D view) x) : P x.1 :=
  good w x.1 ((projection K D view start x w).mp h).1 (progress w x h last)

/-- A decreasing rank on K also bounds the length of every governed prefix.
    Retrying a disabled start must not count as a transition. -/
theorem bound (rank : X → Nat) (decreases : ∀ q e r, K q e r → rank r < rank q)
    (x y : Config X S) (w : List E) (h : Path (Step K D view) x w y) :
    w.length + rank y.1 ≤ rank x.1 := by
  induction w generalizing x with
  | nil => cases (show x = y from h); simp
  | cons e w ih =>
    obtain ⟨z, ⟨k, _⟩, tail⟩ := h
    have := decreases _ _ _ k
    have := ih z tail
    simp only [List.length_cons]
    omega

section Scheduling

/- A command selects work, while the environment selects a possible response.
   An absent successor cannot discharge an obligation vacuously. -/
variable {Q C : Type} (goal : Q → Prop) (next : Q → C → Q → Prop)

def Forces (x : Q) (c : C) (W : Q → Prop) :=
  (∃ y, next x c y) ∧ ∀ y, next x c y → W y

def Win : Nat → Q → Prop
  | 0, x => goal x
  | n+1, x => goal x ∨ ∃ c, Forces next x c (Win n)

/-- A fixed scheduler chooses one command at each remaining budget and state. -/
def Ensures (policy : Nat → Q → C) : Nat → Q → Prop
  | 0, x => goal x
  | n+1, x => goal x ∨ Forces next x (policy (n+1) x) (Ensures policy n)

/-- The same scheduler works from all winning configurations. -/
theorem scheduler [Nonempty C] :
    ∃ policy, ∀ n x, Win goal next n x ↔ Ensures goal next policy n x := by
  classical
  let pick := fun (n : Nat) (x : Q) =>
    if h : ∃ c, Forces next x c (Win goal next n)
    then Classical.choose h else Classical.choice (inferInstance : Nonempty C)
  let policy := fun (n : Nat) (x : Q) => pick (n - 1) x
  refine ⟨policy, ?_⟩
  intro n
  induction n with
  | zero => intro x; exact Iff.rfl
  | succ n ih =>
    intro x
    rw [Win, Ensures]
    apply or_congr Iff.rfl
    have same : Ensures goal next policy n = Win goal next n :=
      funext fun y => propext (ih y).symm
    rw [same]
    constructor
    · intro h
      simp only [policy, Nat.add_sub_cancel, pick, dif_pos h]
      exact Classical.choose_spec h
    · exact fun h => ⟨_, h⟩

end Scheduling

/-- Forward and backward simulation on the same labels. -/
def Matches {Q R L : Type} (left : Q → L → Q → Prop) (right : R → L → R → Prop)
    (rel : Q → R → Prop) :=
  ∀ x y, rel x y → ∀ e z, left x e z → ∃ t, right y e t ∧ rel z t

def Bisim {Q R L : Type} (left : Q → L → Q → Prop) (right : R → L → R → Prop)
    (rel : Q → R → Prop) :=
  Matches left right rel ∧ Matches right left (fun y x => rel x y)

variable {T : I → Type} (D' : ∀ i, T i → A i → T i → Prop)
variable (R : ∀ i, S i → T i → Prop)

def Lift (x : Config X S) (y : Config X T) := x.1 = y.1 ∧ ∀ i, R i (x.2 i) (y.2 i)

theorem lift_matches (h : ∀ i, Matches (D i) (D' i) (R i)) :
    Matches (Step K D view) (Step K D' view) (Lift R) := by
  intro x y related e z move
  have next : ∀ i, ∃ u, Tick (D' i) (y.2 i) (view i e) u ∧ R i (z.2 i) u := by
    intro i
    have hi := move.2 i
    cases hv : view i e with
    | none =>
      simp [Tick, hv] at hi
      rw [← hi]
      exact ⟨_, rfl, related.2 i⟩
    | some a =>
      simp [Tick, hv] at hi
      exact h i _ _ (related.2 i) a _ hi
  have k : K y.1 e z.1 := by rw [← related.1]; exact move.1
  exact ⟨(z.1, fun i => Classical.choose (next i)),
    ⟨k, fun i => (Classical.choose_spec (next i)).1⟩,
    rfl, fun i => (Classical.choose_spec (next i)).2⟩

/-- With fixed routing, replacing any instances by bisimilar ones preserves
    the global labelled transition system up to bisimulation. -/
theorem replacement (h : ∀ i, Bisim (D i) (D' i) (R i)) :
    Bisim (Step K D view) (Step K D' view) (Lift R) := by
  refine ⟨lift_matches K D view D' R (fun i => (h i).1), ?_⟩
  intro y x related e z move
  obtain ⟨t, step, rel⟩ := lift_matches K D' view D (fun i u v => R i v u)
    (fun i => (h i).2) y x ⟨related.1.symm, related.2⟩ e z move
  exact ⟨t, step, rel.1.symm, rel.2⟩

#print axioms projection
#print axioms pure_lift
#print axioms exchange
#print axioms invariance
#print axioms ready
#print axioms terminal
#print axioms bound
#print axioms scheduler
#print axioms replacement

end Protocol
