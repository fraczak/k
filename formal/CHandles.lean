/- The control skeleton extracted from the two C loops calls k_get and
   k_put on pairs. A failed read or a set bad flag denotes rejection.
   Integer expressions use natural numbers on the non-overflowing domain. -/
import formal.CActions

namespace Boundary.C
open FactorHandles

inductive Result where
  | fail
  | done (value : Nat)
  | next (acc shift last : Nat)

abbrev ReadStep := Nat → Nat → Nat → Nat → Result
abbrev WriteStep := Nat → Bits × Option Nat

def readPairs (step : ReadStep) : Bits → Nat → Nat → Nat → Option (Nat × Bits)
  | a :: b :: bs, shift, acc, last =>
    match step (number [a,b]) shift acc last with
    | .fail => none
    | .done v => some (v, bs)
    | .next n k d => readPairs step bs k n d
  | _, _, _, _ => none

def readSpec (d shift acc last : Nat) : Result :=
  if d = 2 then
    if last = 0 then .fail else .done acc
  else if d > 1 ∨ (d ≠ 0 ∧ shift ≥ 31) then .fail
  else .next (if d = 0 then acc else acc ||| (1 <<< shift)) (shift+1) d

theorem read_pairs (step : ReadStep) (ok : step = readSpec) (b : Bits) (k n : Nat) (last : Bool) :
    readPairs step b k n last.toNat = readLoop b k n last := by
  subst step
  induction b using decode.induct generalizing k n last with
  | case1 bs => cases last <;> rfl
  | case3 bs =>
    simp_all [readLoop, readPairs]
    cases bs with
    | nil => rfl
    | cons a bs => cases bs with
      | nil => rfl
      | cons b bs => cases a <;> cases b <;> simp_all [readPairs, readSpec, number]
  | case2 y bs ih =>
    cases y <;> cases last <;> by_cases h : 31 ≤ k <;>
      simp [readPairs, readSpec, number, readLoop, h] <;>
      first | exact ih _ _ false | exact ih _ _ true

-- All nonzero digits have an in-range shift. The accumulated result
-- fits, and its set bits stay below the next shift.
theorem next_fits {d k acc last n shift bit}
    (low : acc < 2^k) (fit : acc < 2^31)
    (step : readSpec d k acc last = .next n shift bit) :
    n < 2^shift ∧ n < 2^31 ∧ (d ≠ 0 → k < 31) := by
  unfold readSpec at step
  split at step
  · split at step <;> contradiction
  split at step
  · contradiction
  rename_i guard
  cases step
  rw [Nat.pow_succ]
  split
  · omega
  · have bit : acc ||| (1 <<< k) = acc + 2^k := by
      simpa [Nat.one_shiftLeft, Nat.add_comm, Nat.or_comm] using
        (Nat.two_pow_add_eq_or_of_lt low 1).symm
    have room : 2^(k+1) ≤ 2^31 := Nat.pow_le_pow_right (by decide) (by omega)
    rw [Nat.pow_succ] at room
    omega

def writePairs (step : WriteStep) : Nat → Nat → Bits
  | 0, _ => []
  | fuel+1, n =>
    match step n with
    | (b, none) => b
    | (b, some m) => b ++ writePairs step fuel m

-- The 31-bit restriction cannot change a successful table lookup.
def load (step : ReadStep) (E : Table) (role : Nat) (bs : Bits) :
    Option (Saved × Bits) := do
  let (i, rest) ← readPairs step bs 0 0 1
  let e ← E[i]?
  if e.role = role then some (e.payload, rest) else none

theorem load_ok (step : ReadStep) (ok : step = readSpec) (E : Table)
    (size : E.length ≤ 2^31) (role : Nat) (bs : Bits) :
    load step E role bs = lookup E role bs := by
  unfold load lookup
  have read := (read_pairs step ok bs 0 0 true).trans (read_handle_ok bs)
  simp only [Bool.toNat_true] at read
  rw [read]
  cases decode bs with
  | none => rfl
  | some p =>
    obtain ⟨i, rest⟩ := p
    by_cases low : i < 2^31
    · simp [Option.filter, low]
    · simp [Option.filter, low, List.getElem?_eq_none (show E.length ≤ i by omega)]

def writeSpec (n : Nat) : Bits × Option Nat :=
  if n = 0 then ([true,false], none)
  else ([false, decide (n % 2 = 1)], some (n / 2))

theorem write_pairs (step : WriteStep) (ok : step = writeSpec) (n fuel : Nat) (h : n < fuel) :
    writePairs step fuel n = encode n := by
  subst step
  induction fuel generalizing n with
  | zero => omega
  | succ m ih =>
    rw [writePairs, writeSpec, encode]
    by_cases z : n = 0
    · simp [z]
    · simp [z, ih (n/2) (by omega)]

theorem write_digit (n : Nat) :
    digits (n &&& 1) 2 = [false, decide (n % 2 = 1)] := by
  rw [Nat.and_one_is_mod]
  have h : n % 2 = 0 ∨ n % 2 = 1 := by omega
  rcases h with h|h <;> rw [h] <;> decide

def allocLoop (x : Alloc) (a : Action) : Alloc :=
  match a with
  | .beginSpan d s =>
    { x with mark := some ⟨s, x.pos, d⟩,
             bits := x.bits ++ writePairs writeSpec (x.entries.length+1) x.entries.length }
  | .closeRow d =>
    { x with fields := x.stack.headD [], stack := x.stack.tail,
             entries := x.entries ++ [⟨d, .row x.fields⟩],
             bits := x.bits ++ writePairs writeSpec (x.entries.length+1) x.entries.length }
  | _ => allocate x a

theorem allocLoop_eq : allocLoop = allocate := by
  funext x a
  cases a <;> first | rfl | simp [allocLoop, allocate, write_pairs _ rfl _ _ (Nat.lt_succ_self _)]

#print axioms allocLoop_eq
#print axioms load_ok
#print axioms next_fits
end Boundary.C
