/- Pattern-directed generation of p and q. Labels are shared natural
   numbers, edges occur in wire order. A path is an ordinal followed by
   a mixed word. The binary rules implementing paths are checked separately. -/
import formal.FactorHandles

namespace Boundary
open FactorHandles

abbrev Edge := Nat × Nat
abbrev Edges := List Edge

inductive Node where
  | any
  | prod (ext : Bool) (edges : Edges)
  | sum (ext : Bool) (edges : Edges)

abbrev Graph := Nat → Node
structure Layout where
  src : Graph
  sig : Graph
  dst : Graph

def Node.usable : Node → Bool
  | .any | .prod true _ => false
  | _ => true

def child (es : Edges) (l : Nat) := (es.find? (fun e => e.1 == l)).map Prod.snd

-- Keeping just the listed labels in wire order must recover ds exactly.
def project (ss ds : Edges) : Edges :=
  ss.filterMap (fun e => (child ds e.1).map (fun j => (e.1, j)))

-- Pair adjacent alternatives at each level. The first argument bounds
-- the number of levels and makes the definition kernel-computable.
def levels : Nat → Nat → Nat
  | 0, _ => 0
  | fuel + 1, n => if n ≤ 1 then 0 else levels fuel ((n + 1) / 2) + 1

theorem levels_le (fuel n k : Nat) (h : n ≤ fuel) :
    levels fuel n ≤ k ↔ n ≤ 2 ^ k := by
  induction fuel generalizing n k with
  | zero =>
    have : n = 0 := by omega
    simp [levels, this]
  | succ fuel ih =>
    rw [levels]
    split
    · have pos : 0 < 2 ^ k := Nat.pow_pos (by decide)
      omega
    · cases k with
      | zero => simp; omega
      | succ k =>
        rw [Nat.succ_le_succ_iff, ih _ k (by omega), Nat.pow_succ]
        omega

def ordinal (i n : Nat) : Bits :=
  (List.range (levels n n)).reverse.map i.testBit

namespace C
-- k_get accumulates the high bit first. Width and arm index are both
-- checked against the model, including singleton and unused ordinals.
def number (b : Bits) := b.foldl (fun i d => 2*i + d.toNat) 0
def digits (v w : Nat) : Bits := (List.range w).reverse.map v.testBit
end C

theorem width (i n k : Nat) :
    (ordinal i n).length ≤ k ↔ n ≤ 2 ^ k := by
  simpa [ordinal] using levels_le n n k (Nat.le_refl _)

def tag (es : Edges) (l : Nat) (ext : Bool := false) :=
  ordinal (es.map Prod.fst |>.idxOf l) (es.length + ext.toNat)

def privateTag (es : Edges) := ordinal es.length (es.length + 1)

inductive Action where
  | advance
  | emit (bit : Bool)
  | beginSpan (role source : Nat)
  | endSpan
  | startRow (role : Nat)
  | closeRow (role : Nat)
  | field (label source : Nat)
  | endField (label : Nat)
  | copy (bit : Bool)
  | lookup (role dest : Nat)
  | endLookup
  | popen (role dest : Nat)
  | gap (label dest : Nat)
  | pclose (role : Nat)
  | endProd
  deriving DecidableEq

inductive Key where
  | scan (s : Nat)
  | input (s d : Nat)
  | output (d t : Nat)
  | handle
  | invalid
  deriving DecidableEq

inductive Atom where
  | say (a : Action)
  | call (k : Key)
  deriving DecidableEq

abbrev Word := List Atom
abbrev Path := Bits × Word

def say (as : List Action) : Word := as.map Atom.say
def ticks (bs : Bits) : List Action := List.replicate bs.length .advance
def emit (bs : Bits) := bs.map Action.emit
def copy (bs : Bits) := bs.map Action.copy

inductive InJob where
  | visit (s d : Nat)
  | extra (l s : Nat)
  | invalid

def inField (ext : Bool) (ds : Edges) (e : Edge) : InJob :=
  match child ds e.1 with
  | some d => .visit e.2 d
  | none => if ext then .extra e.1 e.2 else .invalid

def inWord : InJob → Word
  | .visit s d => [.call (.input s d)]
  | .extra l s => [.say (.field l s), .call (.scan s), .say (.endField l)]
  | .invalid => [.call .invalid]

inductive OutJob where
  | visit (d t : Nat)
  | gap (l t : Nat)
  | invalid

def outField (ext : Bool) (ds : Edges) (e : Edge) : OutJob :=
  match child ds e.1 with
  | some d => .visit d e.2
  | none => if ext then .gap e.1 e.2 else .invalid

def outWord : OutJob → Word
  | .visit d t => [.call (.output d t)]
  | .gap l t => [.say (.gap l t)]
  | .invalid => [.call .invalid]

def scanWord (ss : List Nat) : Word := ss.map (fun s => .call (.scan s))
def lookupWord (d t : Nat) : Word := [.say (.lookup d t), .call .handle, .say .endLookup]

def inputArm (s d : Nat) (ss ds : Edges) (ext : Bool) (e : Edge) : Path :=
  let b := tag ss e.1
  (b, match child ds e.1 with
    | some j => say (ticks b) ++ say (emit (tag ds e.1 ext)) ++ [.call (.input e.2 j)]
    | none => if ext then
        say (emit (privateTag ds)) ++ [.say (.beginSpan d s)] ++
        say (ticks b) ++ [.call (.scan e.2), .say .endSpan]
      else [.call .invalid])

