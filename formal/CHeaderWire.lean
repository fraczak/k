/- Bit-level specification for the pattern[] prefix in core.k. No
   byte padding or payload bits are included. Ordinals and constructor
   tags are most significant bit first, product fields in label order. -/
import formal.CHeader
import formal.FactorHandles

namespace Pattern.CBind.Header

abbrev Bits := List Bool

def digits (n width : Nat) : Bits := (List.range width).map n.testBit
def ordinal (n width : Nat) : Bits := (digits n width).reverse

-- The 11 fields of plane0[] sort as 0, 1, 10, 2, ..., 9.
def scalar (c : Char) : Bits :=
  let n := c.toNat
  let hi := n / 256
  let lo := digits n 8
  let common := fun t base width => ordinal 1 3 ++ ordinal t 3 ++ digits (hi-base) width ++ lo
  let privateUse := fun t base width => ordinal 2 3 ++ ordinal t 2 ++ digits (hi-base) width ++ lo
  if n < 128 then ordinal 0 3 ++ digits n 7
  else if n < 2048 then ordinal 3 3 ++ [0,1,10,2,3,4,5,6,7,8,9].map n.testBit
  else if hi < 16 then common 0 8 3
  else if hi < 128 then common 1 16 7
  else if hi < 208 then common 2 128 7
  else if hi < 224 then common 3 208 3
  else if hi < 240 then privateUse 0 224 4
  else if hi < 248 then privateUse 1 240 3
  else if hi = 248 then privateUse 2 248 0
  else if hi = 249 then common 4 249 0
  else if hi < 252 then common 5 250 1
  else if hi < 254 then common 6 252 1
  else if hi < 256 then common 7 254 1
  else
    let plane := n / 65536
    -- The fields are ordered lo, mid, plane.
    let bytes := digits n 16
    if plane = 1 then ordinal 4 3 ++ bytes else ordinal 5 3 ++ bytes ++
      (if plane < 4 then ordinal 0 2 ++ digits (plane-2) 1
       else if plane < 8 then ordinal 1 2 ++ digits (plane-4) 2
       else if plane < 16 then ordinal 2 2 ++ digits (plane-8) 3
       else ordinal 3 2)

-- bits[] is a recursive union with tags 0, 1, _. End immediately
-- after the highest set bit, including the empty representation of zero.
def writeTarget : Nat → Nat → Bits
  | 0, _ | _, 0 => [true,false]
  | fuel+1, n+1 => false :: decide ((n+1) % 2 = 1) :: writeTarget fuel ((n+1)/2)

def target (n : Nat) := writeTarget n n

-- Share the mathematical code with the handle writer. The bounded
-- recursion above also reduces inside the kernel for concrete rows.
theorem target_eq (n : Nat) : target n = FactorHandles.encode n := by
  suffices ∀ fuel, n ≤ fuel → writeTarget fuel n = FactorHandles.encode n from this n (by omega)
  induction n using Nat.strongRecOn with
  | ind n ih =>
    intro fuel h
    rw [FactorHandles.encode]
    cases n with
    | zero => cases fuel <;> rfl
    | succ n =>
      cases fuel with
      | zero => omega
      | succ fuel =>
        rw [if_neg (by omega),writeTarget,ih _ (by omega) fuel (by omega)]

def sequence {α : Type} (emit : α → Bits) (xs : List α) : Bits :=
  xs.flatMap (fun x => false :: emit x) ++ [true]

def encode (rs : List Pattern.Row) : Bits :=
  sequence (fun r => ordinal (tag r.1) 3 ++
    if r.1 = .any then [] else
      sequence (fun e => sequence scalar e.1.toList ++ target e.2) r.2) rs

theorem bit_header {n m k : Nat} {src : Table n} {g : Table m} {w : Table k}
    {alphabet : List String} {p : Fin n → Fin m} {jobs : Jobs (Fin n)} {root : Fin n}
    {start : Fin k} {f : Fin m → Option (Fin k)} {pick : Fin k → Fin m} {fuel : Nat}
    (sol : Principal (graph src) jobs (graph g) p)
    (a : alphabetOK src alphabet) (ok : valid g w alphabet (p root) start f pick fuel)
    {bits : Bits} (same : encode (rows w) = bits) :
    (Pattern.bind (enumerate src) (covers a) jobs root).map encode = some bits := by
  rw [header_eq sol a ok]
  exact congrArg some same

#print axioms bit_header
end Pattern.CBind.Header
