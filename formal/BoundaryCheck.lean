/- Connect the pattern equations to finite binary grammars. The validator
   follows every ordinal in the actual decision tree. At a leaf it checks
   actions (including their parameters) and recursive calls. -/
import formal.BoundaryOutput
import formal.SimpleImage

namespace Boundary
open SimpleGrammar FactorHandles

structure Rules where
  g : Grammar
  keys : List Key
  letters : List Action
  dead : List Key

namespace Rules

def id (R : Rules) (k : Key) : Nat := R.keys.idxOf k
def body (R : Rules) (k : Key) := R.g.word (R.id k)
def action (R : Rules) (i : Nat) := R.letters[i]?.getD .advance

-- The generator eliminates empty abbreviations in concatenations. An
-- omitted call must have a literal empty definition in the actual table.
def tailFor (R : Rules) (k : Key) (xs : Body) : Option Body :=
  if xs.head? = some (.word (R.id k)) then some xs.tail
  else if R.body k = [] then some xs else none

def matchesWord (R : Rules) : Word → Body → Bool
  | [], ys => ys.isEmpty
  | .say a :: xs, .letter i :: ys => decide (R.letters[i]? = some a) && R.matchesWord xs ys
  | .say _ :: _, _ => false
  | .call k :: xs, ys => (R.tailFor k ys).any (R.matchesWord xs)

def peel (g : Grammar) : Bits → Body → Option Body
  | [], ys => some ys
  | b :: bs, [.read i] =>
    match g.rule i with
    | .dead _ => none
    | .choice arms => (arms b).bind (peel g bs)
  | _ :: _, _ => none

def calls (p : Key → Bool) : Word → Bool
  | [] => true
  | .say _ :: xs => calls p xs
  | .call k :: xs => p k && calls p xs

def domain (R : Rules) := R.keys ++ [.invalid]
def known (R : Rules) (k : Key) := decide (k ∈ R.domain)
def live (R : Rules) (k : Key) := decide (k ≠ .invalid ∧ k ∉ R.dead)

-- A claim that a word is dead is checked, too. Every production of a
-- dead key must contain a dead call. No finite derivation can use it.
def valid (R : Rules) (L : Layout) : Bool :=
  R.domain.all fun k => (paths L k).all fun (code, xs) =>
    calls R.known xs && (!calls R.live xs ||
      (R.live k && (peel R.g code (R.body k)).any (R.matchesWord xs)))

def entry (R : Rules) (k : Key) : Bool :=
  R.known k && decide (R.g.start = [.word (R.id k)])

-- Successful reads, with action numbers interpreted in the actual alphabet.
inductive Reads (R : Rules) : Body → Bits → List Action → Prop where
  | nil : Reads R [] [] []
  | letter : Reads R xs b as → Reads R (.letter i :: xs) b (R.action i :: as)
  | word : Reads R (R.g.word i) b as → Reads R xs c os →
      Reads R (.word i :: xs) (b ++ c) (as ++ os)
  | read : R.g.rule i = .choice arms → arms b = some rhs → Reads R rhs bs as →
      Reads R [.read i] (b :: bs) as

variable {R : Rules} {L : Layout}

theorem peel_ok {code ys leaf b as}
    (h : peel R.g code ys = some leaf) (p : Reads R leaf b as) :
    Reads R ys (code ++ b) as := by
  induction code generalizing ys with
  | nil =>
    simp [peel] at h
    exact h.symm ▸ p
  | cons x xs ih =>
    cases ys with
    | nil => simp [peel] at h
    | cons s ss =>
      cases s <;> cases ss <;> try simp [peel] at h
      rename_i i
      cases rule : R.g.rule i with
      | dead e => simp [rule] at h
      | choice arms =>
        cases branch : arms x with
        | none => simp [rule, branch] at h
        | some rhs =>
          simp [rule, branch] at h
          exact .read rule branch (ih h)

theorem call_ok {k ys tail b as c os}
    (h : R.tailFor k ys = some tail) (a : Reads R (R.body k) b as)
    (z : Reads R tail c os) : Reads R ys (b ++ c) (as ++ os) := by
  unfold tailFor at h
  split at h
  · rename_i head
    cases ys with
    | nil => simp at head
    | cons s ss =>
      simp at h head
      subst s ss
      exact .word a z
  · split at h
    · rename_i empty
      rw [empty] at a
      cases a
      simp at h
      subst tail
      exact z
    · contradiction

theorem any_true {α : Type} {o : Option α} {f : α → Bool} :
    o.any f = true ↔ ∃ x, o = some x ∧ f x = true := by
  cases o <;> simp

