/- Simple grammar compilation. Source semantics is a derivation on mixed
   words. The target is an indexed stack machine with a cursor and an
   arbitrary action handler. No assumption of successful parsing. -/
import Std

namespace SimpleGrammar

inductive Sym where
  | letter (a : Nat)
  | word (w : Nat)
  | read (r : Nat)
  deriving DecidableEq

abbrev Body := List Sym
abbrev Branch := Bool → Option Body
inductive Rule where
  | dead (reason : Nat)
  | choice (arms : Branch)

structure Grammar where
  start : Body
  word : Nat → Body
  rule : Nat → Rule

-- Letter numbers name the complete actions in the host table. Error 0
-- denotes truncation and 1 an absent production. Others name dead rules.
structure Result where
  used : Nat
  error : Option Nat
  output : List Nat

def Result.emit (a : Nat) (r : Result) := { r with output := a :: r.output }
def Result.advance (r : Result) := { r with used := 1 + r.used }

-- The final index counts rewrites, including the terminal observation.
-- A missing arm consumes its bit. A dead rule fails before fetching a bit.
inductive Derives (g : Grammar) : Body → List Bool → Result → Nat → Prop where
  | empty : Derives g [] bs ⟨0, none, []⟩ 1
  | emit : Derives g tail bs r n →
      Derives g (.letter a :: tail) bs (r.emit a) (n + 1)
  | expand : Derives g (g.word w ++ tail) bs r n →
      Derives g (.word w :: tail) bs r (n + 1)
  | dead : g.rule i = .dead e →
      Derives g (.read i :: tail) bs ⟨0, some e, []⟩ 1
  | truncated : g.rule i = .choice arms →
      Derives g (.read i :: tail) [] ⟨0, some 0, []⟩ 1
  | missing : g.rule i = .choice arms → arms b = none →
      Derives g (.read i :: tail) (b :: bs) ⟨1, some 1, []⟩ 1
  | select : g.rule i = .choice arms → arms b = some body →
      Derives g (body ++ tail) bs r n →
      Derives g (.read i :: tail) (b :: bs) r.advance (n + 1)

-- Each shared word receives the total cost of its unguarded body in
-- topological order. Recursion through reads contributes only the read.
def cost (rank : Nat → Nat) : Body → Nat
  | [] => 0
  | .word w :: tail => rank w + 1 + cost rank tail
  | _ :: tail => 1 + cost rank tail

theorem cost_append (rank : Nat → Nat) (xs ys : Body) :
    cost rank (xs ++ ys) = cost rank xs + cost rank ys := by
  induction xs with
  | nil => simp [cost]
  | cons s _ ih => cases s <;> simp [cost, ih, Nat.add_assoc]

structure Bound (g : Grammar) where
  rank : Nat → Nat
  maxArm : Nat
  word : ∀ i, cost rank (g.word i) ≤ rank i
  arm : ∀ i arms b body, g.rule i = .choice arms → arms b = some body →
    cost rank body ≤ maxArm

variable {g : Grammar}

def Bound.budget (d : Bound g) (xs : Body) (bs : List Bool) :=
  cost d.rank xs + bs.length * d.maxArm + 1

theorem total (d : Bound g) (xs : Body) (bs : List Bool) :
    ∃ r n, Derives g xs bs r n ∧ n ≤ d.budget xs bs := by
  suffices ∀ fuel, d.budget xs bs ≤ fuel →
      ∃ r n, Derives g xs bs r n ∧ n ≤ fuel from this _ (Nat.le_refl _)
  intro fuel
  induction fuel generalizing xs bs with
  | zero => simp [Bound.budget]
  | succ fuel ih =>
    intro h
    cases xs with
    | nil => exact ⟨_, _, .empty, by omega⟩
    | cons s tail =>
      cases s with
      | letter a =>
        obtain ⟨r, n, hr, hn⟩ := ih tail bs (by
          simp only [Bound.budget, cost] at h ⊢
          omega)
        exact ⟨_, _, .emit hr, by omega⟩
      | word w =>
        obtain ⟨r, n, hr, hn⟩ := ih (g.word w ++ tail) bs (by
          have := d.word w
          simp only [Bound.budget, cost, cost_append] at h ⊢
          omega)
        exact ⟨_, _, .expand hr, by omega⟩
      | read i =>
        cases hrule : g.rule i with
        | dead e => exact ⟨_, _, .dead hrule, by omega⟩
        | choice arms =>
          cases bs with
          | nil => exact ⟨_, _, .truncated hrule, by omega⟩
          | cons b bs =>
            cases hbody : arms b with
            | none => exact ⟨_, _, .missing hrule hbody, by omega⟩
            | some body =>
              obtain ⟨r, n, hr, hn⟩ := ih (body ++ tail) bs (by
                have := d.arm _ _ _ _ hrule hbody
                simp only [Bound.budget, cost, cost_append, List.length_cons, Nat.succ_mul] at h ⊢
                omega)
              exact ⟨_, _, .select hrule hbody hr, by omega⟩

