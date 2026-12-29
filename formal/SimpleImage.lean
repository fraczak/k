/- Translation validation for finite native grammar images. -/
import formal.SimpleGrammar

namespace SimpleGrammar

-- Extend any finite list of symbol names to a numbering on all symbols.
-- Unlisted addresses are immaterial once closure of the image is checked.
private def extra : Sym → Nat
  | .letter a => 3 * a
  | .word a => 3 * a + 1
  | .read a => 3 * a + 2

private def unextra (pc : Nat) :=
  if pc % 3 = 0 then Sym.letter (pc / 3)
  else if pc % 3 = 1 then Sym.word (pc / 3) else Sym.read (pc / 3)

private def address : List Sym → Sym → Nat
  | [], s => extra s
  | x :: xs, s => if x = s then 0 else address xs s + 1

private def labelAt : List Sym → Nat → Sym
  | [], i => unextra i
  | x :: _, 0 => x
  | _ :: xs, i + 1 => labelAt xs i

def numbering (names : List Sym) : Numbering where
  addr := address names
  label := labelAt names
  roundtrip := by
    intro s
    induction names with
    | nil =>
      cases s <;> simp only [address, labelAt, unextra, extra]
      all_goals split <;> try split
      all_goals first | omega | (congr 1 <;> omega)
    | cons x xs ih =>
      by_cases h : x = s <;> simp [address, h, labelAt, ih]

-- A finite grammar, totalized with empty bodies and dead rules outside
-- the tables. The rank certificate bounds every shared word and arm.
structure Tables where
  words : List Body
  rules : List Rule

def Tables.grammar (t : Tables) (start : Body) : Grammar where
  start := start
  word i := (t.words[i]?).getD []
  rule i := (t.rules[i]?).getD (.dead 2)

def armCost (rank : Nat → Nat) : Rule → Nat
  | .dead _ => 0
  | .choice arms =>
    max (cost rank ((arms false).getD [])) (cost rank ((arms true).getD []))

def Tables.checkBound (t : Tables) (rank : Nat → Nat) (k : Nat) : Bool :=
  (List.range t.words.length).all (fun i =>
    decide (cost rank ((t.words[i]?).getD []) ≤ rank i)) &&
  t.rules.all (fun r => decide (armCost rank r ≤ k))

def Tables.bound {t : Tables} {rank : Nat → Nat} {k : Nat}
    (cert : t.checkBound rank k) (start : Body) : Bound (t.grammar start) where
  rank := rank
  maxArm := k
  word := by
    simp [checkBound, List.all_eq_true] at cert
    intro i
    by_cases h : i < t.words.length
    · exact cert.1 i h
    · simp [grammar, List.getElem?_eq_none (Nat.le_of_not_lt h), cost]
  arm := by
    simp [checkBound, List.all_eq_true] at cert
    intro i arms b body rule arm
    simp only [grammar] at rule
    cases e : t.rules[i]? with
    | none => simp [e] at rule
    | some r =>
      simp [e] at rule
      have h := cert.2 r (List.mem_of_getElem? e)
      cases b <;> simp [rule, armCost, arm] at h <;> omega

abbrev Image := List Instruction

def fetch (im : Image) (pc : Nat) := (im[pc]?).getD (.reject 2)

def inside (n : Nat) (xs : List Nat) := xs.all (fun i => decide (i < n))

def closed (n : Nat) : Instruction → Bool
  | .push xs => inside n xs
  | .read x y => inside n (x.getD []) && inside n (y.getD [])
  | _ => true

-- Compare every generated block, including unreachable ones. Check all
-- entry points and all successors before using any finite image.
def check (g : Grammar) (m : Numbering) (im : Image) (entry : List Nat) : Bool :=
  decide (block m g.start = entry) && inside im.length entry &&
  im.all (closed im.length) &&
  decide ((List.range im.length).map (compile g m) = im)

