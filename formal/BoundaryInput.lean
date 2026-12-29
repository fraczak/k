/- Direct preprocessing versus the input grammar and its allocator. -/
import formal.BoundaryGrammar

namespace Boundary
open FactorHandles

abbrev Fields := List (Nat × Span)
inductive Saved where
  | single (span : Span)
  | row (fields : Fields)
abbrev Table := List (Entry Saved)

def span (s p : Nat) (b : Bits) : Span := ⟨s, p, p + b.length⟩

-- The direct wire specification. The indices are the jobs in field
-- order, source bits, initial cursor and table, closed bits, final table
-- and the extra fields belonging to the enclosing product.
inductive Pre (L : Layout) :
    List InJob → Bits → Nat → Table → Bits → Table → Fields → Prop where
  | nil : Pre L [] [] p E [] E []
  | join : Pre L xs b p E u F fs → Pre L ys c (p + b.length) F v G gs →
      Pre L (xs ++ ys) (b ++ c) p E (u ++ v) G (fs ++ gs)
  | extra : Payload L.src [s] b →
      Pre L [.extra l s] b p E [] E [(l, span s p b)]
  | save : L.sig d = .any → Payload L.src [s] b →
      Pre L [.visit s d] b p E (encode E.length) (E ++ [⟨d, .single (span s p b)⟩]) []
  | listed : L.src s = .sum o ss → L.sig d = .sum ext ds →
      (l, i) ∈ ss → child ds l = some j →
      Pre L [.visit i j] b (p + (tag ss l).length) E u F [] →
      Pre L [.visit s d] (tag ss l ++ b) p E (tag ds l ext ++ u) F []
  | hidden : L.src s = .sum o ss → L.sig d = .sum true ds →
      (l, i) ∈ ss → child ds l = none → Payload L.src [i] b →
      Pre L [.visit s d] (tag ss l ++ b) p E (privateTag ds ++ encode E.length)
        (E ++ [⟨d, .single (span s p (tag ss l ++ b))⟩]) []
  | prod : L.src s = .prod false ss → L.sig d = .prod false ds → project ss ds = ds →
      Pre L (ss.map (inField false ds)) b p E u F [] →
      Pre L [.visit s d] b p E u F []
  | row : L.src s = .prod false ss → L.sig d = .prod true ds → project ss ds = ds →
      Pre L (ss.map (inField true ds)) b p E u F fs →
      Pre L [.visit s d] b p E (u ++ encode F.length) (F ++ [⟨d, .row fs⟩]) []

-- At begin the index is reserved and written. Only advance can occur
-- before end, so the table slot can be committed when its stop is known.
structure Mark where
  node : Nat
  start : Nat
  role : Nat

structure Alloc where
  pos : Nat
  entries : Table
  bits : Bits
  fields : Fields
  stack : List Fields
  mark : Option Mark

def allocate (x : Alloc) (a : Action) : Alloc :=
  match a with
  | .advance => { x with pos := x.pos + 1 }
  | .emit bit => { x with bits := x.bits ++ [bit] }
  | .beginSpan d s => { x with mark := some ⟨s, x.pos, d⟩, bits := x.bits ++ encode x.entries.length }
  | .field _ s => { x with mark := some ⟨s, x.pos, 0⟩ }
  | .endSpan | .endField _ =>
    match x.mark with
    | none => x
    | some m =>
      let v : Span := ⟨m.node, m.start, x.pos⟩
      match a with
      | .endField l => { x with mark := none, fields := x.fields ++ [(l, v)] }
      | _ => { x with mark := none, entries := x.entries ++ [⟨m.role, .single v⟩] }
  | .startRow _ => { x with stack := x.fields :: x.stack, fields := [] }
  | .closeRow d =>
    { x with fields := x.stack.headD [], stack := x.stack.tail,
             entries := x.entries ++ [⟨d, .row x.fields⟩], bits := x.bits ++ encode x.entries.length }
  | _ => x

theorem advance_cursor (b : Bits) (x : Alloc) :
    (ticks b).foldl allocate x = { x with pos := x.pos + b.length } := by
  induction b generalizing x with
  | nil => rfl
  | cons _ _ ih =>
    simp only [ticks, List.length_cons, List.replicate_succ, List.foldl_cons]
    unfold ticks at ih
    rw [ih]
    simp [allocate]; omega

theorem emit_bits (b : Bits) (x : Alloc) :
    (emit b).foldl allocate x = { x with bits := x.bits ++ b } := by
  induction b generalizing x with
  | nil => simp [emit]
  | cons _ _ ih =>
    simp only [emit, List.map_cons, List.foldl_cons]
    unfold emit at ih
    rw [ih]
    simp [allocate]

