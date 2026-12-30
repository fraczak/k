/- The bucket chains of one k_header refinement pass. A link is zero
   or one plus an earlier class index. Heads start at zero. The theorem
   permits any slot function on keys, including a single bucket. -/
import formal.CRefine

namespace Pattern.CBind.Bucket
open Refine

structure Table (N : Type) where
  count : Nat
  head : Nat → Nat
  link : Nat → Nat
  rep : Nat → N

variable {N K : Type} {t : Table N}

structure Bounded (t : Table N) : Prop where
  heads : ∀ slot, t.head slot ≤ t.count
  links : ∀ j, j < t.count → t.link j ≤ j

def scan (t : Table N) (test : N → Bool) : Nat → Nat → Option Nat
  | 0, _ | _, 0 => none
  | fuel+1, j+1 => if test (t.rep j) then some j else scan t test fuel (t.link j)

theorem hit {test : N → Bool} {fuel h j : Nat} (ok : Bounded t) (bound : h ≤ t.count)
    (found : scan t test fuel h = some j) : j < t.count ∧ test (t.rep j) := by
  induction fuel generalizing h with
  | zero => cases h <;> contradiction
  | succ fuel ih =>
    cases h with
    | zero => contradiction
    | succ k =>
      rw [scan] at found
      split at found
      · cases found; exact ⟨bound,‹_›⟩
      · exact ih (Nat.le_trans (ok.links k bound) (Nat.le_of_lt bound)) found

-- All links point back. The fuel limit cannot cause a spurious miss.
theorem finished {test : N → Bool} {fuel h : Nat} (ok : Bounded t)
    (bound : h ≤ t.count) (room : h ≤ fuel) :
    scan t test (fuel+1) h = scan t test fuel h := by
  induction fuel generalizing h with
  | zero => obtain rfl := Nat.eq_zero_of_le_zero room; rfl
  | succ fuel ih =>
    cases h with
    | zero => rfl
    | succ k =>
      have lt := ok.links k bound
      conv => lhs; rw [scan]
      conv => rhs; rw [scan]
      split <;> first | rfl | exact (ih (by omega) (by omega))

def insert (t : Table N) (slot : Nat) (i : N) : Table N :=
  ⟨t.count+1, fun s => if s = slot then t.count+1 else t.head s,
    fun j => if j = t.count then t.head slot else t.link j,
    fun j => if j = t.count then i else t.rep j⟩

theorem inserted (ok : Bounded t) (slot : Nat) (i : N) : Bounded (insert t slot i) := by
  constructor
  · intro s
    simp only [insert]
    split
    · exact Nat.le_refl _
    · exact Nat.le_succ_of_le (ok.heads s)
  · intro j h
    change j < t.count+1 at h
    simp only [insert]
    split
    · subst j; exact ok.heads slot
    · exact ok.links j (by omega)

theorem old_chain (ok : Bounded t) (slot : Nat) (i : N) (test : N → Bool)
    (fuel h : Nat) (bound : h ≤ t.count) :
    scan (insert t slot i) test fuel h = scan t test fuel h := by
  induction fuel generalizing h with
  | zero => cases h <;> rfl
  | succ fuel ih =>
    cases h with
    | zero => rfl
    | succ j =>
      have ne : j ≠ t.count := by omega
      conv => lhs; rw [scan]
      conv => rhs; rw [scan]
      simp only [insert,if_neg ne]
      split <;> first | rfl | exact (ih _ (Nat.le_trans (ok.links j bound) (by omega)))

variable [DecidableEq K] (key : N → K) (slot : K → Nat)
def lookup (t : Table N) (k : K) :=
  scan t (fun i => decide (key i = k)) t.count (t.head (slot k))

theorem lookup_insert (ok : Bounded t) (i : N) (k : K) :
    lookup key slot (insert t (slot (key i)) i) k =
      if key i = k then some t.count else lookup key slot t k := by
  unfold lookup
  simp only [show (insert t (slot (key i)) i).count = t.count+1 from rfl,
    show (insert t (slot (key i)) i).head (slot k) =
      if slot k = slot (key i) then t.count+1 else t.head (slot k) from rfl]
  by_cases same : slot k = slot (key i)
  · rw [if_pos same,scan]
    have back : (insert t (slot (key i)) i).link t.count = t.head (slot k) := by
      simp [insert,same]
    rw [back,old_chain ok _ _ _ _ _ (ok.heads _)]
    simp [insert]
  · have ne : key i ≠ k := fun e => same (congrArg slot e.symm)
    rw [if_neg same,if_neg ne,old_chain ok _ _ _ _ _ (ok.heads _),
      finished ok (ok.heads _) (ok.heads _)]

structure State (N : Type) where
  table : Table N
  code : N → Nat