private theorem finite_run {im : Image} {code : Nat → Instruction}
    (same : (List.range im.length).map code = im)
    (valid : im.all (closed im.length))
    (t : Tape) {S : Type} (act : S → Nat → S) (fuel : Nat)
    (stack : List Nat) (pos : Nat) (state : S) (ok : inside im.length stack) :
    run (fetch im) t act fuel stack pos state = run code t act fuel stack pos state := by
  induction fuel generalizing stack pos state with
  | zero => rfl
  | succ fuel ih =>
    cases last : stack.getLast? with
    | none => simp [run, last]
    | some pc =>
      obtain ⟨rest, rfl⟩ := List.getLast?_eq_some_iff.mp last
      simp [inside] at ok
      have atPC : im[pc]? = some (code pc) := by
        have h := congrArg (fun xs => xs[pc]?) same
        simpa [List.getElem?_map, List.getElem?_range ok.2] using h.symm
      have eq : fetch im pc = code pc := by simp [fetch, atPC]
      have safe := List.all_eq_true.mp valid _ (List.mem_of_getElem? atPC)
      have cont (xs : List Nat) (h : inside im.length xs) : inside im.length (rest ++ xs) := by
        simp [inside] at h ⊢
        exact ⟨ok.1, h⟩
      simp only [run, List.getLast?_concat, List.dropLast_concat, eq]
      cases op : code pc with
      | reject e => rfl
      | emit a => exact ih rest pos _ (by simpa [inside] using ok.1)
      | push body =>
        rw [op] at safe
        exact ih _ pos state (cont body safe)
      | read zero one =>
        simp only [op, closed, Bool.and_eq_true] at safe
        by_cases lt : pos < t.size
        · cases bit : t.bit pos
          · cases arm : zero with
            | none => simp [lt]
            | some body =>
              simp [lt]
              exact ih _ _ _ (cont body (by simpa [arm] using safe.1))
          · cases arm : one with
            | none => simp [lt]
            | some body =>
              simp [lt]
              exact ih _ _ _ (cont body (by simpa [arm] using safe.2))
        · simp [lt]

-- Transfer a particular source derivation to the actual finite table.
theorem execute {g : Grammar} {m : Numbering} {im : Image} {entry : List Nat}
    (cert : check g m im entry) (t : Tape) (pos : Nat)
    {S : Type} (act : S → Nat → S) (state : S)
    {bs r n fuel} (h : Derives g g.start bs r n)
    (bits : t.unread pos = bs) (enough : n ≤ fuel) :
    run (fetch im) t act fuel entry pos state =
      some (pos + r.used, r.error, r.output.foldl act state) := by
  simp only [check, Bool.and_eq_true, decide_eq_true_eq] at cert
  obtain ⟨⟨⟨rfl, ok⟩, valid⟩, same⟩ := cert
  rw [finite_run same valid t act fuel _ pos state ok]
  exact correct m t act h bits enough state

-- Certificate soundness for every input suffix, with an arbitrary action
-- handler. This also proves the machine never needs an out-of-image fetch.
theorem validated {g : Grammar} {m : Numbering} {im : Image} {entry : List Nat}
    (d : Bound g) (cert : check g m im entry) (t : Tape) (pos : Nat)
    {S : Type} (act : S → Nat → S) (state : S) :
    ∃ r n, Derives g g.start (t.unread pos) r n ∧
      ∀ fuel ≥ d.budget g.start (t.unread pos),
        run (fetch im) t act fuel entry pos state =
          some (pos + r.used, r.error, r.output.foldl act state) := by
  obtain ⟨r, n, h, hn⟩ := total d g.start (t.unread pos)
  exact ⟨r, n, h, fun _ hf => execute cert t pos act state h rfl (Nat.le_trans hn hf)⟩

theorem batches {S : Type} (act : S → Nat → S) (state : S)
    {chunks : List (List Nat)} {out : List Nat} (ordered : chunks.flatten = out) :
    chunks.foldl (fun s chunk => chunk.foldl act s) state = out.foldl act state := by
  rw [← ordered, List.foldl_flatten]

#print axioms validated
#print axioms batches

end SimpleGrammar
