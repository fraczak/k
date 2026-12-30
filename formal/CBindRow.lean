/- A representative in k_bind carries one constructor and one list of
   labelled edges. Targets still refer to original nodes. A shared label
   retains the left edge and generates an equation on the two targets. -/
import formal.PatternQuotient

namespace Pattern.CBind
open ProductEnvelope
deriving instance DecidableEq for Kind

abbrev Edges (N : Type) := List (String × N)
abbrev Jobs (N : Type) := List (N × N)

structure Row (N : Type) where
  kind : Kind
  edges : Edges N
  deriving DecidableEq

variable {N M T : Type}

def labels (xs : Edges N) := xs.map Prod.fst

def graph (g : N → Row N) : Graph N where
  kind i := (g i).kind
  lists i l := l ∈ labels (g i).edges
  child i l := ((g i).edges.lookup l).getD i

def Shape (k t : Kind) :=
  (k.product → t.product) ∧ (k.union → t.union) ∧ (closed k → closed t)

def Requires (U : Graph T) (f : N → T) (z : T) (xs : Edges N) :=
  ∀ e ∈ xs, U.lists z e.1 ∧ f e.2 = U.child z e.1

def Allows (U : Graph T) (f : N → T) (z : T) (x : Row N) :=
  Shape x.kind (U.kind z) ∧ Requires U f z x.edges ∧
    (closed x.kind → ∀ l, U.lists z l → l ∈ labels x.edges)

def Agrees (f : N → T) (jobs : Jobs N) := ∀ e ∈ jobs, f e.1 = f e.2

theorem lookup_mem {xs : Edges N} (unique : (labels xs).Nodup) {l i} (e : (l,i) ∈ xs) :
    xs.lookup l = some i := by
  induction xs with
  | nil => contradiction
  | cons a xs ih =>
    simp only [labels, List.map_cons, List.nodup_cons] at unique
    rcases List.mem_cons.mp e with rfl|h
    · simp
    have ne : l ≠ a.1 := by
      intro eq
      exact unique.1 (List.mem_map.mpr ⟨_,h,eq⟩)
    obtain ⟨a,v⟩ := a
    have diff : (l == a) = false := beq_eq_false_iff_ne.mpr ne
    simp [List.lookup_cons, diff, ih unique.2 h]

theorem hom_iff {g : N → Row N} (nodup : ∀ i, (labels (g i).edges).Nodup)
    (U : Graph T) (f : N → T) :
    Hom (graph g) U f ↔ ∀ i, Allows U f (f i) (g i) := by
  constructor
  · intro h i
    refine ⟨⟨h.prod i,h.sum i,h.exactKind i⟩, ?_, h.exactLabels i⟩
    rintro ⟨l,j⟩ mem
    have edge : (graph g).lists i l := List.mem_map.mpr ⟨_,mem,rfl⟩
    exact ⟨h.listed i _ edge, by simpa [graph,lookup_mem (nodup i) mem] using h.child i l edge⟩
  · intro h
    have edge (i l) (m : (graph g).lists i l) :
        U.lists (f i) l ∧ f ((graph g).child i l) = U.child (f i) l := by
      obtain ⟨⟨a,j⟩,mem,rfl⟩ := List.mem_map.mp m
      simpa [graph,lookup_mem (nodup i) mem] using (h i).2.1 _ mem
    exact ⟨fun i => (h i).1.1, fun i => (h i).1.2.1, fun i => (h i).1.2.2,
      fun i => (h i).2.2, fun i l m => (edge i l m).1, fun i l m => (edge i l m).2⟩

-- These numbers are the tags in runtime/wire.h.
def tag : Kind → Nat
  | .any => 0
  | .closedProduct => 1
  | .closedUnion => 2
  | .openProduct => 3
  | .openUnion => 4

def mix (a b : Kind) : Option Kind :=
  if tag a = 0 then some b else if tag b = 0 then some a
  else if tag a % 2 ≠ tag b % 2 then none
  else some (if tag a < tag b then a else b)

