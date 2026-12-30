/- Arithmetic and state changes at the C action boundary. Offsets count
   bits. The handle reader rejects out-of-range numbers and redundant
   high zeroes. These are pure loop models, without memory operations. -/
import formal.CMachine

namespace Boundary.C
open FactorHandles

-- K_BEGIN follows the tag read. K_END takes its stop from the live
-- cursor. In the meantime the scan cannot observe the pending slot.
theorem rewind (tag payload : Bits) (x : Alloc) (d s : Nat) :
    (Action.beginSpan d s :: (ticks tag ++ ticks payload ++ [.endSpan])).foldl allocate x =
    let cursor := x.pos + tag.length
    let stop := cursor + payload.length
    { x with pos := stop, mark := none, bits := x.bits ++ encode x.entries.length,
             entries := x.entries ++ [⟨d, .single ⟨s, cursor - tag.length, stop⟩⟩] } := by
  simp only [List.foldl_cons, List.foldl_append, advance_cursor, List.foldl_nil]
  simp [allocate]

-- K_FILL checks each label against the saved row in order.
theorem fill_slot {fs : Fields} {gaps : List Nat} {i l : Nat} {x : Span}
    (unique : (fs.map Prod.fst).Nodup) (order : gaps = fs.map Prod.fst)
    (slot : fs[i]? = some (l,x)) :
    gaps.length = fs.length ∧ gaps[i]? = some l ∧ getField fs l = some x := by
  exact ⟨by simp [order], by simp [order, slot], contains_self unique _ _ (List.mem_of_getElem? slot)⟩

-- k_nat(r,1) on the bit view of r. A truncated pair or 11 fails.
def readLoop : Bits → Nat → Nat → Bool → Option (Nat × Bits)
  | true :: false :: bs, _, acc, last => if last then some (acc, bs) else none
  | false :: b :: bs, shift, acc, _ =>
    if b && shift >= 31 then none
    else readLoop bs (shift+1) (if b then acc ||| (1 <<< shift) else acc) b
  | _, _, _, _ => none

def checked (shift acc : Nat) (last : Bool) (p : Option (Nat × Bits)) := do
  let (i, rest) ← p
  let value := acc + 2^shift * i
  if (i ≠ 0 ∨ last = true) ∧ value < 2^31 then some (value,rest) else none

theorem read_inv (bits : Bits) (shift acc : Nat) (last : Bool)
    (low : acc < 2^shift) (fits : acc < 2^31) :
    readLoop bits shift acc last = checked shift acc last (decode bits) := by
  induction bits using decode.induct generalizing shift acc last with
  | case1 bs => cases last <;> simp [readLoop, checked, decode, fits]
  | case2 b bs ih =>
    have grow : 2^(shift+1) = 2^shift*2 := Nat.pow_succ ..
    cases b with
    | false =>
      rw [readLoop, if_neg (by simp)]
      simp only [Bool.false_eq_true, ↓reduceIte]
      rw [ih (shift+1) acc false (by omega) fits]
      cases e : decode bs with
      | none => simp [decode, e, checked]
      | some p =>
        obtain ⟨i,rest⟩ := p
        by_cases z : i = 0
        · simp [decode, e, checked, digit, z]
        have ne : 2*i ≠ 0 := by omega
        simp [decode, e, checked, digit, ne, z, Nat.pow_succ, Nat.mul_assoc]
    | true =>
      have bit : acc ||| (1 <<< shift) = acc + 2^shift := by
        simpa [Nat.one_shiftLeft, Nat.add_comm, Nat.or_comm] using (Nat.two_pow_add_eq_or_of_lt low 1).symm
      rw [readLoop]
      by_cases over : shift ≥ 31
      · rw [if_pos (by simp [over])]
        cases e : decode bs with
        | none => simp [decode, e, checked]
        | some p =>
          obtain ⟨i,rest⟩ := p
          have large : 2^31 ≤ 2^shift := Nat.pow_le_pow_right (by decide) over
          have fail : ¬ acc + 2^shift*(2*i+1) < 2^31 := by rw [Nat.mul_add, Nat.mul_one]; omega
          simp [decode, e, checked, digit, fail]
      rw [if_neg (by simp [over]), if_pos rfl, bit]
      have room : 2^(shift+1) ≤ 2^31 := Nat.pow_le_pow_right (by decide) (by omega)
      rw [ih (shift+1) _ true (by omega) (by omega)]
      cases e : decode bs with
      | none => simp [decode, e, checked]
      | some p =>
        obtain ⟨i,rest⟩ := p
        have eq : acc + 2^shift * (2*i+1) = acc + 2^shift + 2^(shift+1)*i := by
          rw [Nat.mul_add, Nat.mul_one, grow, Nat.mul_assoc]
          omega
        simp [decode, e, checked, digit, eq]
  | case3 bs => simp_all [readLoop, decode, checked]

theorem read_handle_ok (bits : Bits) :
    readLoop bits 0 0 true = (decode bits).filter (fun p => decide (p.1 < 2^31)) := by
  rw [read_inv _ _ _ _ (by decide) (by decide)]
  cases e : decode bits with
  | none => rfl
  | some p => cases p; simp [checked, Option.filter]

#print axioms read_handle_ok
#print axioms rewind
#print axioms fill_slot
end Boundary.C
