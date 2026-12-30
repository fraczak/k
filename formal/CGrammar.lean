/- Translation validation for the grouped KRule/KStep tables built in
   factorization/runtime/grammar.h. A call is a table index, not a claim
   by the producer about the meaning of the callee. -/
import formal.BoundaryInstance

namespace Boundary.C
open FactorHandles

inductive Step where
  | call (index : Nat)
  | emit (value width : Nat)
  | beginSpan (role source rewind : Nat)
  | finish
  | row
  | field (label source : Nat)
  | saveRow (role : Nat)
  | lookup (role target : Nat)
  | openRow
  | gap (label target : Nat)
  | fill (role : Nat)
  | reject
  deriving DecidableEq

structure Rule where
  key : Key
  width : Nat
  arms : List (List Step)

abbrev Code := List Rule

def keys (t : Code) := t.map Rule.key
def domain (t : Code) := keys t ++ [.handle, .invalid]
def known (t : Code) (k : Key) := decide (k ∈ domain t)

def letter (t : Code) (k : Key) : Step → Option Word
  | .call i => (keys t)[i]?.map fun child => [.call child]
  | .emit v w => if v < 2^w then some (say (emit (digits v w))) else none
  | .beginSpan d s 0 => some [.say (.beginSpan d s)]
  | .finish => some [.say .endSpan]
  | .row => match k with
    | .input _ d => some [.say (.startRow d)]
    | _ => none
  | .saveRow d => some [.say (.closeRow d)]
  | .lookup d dest => some (lookupWord d dest)
  | .openRow => match k with
    | .output d dest => some [.say (.popen d dest)]
    | _ => none
  | .gap l dest => some [.say (.gap l dest)]
  | .fill d => some [.say (.pclose d), .call .handle, .say .endProd]
  | .reject => some [.call .invalid]
  | _ => none

-- K_END is shared by fields and standalone spans. A field has exactly
-- one scan call between K_FIELD and K_END.
def letters (t : Code) (k : Key) : List Step → Option Word
  | [] => some []
  | .field l s :: .call i :: .finish :: more => do
    let child ← (keys t)[i]?
    return .say (.field l s) :: .call child :: .say (.endField l) :: (← letters t k more)
  | x :: more => do return (← letter t k x) ++ (← letters t k more)

-- On an unlisted tag the start offset includes the bits already read.
-- C may omit the emit entirely when the private ordinal has width zero.
def advanceAt (t : Code) (k : Key) (n : Nat) : List Step → Option Word
  | .beginSpan d s w :: more =>
    if w = n then do
      return .say (.beginSpan d s) :: (say (List.replicate n .advance) ++ (← letters t k more))
    else none
  | _ => none

def expand (t : Code) (k : Key) (w : Nat) (xs : List Step) : Option Word :=
  let normal := fun (_ : Unit) => do
    return say (List.replicate w .advance) ++ (← letters t k xs)
  match k with
  | .output .. => letters t k xs
  | .input .. =>
    match xs with
    | .emit v n :: .beginSpan d s (j+1) :: rest => do
        return (← letter t k (.emit v n)) ++
          (← advanceAt t k w (.beginSpan d s (j+1) :: rest))
    | .beginSpan _ _ (_+1) :: _ => advanceAt t k w xs
    | _ => normal ()
  | .scan _ => normal ()
  | _ => none

-- A fused handle read is observed as successive two-bit groups.
def lookupRule (t : Code) : Key → Option Rule
  | .handle | .invalid => none
  | k => t.find? (fun r => r.key == k)

def width (t : Code) (k : Key) : Nat :=
  if k = .handle then 2 else ((lookupRule t k).map Rule.width).getD 0

def arm (t : Code) (k : Key) (i : Nat) : Option Word :=
  if k = .handle then
    if i < 3 then some (say (copy (digits i 2)) ++ (if i < 2 then [.call .handle] else []))
    else none
  else do
    let r ← lookupRule t k
    expand t k r.width (← r.arms[i]?)

def count (t : Code) (k : Key) :=
  if k = .handle then 3 else ((lookupRule t k).map (fun r => r.arms.length)).getD 0

def realizes (t : Code) (k : Key) (b : Bits) (body : Word) :=
  b.length = width t k ∧ arm t k (number b) = some body

def pathCheck (t : Code) (k : Key) (p : Path) :=
  decide (p.1.length = width t k ∧ arm t k (number p.1) = some p.2) &&
    Rules.calls (known t) p.2

-- Check both directions. Every model path is present, and each C
-- alternative has a corresponding path. Calls cannot escape the table.
def valid (t : Code) (L : Layout) :=
  decide (keys t |>.Nodup) && !(keys t).contains .handle && !(keys t).contains .invalid &&
  (domain t).all fun k =>
    (paths L k).all (pathCheck t k) &&
    (List.range (count t k)).all fun i => (paths L k).any fun p => number p.1 == i

variable {t : Code} {L : Layout}

theorem covers {k code body} (ok : valid t L) (hk : known t k)
    (h : (code, body) ∈ paths L k) :
    realizes t k code body ∧ Rules.calls (known t) body := by
  have row := List.all_eq_true.mp (Bool.and_eq_true_iff.mp ok).2 k (of_decide_eq_true hk)
  have p := List.all_eq_true.mp (Bool.and_eq_true_iff.mp row).1 _ h
  simpa [pathCheck, realizes] using p

theorem arm_bound {k i xs} (h : arm t k i = some xs) : i < count t k := by
  unfold arm count at *
  split at h
  · rename_i eq
    split at h
    · simp [eq, *]
    · contradiction
  · rename_i ne
    simp only [if_neg ne]
    cases e : lookupRule t k with
    | none => simp [e] at h
    | some r =>
      cases f : r.arms[i]? with
      | none => simp [e, f] at h
      | some a => exact List.getElem?_eq_some_iff.mp f |>.choose

theorem number_inj {b c : Bits} (len : b.length = c.length)
    (eq : number b = number c) : b = c := by
  let f := fun (i : Nat) (d : Bool) => 2*i + d.toNat
  have aux (xs ys : Bits) (u v : Nat) (l : xs.length = ys.length)
      (e : xs.foldl f u = ys.foldl f v) : u = v ∧ xs = ys := by
    induction xs generalizing ys u v with
    | nil => cases ys <;> simp_all
    | cons a xs ih =>
      cases ys with
      | nil => simp at l
      | cons b ys =>
        have h := ih ys (f u a) (f v b) (by simpa using l) e
        obtain ⟨z, rfl⟩ := h
        cases a <;> cases b <;> simp [f] at z ⊢ <;> omega
  exact (aux b c 0 0 len eq).2

theorem exact_path {k code body} (ok : valid t L) (hk : known t k) :
    realizes t k code body ↔ (code, body) ∈ paths L k := by
  refine ⟨?_, fun h => (covers ok hk h).1⟩
  intro h
  have row := List.all_eq_true.mp (Bool.and_eq_true_iff.mp ok).2 k (of_decide_eq_true hk)
  have hit := List.all_eq_true.mp (Bool.and_eq_true_iff.mp row).2 _
    (List.mem_range.mpr (arm_bound h.2))
  obtain ⟨⟨b, xs⟩, mem, equal⟩ := List.any_eq_true.mp hit
  have match' := (covers ok hk mem).1
  have eq : b = code := number_inj (match'.1.trans h.1.symm) (eq_of_beq equal)
  subst b
  have bodies := Option.some.inj (match'.2.symm.trans h.2)
  exact bodies ▸ mem
end Boundary.C