-- Prefixes of both the emitted bits and the outer map are arbitrary.
-- This is what permits interleaved fields and nested product remainders.
def Allocates (as : List Action) (n p : Nat) (E : Table) (u : Bits) (F : Table) (fs : Fields) :=
  ∀ bits prev stack,
    as.foldl allocate ⟨p, E, bits, prev, stack, none⟩ =
      ⟨p + n, F, bits ++ u, prev ++ fs, stack, none⟩

theorem preprocess {L : Layout} {jobs b p E u F fs} (h : Pre L jobs b p E u F fs) :
    ∃ as, Play L (jobs.flatMap inWord) b as ∧ Allocates as b.length p E u F fs := by
  induction h with
  | nil => exact ⟨[], .nil, by simp [Allocates]⟩
  | join _ _ ih jh =>
    obtain ⟨a, ha, ea⟩ := ih
    obtain ⟨c, hc, ec⟩ := jh
    refine ⟨a ++ c, by rw [List.flatMap_append]; exact ha.append hc, ?_⟩
    intro bits prev stack
    rw [List.foldl_append, ea, ec]
    simp [Nat.add_assoc]
  | @extra s b l p E val =>
    refine ⟨.field l s :: ticks b ++ [.endField l], ?_, ?_⟩
    · simpa [inWord, scanWord] using (Play.say (a := .field l s) (scan val)).append
        (Play.say (a := .endField l) .nil)
    · intro bits prev stack
      simp [List.foldl_append, advance_cursor, allocate, span]
  | @save d s b p E role val =>
    refine ⟨.beginSpan d s :: ticks b ++ [.endSpan], ?_, ?_⟩
    · change Play L [.call (.input s d)] _ _
      apply invoke (code := []) (xs := [.say (.beginSpan d s), .call (.scan s), .say .endSpan])
      · simp [paths, role]
      · simpa [scanWord] using (Play.say (a := .beginSpan d s) (scan val)).append
          (Play.say (a := .endSpan) .nil)
    · intro bits prev stack
      simp [List.foldl_append, advance_cursor, allocate, span]
  | @listed s o ss d ext ds l i j b p E u F src sig mem eq _ ih =>
    obtain ⟨as, ha, ea⟩ := ih
    refine ⟨ticks (tag ss l) ++ emit (tag ds l ext) ++ as, ?_, ?_⟩
    · change Play L [.call (.input s d)] _ _
      apply invoke (code := tag ss l) _
        (((speak (ticks (tag ss l))).append (speak (emit (tag ds l ext)))).append ha)
      simp only [paths, src, sig]
      refine List.mem_map.mpr ⟨(l, i), mem, ?_⟩
      simp [inputArm, eq, inWord]
    · intro bits prev stack
      rw [List.foldl_append, List.foldl_append, advance_cursor, emit_bits, ea]
      simp [Nat.add_assoc]
  | @hidden s o ss d ds l i b p E src sig mem eq val =>
    refine ⟨emit (privateTag ds) ++ [.beginSpan d s] ++ ticks (tag ss l) ++
      ticks b ++ [.endSpan], ?_, ?_⟩
    · change Play L [.call (.input s d)] _ _
      have mid := (((((speak (emit (privateTag ds))).append
        (speak [.beginSpan d s])).append (speak (ticks (tag ss l)))).append (scan val)).append
          (speak [.endSpan]))
      simp only [List.nil_append, List.append_nil] at mid
      apply invoke (code := tag ss l) _ mid
      simp only [paths, src, sig]
      refine List.mem_map.mpr ⟨(l, i), mem, ?_⟩
      simp [inputArm, eq, say, scanWord]
    · intro bits prev stack
      simp [List.foldl_append, advance_cursor, emit_bits, allocate, span, Nat.add_assoc]
  | @prod s ss d ds b p E u F src sig _ _ ih =>
    obtain ⟨as, ha, ea⟩ := ih
    exact ⟨as, invoke (k := .input s d) (code := []) (by simp [paths, src, sig]) ha, ea⟩
  | @row s ss d ds b p E u F fs src sig _ _ ih =>
    obtain ⟨as, ha, ea⟩ := ih
    refine ⟨.startRow d :: as ++ [.closeRow d], ?_, ?_⟩
    · change Play L [.call (.input s d)] _ _
      have mid := (Play.say (a := .startRow d) ha).append (Play.say (a := .closeRow d) .nil)
      simpa using invoke (k := .input s d) (code := []) (by simp [paths, src, sig]) mid
    · intro bits prev stack
      simp [List.foldl_append, allocate, ea bits [] (prev :: stack)]

#print axioms preprocess
end Boundary