theorem mix_ok (a b c : Kind) :
    (Shape a c ∧ Shape b c) ↔ ∃ k, mix a b = some k ∧ Shape k c := by
  cases a <;> cases b <;> cases c <;> simp [Shape, mix, tag, Kind.product, Kind.union, closed]

theorem exact_kind {a b k : Kind} (e : mix a b = some k) :
    closed k ↔ closed a ∨ closed b := by
  cases a <;> cases b <;> simp [mix, tag] at e <;> subst k <;> simp [closed]

structure Joined (N : Type) where
  edges : Edges N
  more : Jobs N

def Joined.keep (a : String × N) (r : Joined N) : Joined N := { r with edges := a :: r.edges }
def Joined.share (a b : String × N) (r : Joined N) : Joined N :=
  ⟨a :: r.edges, (a.2,b.2) :: r.more⟩

-- Each iteration advances at least one of the two C indices.
def sweep : Nat → Edges N → Edges N → Joined N
  | 0, xs, ys => ⟨xs ++ ys, []⟩
  | _+1, [], ys => ⟨ys, []⟩
  | _+1, xs, [] => ⟨xs, []⟩
  | n+1, a::xs, b::ys =>
    if a.1 = b.1 then (sweep n xs ys).share a b
    else if a.1 < b.1 then (sweep n xs (b::ys)).keep a
    else (sweep n (a::xs) ys).keep b

def SweepOK (xs ys : Edges N) (r : Joined N) :=
  (∀ l, l ∈ labels r.edges ↔ l ∈ labels xs ∨ l ∈ labels ys) ∧
  ∀ {T : Type} (U : Graph T) (f : N → T) (z : T),
    Requires U f z r.edges ∧ Agrees f r.more ↔ Requires U f z xs ∧ Requires U f z ys

theorem requires_cons (U : Graph T) (f : N → T) (z : T) (a : String × N) (xs : Edges N) :
    Requires U f z (a::xs) ↔ (U.lists z a.1 ∧ f a.2 = U.child z a.1) ∧ Requires U f z xs :=
  by simp [Requires]

theorem sweep_ok (n : Nat) (xs ys : Edges N) : SweepOK xs ys (sweep n xs ys) := by
  induction n generalizing xs ys with
  | zero =>
    constructor
    · simp [sweep, labels]
    · intro T U f z
      simp only [sweep, Requires, List.forall_mem_append]
      exact and_iff_left (by simp [Agrees])
  | succ n ih =>
    cases xs with
    | nil => simp [sweep, SweepOK, labels, Requires, Agrees]
    | cons a xs =>
      cases ys with
      | nil => simp [sweep, SweepOK, labels, Requires, Agrees]
      | cons b ys =>
        rw [sweep]
        split
        · rename_i eq
          obtain ⟨labelsOk, h⟩ := ih xs ys
          constructor
          · intro l
            simp only [Joined.share, labels, List.map_cons, List.mem_cons] at *
            rw [eq, labelsOk, or_or_distrib_left]
          · intro T U f z
            have step := h U f z
            simp only [Joined.share, requires_cons, eq, Agrees, List.forall_mem_cons] at step ⊢
            constructor
            · rintro ⟨⟨h,p⟩,e,q⟩
              exact ⟨⟨h,(step.mp ⟨p,q⟩).1⟩,⟨⟨h.1,e.symm.trans h.2⟩,(step.mp ⟨p,q⟩).2⟩⟩
            · rintro ⟨⟨h,p⟩,⟨j,q⟩⟩
              exact ⟨⟨h,(step.mpr ⟨p,q⟩).1⟩,h.2.trans j.2.symm,(step.mpr ⟨p,q⟩).2⟩
        split
        · obtain ⟨labelsOk, h⟩ := ih xs (b::ys)
          constructor
          · intro l
            simp only [Joined.keep, labels, List.map_cons, List.mem_cons] at *
            rw [labelsOk]; apply Iff.of_eq; ac_rfl
          · intro T U f z
            have step := h U f z
            simp only [Joined.keep, requires_cons] at *
            rw [and_assoc, step]; apply Iff.of_eq; ac_rfl
        · obtain ⟨labelsOk, h⟩ := ih (a::xs) ys
          constructor
          · intro l
            simp only [Joined.keep, labels, List.map_cons, List.mem_cons] at *
            rw [labelsOk]; apply Iff.of_eq; ac_rfl
          · intro T U f z
            have step := h U f z
            simp only [Joined.keep, requires_cons] at *
            rw [and_assoc, step]; apply Iff.of_eq; ac_rfl

