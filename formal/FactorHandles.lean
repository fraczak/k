/- The private handle code H and the append-only table shared by the
   input allocator and output resolver. Digits are 00 and 01, least
   significant first. The terminator 10 is the complete code for zero. -/
import Std

namespace FactorHandles

abbrev Bits := List Bool

def encode (i : Nat) : Bits :=
  if i = 0 then [true, false]
  else false :: decide (i % 2 = 1) :: encode (i / 2)
termination_by i
decreasing_by omega

def digit (b : Bool) := if b then 1 else 0

def decode : Bits → Option (Nat × Bits)
  | true :: false :: bs => some (0, bs)
  | false :: b :: bs => do
    let (i, rest) ← decode bs
    let n := 2 * i + digit b
    if n = 0 then none else some (n, rest)
  | _ => none

-- The suffix may contain the next handle or any other continuation.
theorem decode_encode (i : Nat) (rest : Bits) :
    decode (encode i ++ rest) = some (i, rest) := by
  induction i using Nat.strongRecOn with
  | ind i ih =>
    rw [encode]
    split
    · subst i
      rfl
    · rename_i nz
      have val : 2 * (i / 2) + digit (decide (i % 2 = 1)) = i := by
        simp [digit]
        split <;> omega
      simp [decode, ih (i / 2) (by omega), val, nz]
      omega

-- Completeness of the spelling check. This rules out a redundant high
-- zero digit, even when it occurs inside a longer code.
theorem canonical (bits : Bits) {i : Nat} {rest : Bits}
    (h : decode bits = some (i, rest)) : bits = encode i ++ rest := by
  induction bits using decode.induct generalizing i rest with
  | case1 bs =>
    simp [decode] at h
    obtain ⟨rfl, rfl⟩ := h
    rw [encode]
    rfl
  | case2 b bs ih =>
    cases rec : decode bs with
    | none => simp [decode, rec] at h
    | some p =>
      obtain ⟨j, tail⟩ := p
      simp [decode, rec] at h
      obtain ⟨nz, rfl, rfl⟩ := h
      have nonzero : 2 * j + digit b ≠ 0 := by omega
      rw [encode, if_neg nonzero, ih rec]
      have div : (2 * j + digit b) / 2 = j := by cases b <;> simp [digit] <;> omega
      have low : decide ((2 * j + digit b) % 2 = 1) = b := by
        cases b <;> simp [digit] <;> omega
      rw [div, low]
      rfl
  | case3 => simp [decode] at h

-- Entries may be single spans or entire maps of remainder fields.
structure Entry (A : Type) where
  role : Nat
  payload : A

def lookup {A : Type} (entries : List (Entry A)) (role : Nat) (bits : Bits) :
    Option (A × Bits) := do
  let (i, rest) ← decode bits
  let saved ← entries[i]?
  if saved.role = role then some (saved.payload, rest) else none

theorem reserve {A : Type} (earlier later : List (Entry A)) (saved : Entry A)
    (role : Nat) (rest : Bits) :
    lookup (earlier ++ [saved] ++ later) role (encode earlier.length ++ rest) =
      if saved.role = role then some (saved.payload, rest) else none := by
  simp [lookup, decode_encode, List.getElem?_append_right (Nat.le_refl earlier.length)]

structure Span where
  node : Nat
  start : Nat
  stop : Nat

def Span.read (s : Span) (wire : Bits) := (wire.drop s.start).take (s.stop - s.start)

-- The cursor is advanced by the number of advance letters between begin
-- and end. This covers the empty span and a saved tag including its ordinal.
theorem replay (before payload after : Bits) (node : Nat)
    (earlier later : List (Entry Span)) (role : Nat) (rest : Bits) :
    let span : Span := ⟨node, before.length, before.length + payload.length⟩
    let entries := earlier ++ [⟨role, span⟩] ++ later
    (lookup entries role (encode earlier.length ++ rest)).map
      (fun (s, tail) => (s.node, s.read (before ++ payload ++ after), tail)) =
      some (node, payload, rest) := by
  dsimp only
  rw [reserve]
  simp [Span.read, Nat.add_sub_cancel_left]

#print axioms decode_encode
#print axioms canonical
#print axioms reserve
#print axioms replay

end FactorHandles