-- Abstract numbering of the three disjoint families of instruction
-- addresses. Unused indices may be extended with fresh addresses.
structure Numbering where
  addr : Sym → Nat
  label : Nat → Sym
  roundtrip : ∀ s, label (addr s) = s

inductive Instruction where
  | emit (a : Nat)
  | push (rev : List Nat)
  | reject (e : Nat)
  | read (zero one : Option (List Nat))
  deriving DecidableEq

def block (m : Numbering) (body : Body) := (body.map m.addr).reverse

def compile (g : Grammar) (m : Numbering) (pc : Nat) : Instruction :=
  match m.label pc with
  | .letter a => .emit a
  | .word i => .push (block m (g.word i))
  | .read i =>
    match g.rule i with
    | .dead e => .reject e
    | .choice arms => .read ((arms false).map (block m)) ((arms true).map (block m))

theorem block_cons (m : Numbering) (s : Sym) (xs : Body) :
    block m (s :: xs) = block m xs ++ [m.addr s] := by simp [block]

theorem block_append (m : Numbering) (xs ys : Body) :
    block m (xs ++ ys) = block m ys ++ block m xs := by simp [block]

structure Tape where
  size : Nat
  bit : Nat → Bool

def Tape.unread (t : Tape) (i : Nat) := (List.range' i (t.size - i)).map t.bit

theorem Tape.at_end {t : Tape} {i : Nat} (h : t.unread i = []) : ¬ i < t.size := by
  have := congrArg List.length h
  simp [Tape.unread] at this
  omega

theorem Tape.next {t : Tape} {i : Nat} {b : Bool} {bs : List Bool}
    (h : t.unread i = b :: bs) : i < t.size ∧ t.bit i = b ∧ t.unread (i + 1) = bs := by
  have len := congrArg List.length h
  simp [Tape.unread] at len
  have lt : i < t.size := by omega
  have e : t.size - i = t.size - (i + 1) + 1 := by omega
  rw [Tape.unread, e, List.range'_succ, List.map_cons, List.cons.injEq] at h
  exact ⟨lt, h⟩

variable {S : Type}

-- The top is the last address, just as in k_simple. Fuel is only a
-- mathematical upper bound on loop iterations. The C loop has no quota.
def run (code : Nat → Instruction) (t : Tape) (act : S → Nat → S) :
    Nat → List Nat → Nat → S → Option (Nat × Option Nat × S)
  | 0, _, _, _ => none
  | fuel + 1, stack, pos, state =>
    match stack.getLast? with
    | none => some (pos, none, state)
    | some pc =>
      let rest := stack.dropLast
      match code pc with
      | .emit a => run code t act fuel rest pos (act state a)
      | .push body => run code t act fuel (rest ++ body) pos state
      | .reject e => some (pos, some e, state)
      | .read zero one =>
        if pos < t.size then
          match (if t.bit pos then one else zero) with
          | none => some (pos + 1, some 1, state)
          | some body => run code t act fuel (rest ++ body) (pos + 1) state
        else some (pos, some 0, state)

-- All action handlers are quantified over, including logging the complete
-- trace and a state that remembers the first host error.
theorem correct (m : Numbering) (t : Tape) (act : S → Nat → S)
    {xs bs r n} (h : Derives g xs bs r n) {pos fuel : Nat}
    (bits : t.unread pos = bs) (enough : n ≤ fuel) (state : S) :
    run (compile g m) t act fuel (block m xs) pos state =
      some (pos + r.used, r.error, r.output.foldl act state) := by
  induction h generalizing pos fuel state with
  | empty =>
    cases fuel with
    | zero => omega
    | succ k => simp [run, block]
  | emit _ ih =>
    cases fuel with
    | zero => omega
    | succ k =>
      simp only [run, block_cons, List.getLast?_concat, List.dropLast_concat,
        compile, m.roundtrip, Result.emit, List.foldl_cons]
      exact ih bits (by omega) _
  | expand _ ih =>
    cases fuel with
    | zero => omega
    | succ k =>
      simp only [run, block_cons, List.getLast?_concat, List.dropLast_concat,
        compile, m.roundtrip, ← block_append]
      exact ih bits (by omega) _
  | dead rule =>
    cases fuel with
    | zero => omega
    | succ k => simp [run, block_cons, compile, m.roundtrip, rule]
  | truncated rule =>
    cases fuel with
    | zero => omega
    | succ k => simp [run, block_cons, compile, m.roundtrip, rule, Tape.at_end bits]
  | @missing i arms b tail bs rule absent =>
    obtain ⟨lt, bit, _⟩ := Tape.next bits
    cases fuel with
    | zero => omega
    | succ k => cases b <;> simp [run, block_cons, compile, m.roundtrip, rule, lt, bit, absent]
  | @select i arms b body tail bs r n rule arm _ ih =>
    obtain ⟨lt, bit, rest⟩ := Tape.next bits
    cases fuel with
    | zero => omega
    | succ k =>
      cases b <;>
        simp [run, block_cons, compile, m.roundtrip, rule, lt, bit, arm,
          ← block_append, Result.advance, ← Nat.add_assoc] <;>
        exact ih (fuel := k) rest (by omega) _

#print axioms total
#print axioms correct

end SimpleGrammar