def outputArm (ds ts : Edges) (ext : Bool) (e : Edge) : Path :=
  (tag ds e.1 ext, match child ts e.1 with
    | some j => say (emit (tag ts e.1)) ++ [.call (.output e.2 j)]
    | none => [.call .invalid])

def paths (L : Layout) : Key → List Path
  | .scan s =>
    match L.src s with
    | .prod false es => [([], scanWord (es.map Prod.snd))]
    | .sum _ es => es.map (fun e => (tag es e.1, say (ticks (tag es e.1)) ++ [.call (.scan e.2)]))
    | _ => []
  | .input s d =>
    match L.sig d, L.src s with
    | .any, _ => [([], [.say (.beginSpan d s), .call (.scan s), .say .endSpan])]
    | .prod ext ds, .prod false ss =>
      let body := (ss.map (inField ext ds)).flatMap inWord
      [([], if ext then [.say (.startRow d)] ++ body ++ [.say (.closeRow d)] else body)]
    | .sum ext ds, .sum _ ss => ss.map (inputArm s d ss ds ext)
    | _, _ => []
  | .handle => [
      ([false, false], [.say (.copy false), .say (.copy false), .call .handle]),
      ([false, true], [.say (.copy false), .say (.copy true), .call .handle]),
      ([true, false], [.say (.copy true), .say (.copy false)])]
  | .output d t =>
    match L.sig d, L.dst t with
    | .any, node => if node.usable then [([], lookupWord d t)] else []
    | .prod ext ds, .prod false ts =>
      let body := (ts.map (outField ext ds)).flatMap outWord
      [([], if ext then [.say (.popen d t)] ++ body ++
        [.say (.pclose d), .call .handle, .say .endProd] else body)]
    | .sum ext ds, .sum _ ts =>
      ds.map (outputArm ds ts ext) ++
        (if ext then [(privateTag ds, lookupWord d t)] else [])
    | _, _ => []
  | .invalid => []

-- A successful finite traversal of the generated equations. In particular,
-- no finite traversal uses an invalid key or a mandatory cycle.
inductive Play (L : Layout) : Word → Bits → List Action → Prop where
  | nil : Play L [] [] []
  | say : Play L xs b as → Play L (.say a :: xs) b (a :: as)
  | call : (code, body) ∈ paths L k → Play L body b as → Play L xs c os →
      Play L (.call k :: xs) (code ++ b ++ c) (as ++ os)

section
variable {L : Layout} {xs ys : Word} {b c : Bits} {as os : List Action}

theorem Play.append (h : Play L xs b as) (j : Play L ys c os) :
    Play L (xs ++ ys) (b ++ c) (as ++ os) := by
  induction h with
  | nil => exact j
  | say _ ih => exact .say ih
  | call p q _ _ ih =>
    simp only [List.cons_append, List.append_assoc]
    simpa only [List.append_assoc] using Play.call p q ih

theorem speak (as : List Action) : Play L (say as) [] as := by
  induction as with
  | nil => exact .nil
  | cons _ _ ih => exact .say ih

theorem invoke {code : Bits} {k : Key} (p : (code, xs) ∈ paths L k) (h : Play L xs b as) :
    Play L [.call k] (code ++ b) as := by
  simpa using Play.call p h .nil

-- An independently encoded list of wire values, with no action or span
-- information. Induction is on finite values even for recursive layouts.
end
inductive Payload (g : Graph) : List Nat → Bits → Prop where
  | nil : Payload g [] []
  | join : Payload g ss b → Payload g ts c → Payload g (ss ++ ts) (b ++ c)
  | prod : g s = .prod false es → Payload g (es.map Prod.snd) b → Payload g [s] b
  | sum : g s = .sum ext es → (l, j) ∈ es → Payload g [j] b →
      Payload g [s] (tag es l ++ b)

variable {L : Layout} {b : Bits}

theorem ticks_append (b c : Bits) : ticks (b ++ c) = ticks b ++ ticks c := by
  simp [ticks]

theorem scan {ss} (h : Payload L.src ss b) : Play L (scanWord ss) b (ticks b) := by
  induction h with
  | nil => exact .nil
  | join _ _ ih jh =>
    simpa only [scanWord, List.map_append, ticks_append] using ih.append jh
  | prod eq _ ih =>
    exact invoke (code := []) (by simp [paths, eq]) ih
  | @sum s ext es l j b eq mem _ ih =>
    rw [ticks_append]
    apply invoke (k := .scan s) _ ((speak (ticks (tag es l))).append ih)
    simp only [paths, eq]
    exact List.mem_map.mpr ⟨(l, j), mem, rfl⟩

theorem handle (L : Layout) (n : Nat) :
    Play L [.call .handle] (encode n) (copy (encode n)) := by
  induction n using Nat.strongRecOn with
  | ind i ih =>
    rw [encode]
    split
    · exact invoke (code := [true, false]) (by simp [paths]) (.say (.say .nil))
    · have h := ih (i / 2) (by omega)
      cases e : decide (i % 2 = 1) with
      | false => exact invoke (code := [false, false]) (by simp [paths]) (.say (.say h))
      | true => exact invoke (code := [false, true]) (by simp [paths]) (.say (.say h))

theorem lookupWord_ok (L : Layout) (d t i : Nat) :
    Play L (lookupWord d t) (encode i) (.lookup d t :: copy (encode i) ++ [.endLookup]) := by
  simpa [lookupWord] using (Play.say (a := .lookup d t) (handle L i)).append
    (Play.say (a := .endLookup) .nil)

end Boundary