variable [DecidableEq N]

def assign (s : State N) (i : N) : State N :=
  match lookup key slot s.table (key i) with
  | some j => ⟨s.table, fun x => if x = i then j else s.code x⟩
  | none => ⟨insert s.table (slot (key i)) i, fun x => if x = i then s.table.count else s.code x⟩

structure Valid (s : State N) (seen : List N) : Prop where
  bounded : Bounded s.table
  assigned : ∀ i ∈ seen, lookup key slot s.table (key i) = some (s.code i)
  representatives : ∀ j < s.table.count, s.table.rep j ∈ seen ∧ s.code (s.table.rep j) = j

variable {key slot} {s : State N} {seen : List N} {i : N}

theorem extend (v : Valid key slot s seen) (fresh : i ∉ seen) :
    Valid key slot (assign key slot s i) (i::seen) := by
  have diff (x) (hx : x ∈ seen) : x ≠ i := fun h => fresh (h ▸ hx)
  unfold assign
  cases e : lookup key slot s.table (key i) with
  | some j =>
    refine ⟨v.bounded,?_,?_⟩
    · intro x hx
      rcases List.mem_cons.mp hx with rfl|h
      · simpa using e
      · simpa [diff x h] using v.assigned x h
    · intro k hk
      obtain ⟨mem,eq⟩ := v.representatives k hk
      exact ⟨List.mem_cons_of_mem _ mem,by simp [diff _ mem,eq]⟩
  | none =>
    refine ⟨inserted v.bounded _ _,?_,?_⟩
    · intro x hx
      rw [lookup_insert key slot v.bounded]
      rcases List.mem_cons.mp hx with rfl|h
      · simp
      · have ne : key i ≠ key x := by
          intro same
          rw [same,v.assigned x h] at e
          contradiction
        simp [ne,diff x h,v.assigned x h]
    · intro k hk
      change k < s.table.count+1 at hk
      by_cases same : k = s.table.count
      · simp [insert,same]
      · obtain ⟨mem,eq⟩ := v.representatives k (by omega)
        simp [insert,same,mem,diff _ mem,eq]

def empty (root : N) : State N := ⟨⟨0,fun _ => 0,fun _ => 0,fun _ => root⟩,fun _ => 0⟩

theorem pass (v : Valid key slot s seen) (xs : List N) (unique : xs.Nodup)
    (fresh : ∀ i ∈ xs, i ∉ seen) : Valid key slot
      (xs.foldl (assign key slot) s) (xs.reverse ++ seen) := by
  induction xs generalizing s seen with
  | nil => simpa
  | cons i xs ih =>
    obtain ⟨distinct,uniq⟩ := List.nodup_cons.mp unique
    simp only [List.foldl_cons,List.reverse_cons,List.append_assoc,List.singleton_append]
    apply ih (extend v (fresh i (by simp))) uniq
    intro j hj
    simp only [List.mem_cons, not_or]
    exact ⟨fun e => distinct (e ▸ hj),fresh j (List.mem_cons_of_mem _ hj)⟩

omit [DecidableEq N] in
theorem Valid.association (v : Valid key slot s seen) {x} (m : x ∈ seen) :
    s.code x < s.table.count ∧ key (s.table.rep (s.code x)) = key x := by
  have ok := hit (test := fun i => decide (key i = key x)) v.bounded (v.bounded.heads (slot (key x)))
    (fuel := s.table.count) (j := s.code x) (v.assigned x m)
  exact ⟨ok.1,of_decide_eq_true ok.2⟩

def Valid.codes (v : Valid key slot s seen) (all : ∀ i, i ∈ seen) :
    Codes N s.table.count (fun x y => key x = key y) where
  code i := ⟨s.code i,(v.association (all i)).1⟩
  pick j := s.table.rep j.val
  onto j := Fin.ext (v.representatives _ j.isLt).2
  same x y := by
    rw [Fin.ext_iff]
    change s.code x = s.code y ↔ key x = key y
    constructor
    · intro eq
      rw [← (v.association (all x)).2,eq,(v.association (all y)).2]
    · intro eq
      have a := v.assigned x (all x)
      rw [eq,v.assigned y (all y)] at a
      exact (Option.some.inj a).symm

variable (key slot)
def build (root : N) (xs : List N) := xs.foldl (assign key slot) (empty root)

theorem build_ok (root : N) (xs : List N) (unique : xs.Nodup) :
    Valid key slot (build key slot root xs) xs.reverse := by
  have init : Valid key slot (empty root) [] := by
    constructor
    · constructor <;> simp [empty]
    · simp
    · simp [empty]
  simpa [build] using pass init xs unique (by simp)

#print axioms build_ok
end Pattern.CBind.Bucket
