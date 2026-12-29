/- Direct restoration versus q followed by interpretation of its letters. -/
import formal.BoundaryInput

namespace Boundary
open FactorHandles

-- The grammar does not inspect saved bits. Recode is the supplied
-- transport from a bounded source span to the target node.
abbrev Recode := Span → Nat → Option Bits

def getField (fs : Fields) (l : Nat) := (fs.find? (fun e => e.1 == l)).map Prod.snd

-- Direct restoration knows the row table at the start of its fields.
-- The closed wire, however, places that handle after the listed children.
-- Indices are jobs, current extra fields, closed bits, output bits, and
-- number of fields drawn from the current row.
inductive Post (L : Layout) (E : Table) (r : Recode) :
    List OutJob → Fields → Bits → Bits → Nat → Prop where
  | nil : Post L E r [] fs [] [] 0
  | join : Post L E r xs fs b u n → Post L E r ys fs c v m →
      Post L E r (xs ++ ys) fs (b ++ c) (u ++ v) (n + m)
  | gap : getField fs l = some x → r x t = some u →
      Post L E r [.gap l t] fs [] u 1
  | load : L.sig d = .any → (L.dst t).usable = true →
      E[i]? = some ⟨d, .single x⟩ → r x t = some u →
      Post L E r [.visit d t] fs (encode i) u 0
  | listed : L.sig d = .sum ext ds → L.dst t = .sum o ts →
      (l, j) ∈ ds → child ts l = some k → Post L E r [.visit j k] fs b u 0 →
      Post L E r [.visit d t] fs (tag ds l ext ++ b) (tag ts l ++ u) 0
  | hidden : L.sig d = .sum true ds → L.dst t = .sum o ts →
      E[i]? = some ⟨d, .single x⟩ → r x t = some u →
      Post L E r [.visit d t] fs (privateTag ds ++ encode i) u 0
  | prod : L.sig d = .prod false ds → L.dst t = .prod false ts → project ts ds = ds →
      Post L E r (ts.map (outField false ds)) fs b u 0 →
      Post L E r [.visit d t] fs b u 0
  | row : L.sig d = .prod true ds → L.dst t = .prod false ts → project ts ds = ds →
      E[i]? = some ⟨d, .row gs⟩ →
      Post L E r (ts.map (outField true ds)) gs b u gs.length →
      Post L E r [.visit d t] fs (b ++ encode i) u 0

-- A pending sequence denotes a function of its unresolved row. A gap
-- contributes one label-dependent write at its position in the sequence.
structure Frame where
  pending : Fields → Option Bits
  gaps : Nat

def blank : Frame := ⟨fun _ => some [], 0⟩

def Frame.put (f : Frame) (next : Fields → Option Bits) (n : Nat := 0) : Frame :=
  ⟨fun fs => do
    let left ← f.pending fs
    let right ← next fs
    return left ++ right, f.gaps + n⟩

structure Resolver where
  frame : Frame
  stack : List Frame
  request : Option (Nat × Nat)
  code : Bits

def ready (f : Frame) (stack : List Frame) : Resolver := ⟨f, stack, none, []⟩

def find (E : Table) (d : Nat) (code : Bits) : Option Saved := do
  let (saved, []) ← lookup E d code | none
  return saved

theorem find_ok {E : Table} {i d v} (h : E[i]? = some ⟨d, v⟩) :
    find E d (encode i) = some v := by
  have e := decode_encode i []
  simp only [List.append_nil] at e
  simp [find, lookup, e, h]

def resolve (E : Table) (r : Recode) (x : Resolver) : Action → Resolver
  | .emit b => { x with frame := x.frame.put (fun _ => some [b]) }
  | .lookup d t => { x with request := some (d,t), code := [] }
  | .copy b => { x with code := x.code ++ [b] }
  | .endLookup =>
    let value := do
      let (d,t) ← x.request
      let .single v ← find E d x.code | none
      r v t
    ready (x.frame.put (fun _ => value)) x.stack
  | .popen _ _ => ready blank (x.frame :: x.stack)
  | .gap l t => { x with frame := x.frame.put (fun fs => (getField fs l).bind (r · t)) 1 }
  | .pclose d => { x with request := some (d,0), code := [] }
  | .endProd =>
    let value := do
      let (d,_) ← x.request
      let .row fs ← find E d x.code | none
      if fs.length = x.frame.gaps then x.frame.pending fs else none
    ready ((x.stack.headD blank).put (fun _ => value)) x.stack.tail
  | _ => x

def Resolves (E : Table) (r : Recode) (as : List Action) (fs : Fields) (u : Bits) (n : Nat) :=
  ∀ f stack bits, f.pending fs = some bits →
    ∃ g, as.foldl (resolve E r) (ready f stack) = ready g stack ∧
      g.pending fs = some (bits ++ u) ∧ g.gaps = f.gaps + n

variable {E : Table} {r : Recode} {fs : Fields} {as os : List Action} {u v : Bits} {n m : Nat}

theorem Resolves.append (h : Resolves E r as fs u n) (j : Resolves E r os fs v m) :
    Resolves E r (as ++ os) fs (u ++ v) (n + m) := by
  intro f stack bits start
  obtain ⟨g, eg, pg, ng⟩ := h f stack bits start
  obtain ⟨k, ek, pk, nk⟩ := j g stack _ pg
  exact ⟨k, by rw [List.foldl_append, eg, ek], by simpa using pk, by omega⟩