theorem realize {xs b as} (validity : R.valid L) (p : Play L xs b as)
    (dom : calls R.known xs) :
    calls R.live xs ∧ ∀ ys, R.matchesWord xs ys → Reads R ys b as := by
  induction p with
  | nil =>
    refine ⟨rfl, ?_⟩
    intro ys m
    simp [matchesWord] at m
    subst ys
    exact .nil
  | @say xs b as a _ ih =>
    obtain ⟨live, step⟩ := ih dom
    refine ⟨live, ?_⟩
    intro ys m
    cases ys with
    | nil => simp [matchesWord] at m
    | cons y ys =>
      cases y <;> simp [matchesWord] at m
      rename_i i
      have e : R.action i = a := by simp [action, m.1]
      rw [← e]
      exact .letter (step ys m.2)
  | @call k code body b as xs c os path _ _ inner rest =>
    simp only [calls, Bool.and_eq_true] at dom
    have hk : k ∈ R.domain := of_decide_eq_true dom.1
    have ok := List.all_eq_true.mp (List.all_eq_true.mp validity k hk) _ path
    simp only [Bool.and_eq_true] at ok
    obtain ⟨alive, child⟩ := inner ok.1
    obtain ⟨more, continueRest⟩ := rest dom.2
    simp only [alive, Bool.not_true, Bool.false_or, Bool.and_eq_true, any_true] at ok
    obtain ⟨_, good, leaf, peels, matched⟩ := ok
    refine ⟨by simp [calls, good, more], ?_⟩
    intro ys m
    simp only [matchesWord, any_true] at m
    obtain ⟨tail, t, mt⟩ := m
    exact call_ok t (peel_ok peels (child leaf matched)) (continueRest tail mt)

-- A successful word may be followed by any continuation on any suffix.
theorem Reads.follow {xs b as} (p : Reads R xs b as) {tail bs r n}
    (d : Derives R.g tail bs r n) :
    ∃ ids steps, ids.map R.action = as ∧
      Derives R.g (xs ++ tail) (b ++ bs) ⟨b.length + r.used, r.error, ids ++ r.output⟩ steps := by
  induction p generalizing tail bs r n with
  | nil => exact ⟨[], n, rfl, by simpa using d⟩
  | @letter xs b as i _ ih =>
    obtain ⟨ids, steps, eq, h⟩ := ih d
    exact ⟨i :: ids, _, by simp [eq], .emit h⟩
  | @word i b as xs c os _ _ ih jh =>
    obtain ⟨js, _, ej, q⟩ := jh d
    obtain ⟨is, _, ei, p⟩ := ih q
    exact ⟨is ++ js, _, by simp [ei, ej], .expand (by simpa [Nat.add_assoc] using p)⟩
  | read rule arm _ ih =>
    obtain ⟨ids, steps, eq, p⟩ := ih d
    refine ⟨ids, steps + 1, eq, ?_⟩
    simpa [Result.advance, Nat.add_assoc, Nat.add_comm, Nat.add_left_comm] using
      Derives.select rule arm p

theorem derives {k b as} (validity : R.valid L) (start : R.entry k)
    (p : Play L [.call k] b as) (suffix : Bits) :
    ∃ ids n, ids.map R.action = as ∧
      Derives R.g R.g.start (b ++ suffix) ⟨b.length, none, ids⟩ n := by
  simp only [entry, Bool.and_eq_true, decide_eq_true_eq] at start
  have reads := (realize validity p (by simp [calls, start.1])).2 R.g.start
    (by simp [start.2, matchesWord, tailFor])
  simpa using reads.follow (Derives.empty (bs := suffix))

-- The complete chain, including numeric action names and reverse blocks.
variable {m : Numbering} {im : Image} {init : List Nat}

theorem machine {k b as} (validity : R.valid L) (start : R.entry k)
    (image : check R.g m im init) (p : Play L [.call k] b as)
    {t : Tape} {pos suffix} (bits : t.unread pos = b ++ suffix)
    {S : Type} (act : S → Action → S) (state : S) :
    ∃ n, ∀ fuel ≥ n, run (fetch im) t (fun x i => act x (R.action i)) fuel init pos state =
      some (pos + b.length, none, as.foldl act state) := by
  obtain ⟨ids, n, trace, h⟩ := derives validity start p suffix
  refine ⟨n, fun fuel enough => ?_⟩
  rw [← trace, List.foldl_map]
  exact execute image t pos _ state h bits enough

theorem input_correct {s d} (validity : R.valid L) (start : R.entry (.input s d))
    (image : check R.g m im init) {b pos u E}
    (pre : Pre L [.visit s d] b pos [] u E [])
    {t : Tape} {suffix} (bits : t.unread pos = b ++ suffix) :
    ∃ n, ∀ fuel ≥ n,
      run (fetch im) t (fun x i => allocate x (R.action i)) fuel init pos
        ⟨pos, [], [], [], [], none⟩ =
      some (pos + b.length, none, ⟨pos + b.length, E, u, [], [], none⟩) := by
  obtain ⟨as, play, host⟩ := preprocess pre
  have h := machine validity start image play bits allocate ⟨pos, [], [], [], [], none⟩
  simpa only [host [] [] [], List.nil_append] using h

theorem output_correct {d dest} (validity : R.valid L) (start : R.entry (.output d dest))
    (image : check R.g m im init) {E r b u}
    (post : Post L E r [.visit d dest] [] b u 0)
    {t : Tape} {pos suffix} (bits : t.unread pos = b ++ suffix) :
    ∃ frame n, frame.pending [] = some u ∧ frame.gaps = 0 ∧
      ∀ fuel ≥ n, run (fetch im) t (fun x i => resolve E r x (R.action i))
        fuel init pos (ready blank []) =
        some (pos + b.length, none, ready frame []) := by
  obtain ⟨as, play, host⟩ := postprocess post
  obtain ⟨g, eq, done, count⟩ := host blank [] [] rfl
  obtain ⟨n, h⟩ := machine validity start image play bits (resolve E r) (ready blank [])
  exact ⟨g, n, done, count, by rw [eq] at h; exact h⟩

#print axioms input_correct
#print axioms output_correct
end Rules
end Boundary
