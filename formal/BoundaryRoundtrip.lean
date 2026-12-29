/- The two specifications compose at a shared signature port. The target
   may have different union ordinals, even inside saved zero-bit fields. -/
import formal.BoundaryDomain
import formal.BoundaryOutput

namespace Boundary
open FactorHandles

def move (f : Nat → Nat) (e : Edge) : Edge := (e.1, f e.2)

-- The image of a closed product has exactly its fields in wire order.
-- A union can grow. Every source tag still designates the same child.
structure ImageOf (L : Layout) (f : Nat → Nat) : Prop where
  prod : ∀ {s ss}, L.src s = .prod false ss →
    L.dst (f s) = .prod false (ss.map (move f)) ∧ (ss.map Prod.fst).Nodup
  sum : ∀ {s o ss}, L.src s = .sum o ss →
    ∃ ext ts, L.dst (f s) = .sum ext ts ∧ ∀ e ∈ ss, child ts e.1 = some (f e.2)

-- A common finite value in two layouts, defined independently of
-- signatures, handles, and actions. The bit strings need not be equal.
inductive Same (L : Layout) (f : Nat → Nat) : List Nat → Bits → Bits → Prop where
  | nil : Same L f [] [] []
  | join : Same L f ss b u → Same L f ts c v → Same L f (ss ++ ts) (b ++ c) (u ++ v)
  | prod : L.src s = .prod false ss → L.dst (f s) = .prod false (ss.map (move f)) →
      Same L f (ss.map Prod.snd) b u → Same L f [s] b u
  | sum : L.src s = .sum o ss → L.dst (f s) = .sum ext ts →
      (l, i) ∈ ss → child ts l = some (f i) → Same L f [i] b u →
      Same L f [s] (tag ss l ++ b) (tag ts l ++ u)

-- Contract of the span recoder. Only the indicated slice of wire is
-- available to it. The rest of the proof handles allocation and routing.
def Faithful (L : Layout) (f : Nat → Nat) (wire : Bits) (r : Recode) :=
  ∀ x : Span, x.start ≤ x.stop → x.stop ≤ wire.length →
    Payload L.src [x.node] (x.read wire) →
    ∃ v, r x (f x.node) = some v ∧ Same L f [x.node] (x.read wire) v

def At (wire : Bits) (p : Nat) (b : Bits) :=
  ∃ a c, a.length = p ∧ wire = a ++ b ++ c

variable {L : Layout} {f : Nat → Nat} {wire b c : Bits} {p : Nat} {r : Recode}

theorem At.split (h : At wire p (b ++ c)) :
    At wire p b ∧ At wire (p + b.length) c := by
  obtain ⟨a, z, rfl, rfl⟩ := h
  exact ⟨⟨a, c ++ z, rfl, by simp⟩, ⟨a ++ b, z, by simp, by simp⟩⟩

theorem At.read (s : Nat) (h : At wire p b) : (span s p b).read wire = b := by
  obtain ⟨a, z, rfl, rfl⟩ := h
  simp [span, Span.read, Nat.add_sub_cancel_left]

theorem Faithful.slice {s} (h : Faithful L f wire r) (pos : At wire p b)
    (val : Payload L.src [s] b) :
    ∃ v, r (span s p b) (f s) = some v ∧ Same L f [s] b v := by
  have eq := pos.read s
  have bounded : p + b.length ≤ wire.length := by
    obtain ⟨a, z, rfl, rfl⟩ := pos
    simp
  simpa only [eq] using h (span s p b) (Nat.le_add_right ..) bounded (by rw [eq]; exact val)

theorem Payload.usable {ss} (img : ImageOf L f) (val : Payload L.src ss b) :
    ∀ s ∈ ss, (L.dst (f s)).usable = true := by
  induction val with
  | nil => simp
  | join _ _ ih jh =>
    intro s mem
    exact (List.mem_append.mp mem).elim (ih s) (jh s)
  | prod eq _ _ => simp [(img.prod eq).1, Node.usable]
  | sum eq _ _ _ =>
    obtain ⟨_, _, dst, _⟩ := img.sum eq
    simp [dst, Node.usable]