theorem resolve_emit (b : Bits) : Resolves E r (emit b) fs b 0 := by
  induction b with
  | nil =>
    intro f stack bits h
    exact ⟨f, rfl, by simpa, rfl⟩
  | cons a b ih =>
    have first : Resolves E r [.emit a] fs [a] 0 := by
      intro f stack bits h
      exact ⟨f.put (fun _ => some [a]), rfl, by simp [Frame.put, h], rfl⟩
    exact first.append ih

theorem resolve_copy (b : Bits) (x : Resolver) :
    (copy b).foldl (resolve E r) x = { x with code := x.code ++ b } := by
  induction b generalizing x with
  | nil => simp [copy]
  | cons _ _ ih =>
    simp only [copy, List.map_cons, List.foldl_cons]
    unfold copy at ih
    rw [ih]
    simp [resolve]

theorem resolve_lookup {i d x t} (h : E[i]? = some ⟨d, .single x⟩) (recoded : r x t = some u) :
    Resolves E r (.lookup d t :: copy (encode i) ++ [.endLookup]) fs u 0 := by
  intro f stack bits start
  refine ⟨f.put (fun _ => some u), ?_, by simp [Frame.put, start], rfl⟩
  simp [List.foldl_append, resolve_copy, resolve, ready, find_ok h, recoded]

theorem resolve_row {i d t gs} (h : E[i]? = some ⟨d, .row gs⟩)
    (inner : Resolves E r as gs u gs.length) :
    Resolves E r ([.popen d t] ++ as ++ [.pclose d] ++ copy (encode i) ++ [.endProd]) fs u 0 := by
  intro f stack bits start
  obtain ⟨g, eg, pg, ng⟩ := inner blank (f :: stack) [] rfl
  simp only [blank, Nat.zero_add, List.nil_append] at pg ng
  refine ⟨f.put (fun _ => some u), ?_, by simp [Frame.put, start], rfl⟩
  rw [List.foldl_append, List.foldl_append, List.foldl_append, List.foldl_append]
  change (resolve E r _ .endProd) = _
  simp only [List.foldl_cons, List.foldl_nil]
  rw [show resolve E r (ready f stack) (.popen d t) = ready blank (f :: stack) from rfl, eg,
    resolve_copy]
  simp [resolve, ready, find_ok h, pg, ng]

theorem postprocess {L : Layout} {jobs b} (h : Post L E r jobs fs b u n) :
    ∃ as, Play L (jobs.flatMap outWord) b as ∧ Resolves E r as fs u n := by
  induction h with
  | nil => exact ⟨[], .nil, resolve_emit []⟩
  | join _ _ ih jh =>
    obtain ⟨a, ha, ea⟩ := ih
    obtain ⟨c, hc, ec⟩ := jh
    exact ⟨_, by rw [List.flatMap_append]; exact ha.append hc, ea.append ec⟩
  | @gap fs l x t u get recoded =>
    refine ⟨[.gap l t], .say .nil, ?_⟩
    intro f stack bits start
    exact ⟨f.put (fun row => (getField row l).bind (r · t)) 1, rfl,
      by simp [Frame.put, start, get, recoded], rfl⟩
  | @load d t i x u fs sig dst h recoded =>
    refine ⟨_, ?_, resolve_lookup h recoded⟩
    exact invoke (k := .output d t) (code := []) (by simp [paths, sig, dst]) (lookupWord_ok L d t i)
  | @listed d ext ds t o ts l j k fs b u sig dst mem eq _ ih =>
    obtain ⟨as, ha, ea⟩ := ih
    refine ⟨_, ?_, (resolve_emit (tag ts l)).append ea⟩
    change Play L [.call (.output d t)] _ _
    apply invoke (code := tag ds l ext) _ ((speak (emit (tag ts l))).append ha)
    simp only [paths, sig, dst, List.mem_append]
    left
    refine List.mem_map.mpr ⟨(l, j), mem, ?_⟩
    simp [outputArm, eq, outWord]
  | @hidden d ds t o ts i x u fs sig dst h recoded =>
    refine ⟨_, ?_, resolve_lookup h recoded⟩
    exact invoke (k := .output d t) (code := privateTag ds) (by simp [paths, sig, dst])
      (lookupWord_ok L d t i)
  | @prod d ds t ts fs b u sig dst _ _ ih =>
    obtain ⟨as, ha, ea⟩ := ih
    exact ⟨as, invoke (k := .output d t) (code := []) (by simp [paths, sig, dst]) ha, ea⟩
  | @row d ds t ts i gs b u fs sig dst _ h _ ih =>
    obtain ⟨as, ha, ea⟩ := ih
    refine ⟨_, ?_, resolve_row (t := t) h ea⟩
    have mid := ((((speak [.popen d t]).append ha).append (speak [.pclose d])).append
        (handle L i)).append (speak [.endProd])
    simp only [List.nil_append, List.append_nil] at mid
    exact invoke (k := .output d t) (code := []) (by simp [paths, sig, dst, say]) mid

#print axioms postprocess
end Boundary