def admits (a b : Row N) :=
  if tag a.kind = 1 ∨ tag a.kind = 2 then
    (labels b.edges).all (fun l => decide (l ∈ labels a.edges))
  else true

theorem admits_iff {a b : Row N} : admits a b ↔
    (closed a.kind → ∀ l ∈ labels b.edges, l ∈ labels a.edges) := by
  cases e : a.kind <;> simp [admits, e, tag, closed, List.all_eq_true]

theorem Allows.admits_other {U : Graph T} {f : N → T} {z} {a b : Row N}
    (h : Allows U f z a) (j : Allows U f z b) : admits a b := by
  apply admits_iff.mpr
  intro c l mem
  obtain ⟨e,m,rfl⟩ := List.mem_map.mp mem
  exact h.2.2 c _ (j.2.1 e m).1

-- C rejects a missing label while walking ordered edges. Here the
-- exact-label condition is checked independently of the order.
def merge (a b : Row N) : Option (Row N × Jobs N) := do
  let k ← mix a.kind b.kind
  if admits a b && admits b a then
    let r := sweep (a.edges.length + b.edges.length) a.edges b.edges
    return (⟨k, r.edges⟩, r.more.reverse)
  else none

theorem merge_iff (a b : Row N) (U : Graph T) (f : N → T) (z : T) :
    (Allows U f z a ∧ Allows U f z b) ↔
    ∃ r more, merge a b = some (r,more) ∧ Allows U f z r ∧ Agrees f more := by
  let n := a.edges.length + b.edges.length
  let r := sweep n a.edges b.edges
  obtain ⟨lab,req⟩ := sweep_ok n a.edges b.edges
  constructor
  · rintro ⟨ha,hb⟩
    obtain ⟨k,e,shape⟩ := (mix_ok _ _ _).mp ⟨ha.1,hb.1⟩
    obtain ⟨fields,eqs⟩ := (req U f z).mpr ⟨ha.2.1,hb.2.1⟩
    refine ⟨⟨k,r.edges⟩,r.more.reverse, ?_, ⟨shape,fields,?_⟩, ?_⟩
    · simp [merge,e,ha.admits_other hb,hb.admits_other ha,r,n]
    · intro c l h
      apply (lab l).mpr
      exact ((exact_kind e).mp c).imp (fun u => ha.2.2 u l h) (fun u => hb.2.2 u l h)
    · simpa [Agrees,r] using eqs
  · rintro ⟨row,more,m,h,eqs⟩
    cases e : mix a.kind b.kind with
    | none => simp [merge,e] at m
    | some k =>
      by_cases both : admits a b && admits b a
      · have ⟨ab,ba⟩ := Bool.and_eq_true_iff.mp both
        simp [merge, e, ab, ba] at m
        obtain ⟨rfl,rfl⟩ := m
        obtain ⟨p,q⟩ := (mix_ok _ _ _).mpr ⟨k,e,h.1⟩
        obtain ⟨i,j⟩ := (req U f z).mp ⟨h.2.1,by simpa [Agrees,n] using eqs⟩
        refine ⟨⟨p,i,?_⟩, ⟨q,j,?_⟩⟩
        · intro c l hl
          have mem := h.2.2 ((exact_kind e).mpr (.inl c)) l hl
          exact ((lab l).mp mem).elim id ((admits_iff.mp ab) c l)
        · intro c l hl
          have mem := h.2.2 ((exact_kind e).mpr (.inr c)) l hl
          exact ((lab l).mp mem).elim ((admits_iff.mp ba) c l) id
      · simp [merge,e,both] at m

#print axioms merge_iff
end Pattern.CBind