theorem child_mem {es l i} (h : child es l = some i) : (l, i) ∈ es := by
  induction es with
  | nil => simp [child] at h
  | cons e es ih =>
    by_cases eq : e.1 = l
    · simp [child, List.find?_cons, eq] at h
      exact List.mem_cons.mpr (Or.inl (Prod.ext eq.symm h.symm))
    · exact List.mem_cons_of_mem _ (ih (by simpa [child, List.find?_cons, eq] using h))

theorem Same.fits {ss u} (h : Same L f ss b u) :
    Payload L.src ss b ∧ Payload L.dst (ss.map f) u := by
  induction h with
  | nil => exact ⟨.nil, .nil⟩
  | join _ _ ih jh =>
    rw [List.map_append]
    exact ⟨.join ih.1 jh.1, .join ih.2 jh.2⟩
  | prod src dst _ ih =>
    exact ⟨.prod src ih.1, .prod dst (by simpa [Function.comp_def, move] using ih.2)⟩
  | sum src dst mem edge _ ih =>
    exact ⟨.sum src mem ih.1, .sum dst (child_mem edge) ih.2⟩

def restoreJob (f : Nat → Nat) : InJob → OutJob
  | .visit s d => .visit d (f s)
  | .extra l s => .gap l (f s)
  | .invalid => .invalid

theorem project_move (ss ds : Edges) :
    project (ss.map (move f)) ds = project ss ds := by
  simp [project, List.filterMap_map, Function.comp_def, move]

theorem merge_order (ss ds : Edges) (ext : Bool) :
    (ss.map (inField ext ds)).map (restoreJob f) =
      (ss.map (move f)).map (outField ext ds) := by
  rw [List.map_map, List.map_map]
  apply List.map_congr_left
  intro e _
  cases found : child ds e.1 <;> cases ext <;>
    simp [inField, outField, move, restoreJob, found]

def Contains (all fs : Fields) :=
  ∀ l x, (l, x) ∈ fs → getField all l = some x

theorem contains_self {fs : Fields} (nodup : (fs.map Prod.fst).Nodup) : Contains fs fs := by
  intro l x mem
  induction fs with
  | nil => contradiction
  | cons e es ih =>
    simp only [List.map_cons, List.nodup_cons] at nodup
    rcases List.mem_cons.mp mem with rfl | rest
    · simp [getField, List.find?_cons]
    · have ne : e.1 ≠ l := by
        intro eq
        apply nodup.1
        exact List.mem_map.mpr ⟨(l, x), rest, eq.symm⟩
      simpa [getField, List.find?_cons, ne] using ih nodup.2 rest

theorem slot (E : Table) (v : Entry Saved) (later : Table) :
    (E ++ [v] ++ later)[E.length]? = some v := by
  simp [List.getElem?_append_right (Nat.le_refl E.length)]

theorem Pre.valid_jobs {jobs E u F fs} (pre : Pre L jobs b p E u F fs) :
    InJob.invalid ∉ jobs := by
  induction pre <;> simp_all

theorem field_jobs_of_pre {ss : Edges} {ds ext E u F fs}
    (pre : Pre L (ss.map (inField ext ds)) b p E u F fs) :
    (ss.map (inField ext ds)).map InJob.source = ss.map Prod.snd := by
  rw [List.map_map]
  apply List.map_congr_left
  intro e mem
  have valid : inField ext ds e ≠ .invalid :=
    fun h => pre.valid_jobs (List.mem_map.mpr ⟨e, mem, h⟩)
  cases ext <;> cases h : child ds e.1 <;> simp [inField, h, InJob.source] at valid ⊢

-- Later allocations cannot invalidate earlier handles. The caller supplies
-- a row containing at least the extra fields of this sub-traversal.
theorem Pre.restore {jobs E u F fs} (img : ImageOf L f) (recode : Faithful L f wire r)
    (pre : Pre L jobs b p E u F fs) (pos : At wire p b) (later : Table)
    {row : Fields} (covers : Contains row fs) :
    ∃ v, Same L f (jobs.map InJob.source) b v ∧
      Post L (F ++ later) r (jobs.map (restoreJob f)) row u v fs.length := by
  induction pre generalizing later row with
  | nil => exact ⟨_, .nil, .nil⟩
  | @join xs a p E u F fs ys b v G gs _ right ih jh =>
    obtain ⟨after, rfl⟩ := right.extends
    obtain ⟨a', ea, pa⟩ := ih pos.split.1 (after ++ later) (row := row)
      (fun l x m => covers l x (List.mem_append_left _ m))
    obtain ⟨b', eb, pb⟩ := jh pos.split.2 later (row := row)
      (fun l x m => covers l x (List.mem_append_right _ m))
    rw [← List.append_assoc] at pa
    rw [List.map_append, List.map_append, List.length_append]
    exact ⟨_, .join ea eb, .join pa pb⟩
  | extra val =>
    obtain ⟨v, recoded, same⟩ := recode.slice pos val
    exact ⟨v, same, .gap (covers _ _ (by simp)) recoded⟩
  | save sig val =>
    obtain ⟨v, recoded, same⟩ := recode.slice pos val
    exact ⟨v, same, .load sig (val.usable img _ (by simp)) (slot ..) recoded⟩
  | @listed s o ss d ext ds l i j b p E u F src sig mem found _ ih =>
    obtain ⟨_, _, dst, edges⟩ := img.sum src
    obtain ⟨v, same, post⟩ := ih pos.split.2 later covers
    exact ⟨_, .sum src dst mem (edges (l,i) mem) same,
      .listed sig dst (child_mem found) (edges (l,i) mem) post⟩
  | hidden src sig mem _ val =>
    obtain ⟨_, _, dst, _⟩ := img.sum src
    obtain ⟨v, recoded, same⟩ := recode.slice pos (.sum src mem val)
    exact ⟨v, same, .hidden sig dst (slot ..) recoded⟩
  | prod src sig order body ih =>
    obtain ⟨v, same, post⟩ := ih pos later covers
    have jobs := (field_jobs_of_pre body)
    rw [jobs] at same
    rw [merge_order] at post
    exact ⟨v, .prod src (img.prod src).1 same, .prod sig (img.prod src).1 ((project_move ..).trans order) post⟩
  | @row s ss d ds b p E u F fs src sig order body ih =>
    obtain ⟨dst, nodup⟩ := img.prod src
    have unique : (fs.map Prod.fst).Nodup := by
      rw [body.labels, extra_labels]
      exact nodup.sublist (List.filter_sublist.map Prod.fst)
    obtain ⟨v, same, post⟩ := ih pos (⟨d, .row fs⟩ :: later) (contains_self unique)
    rw [field_jobs_of_pre body] at same
    rw [merge_order] at post
    exact ⟨v, .prod src dst same, .row sig dst ((project_move ..).trans order) (slot ..) (by simpa using post)⟩

-- An identity closed factor receives u and returns u unchanged. The
-- public result is the same value re-encoded at the image of the port.
theorem shared_port (C : Compatible L) {s d} (paired : C.link s d)
    (payload : Payload L.src [s] b) (pos : At wire p b)
    (img : ImageOf L f) (recode : Faithful L f wire r) :
    ∃ u E v, Pre L [.visit s d] b p [] u E [] ∧
      Post L E r [.visit d (f s)] [] u v 0 ∧ Same L f [s] b v ∧ Payload L.dst [f s] v := by
  obtain ⟨u, E, pre⟩ := input_total C paired payload p
  obtain ⟨v, same, post⟩ := pre.restore img recode pos [] (row := []) (by intro l x h; cases h)
  rw [List.append_nil] at post
  exact ⟨u, E, v, pre, post, same, same.fits.2⟩

#print axioms Pre.restore
#print axioms shared_port
end Boundary
