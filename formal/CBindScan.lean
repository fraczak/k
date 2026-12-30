/- The C edge loop checks exact labels incrementally. Show that its
   early exits agree with the set condition in merge, including the two
   exhaustion cases. The input lists are in strict label order. -/
import formal.CBindRow
namespace Pattern.CBind
open ProductEnvelope

def exactTag (k : Kind) := decide (tag k = 1 ∨ tag k = 2)

structure Decision where
  queue : Bool
  reject : Bool
  leftEdge : Bool
  advanceLeft : Bool
  advanceRight : Bool
  deriving DecidableEq

def action (a b : Kind) : Ordering → Decision
  | .lt => ⟨false, exactTag b, true, true, false⟩
  | .eq => ⟨true, false, true, true, true⟩
  | .gt => ⟨false, exactTag a, false, false, true⟩

-- A variable has no outgoing edges. C uses a direct pointer link in
-- either orientation, so neither case runs the edge loop.
theorem free_merge {N : Type} (x : Row N) :
    merge ⟨.any,[]⟩ x = some (x,[]) ∧ merge x ⟨.any,[]⟩ = some (x,[]) := by
  obtain ⟨k,xs⟩ := x
  cases xs <;> cases k <;> simp [merge,mix,tag,admits,labels,sweep]

def Ordered (xs : List String) := xs.Pairwise (· < ·)
def Includes (a : Kind) (xs ys : List String) :=
  exactTag a → ∀ l ∈ ys, l ∈ xs

def scan (a b : Kind) : Nat → List String → List String → Bool
  | 0, xs, ys => xs.isEmpty && ys.isEmpty
  | _+1, [], [] => true
  | _+1, [], _::_ => !(action a b .gt).reject
  | _+1, _::_, [] => !(action a b .lt).reject
  | n+1, x::xs, y::ys =>
    if x = y then scan a b n xs ys
    else if x < y then !(action a b .lt).reject && scan a b n xs (y::ys)
    else !(action a b .gt).reject && scan a b n (x::xs) ys

variable {x y : String} {xs ys : List String} {a b : Kind}

theorem missing (h : x < y) (ord : Ordered (y::ys)) : x ∉ y::ys := by
  intro mem
  rcases List.mem_cons.mp mem with rfl|m
  · exact String.lt_irrefl _ h
  exact String.lt_asymm h ((List.pairwise_cons.mp ord).1 x m)

theorem includes_equal (ord : Ordered (x::ys)) :
    Includes a (x::xs) (x::ys) ↔ Includes a xs ys := by
  constructor
  · intro h c l mem
    rcases List.mem_cons.mp (h c l (List.mem_cons_of_mem _ mem)) with rfl|m
    · exact (String.lt_irrefl _ ((List.pairwise_cons.mp ord).1 _ mem)).elim
    exact m
  · intro h c l mem
    exact List.mem_cons.mpr ((List.mem_cons.mp mem).imp_right (h c l))

theorem includes_less (h : x < y) (ord : Ordered (y::ys)) :
    (Includes a (x::xs) (y::ys) ∧ Includes b (y::ys) (x::xs)) ↔
    (exactTag b = false ∧ Includes a xs (y::ys) ∧ Includes b (y::ys) xs) := by
  constructor
  · rintro ⟨p,q⟩
    have no := missing h ord
    refine ⟨Bool.eq_false_iff.mpr (fun c => no (q c x (by simp))),?_,
      fun c l m => q c l (List.mem_cons_of_mem _ m)⟩
    intro c l m
    rcases List.mem_cons.mp (p c l m) with rfl|t
    · contradiction
    exact t
  · rintro ⟨e,p,_⟩
    exact ⟨fun c l m => List.mem_cons_of_mem _ (p c l m),fun c => by simp [c] at e⟩

theorem scan_iff (a b : Kind) (n : Nat) (hx : Ordered xs) (hy : Ordered ys)
    (room : xs.length + ys.length ≤ n) :
    scan a b n xs ys ↔ Includes a xs ys ∧ Includes b ys xs := by
  induction n generalizing xs ys with
  | zero =>
    have e : xs = [] ∧ ys = [] := by simpa using room
    simp [e.1,e.2,scan,Includes]
  | succ n ih =>
    cases xs with
    | nil =>
      cases ys with
      | nil => simp [scan,Includes]
      | cons y ys => cases ha : exactTag a <;> simp [scan,action,Includes,ha] <;> exact ⟨y,by simp⟩
    | cons x xs =>
      cases ys with
      | nil => cases hb : exactTag b <;> simp [scan,action,Includes,hb] <;> exact ⟨x,by simp⟩
      | cons y ys =>
        have p := (List.pairwise_cons.mp hx).2
        have q := (List.pairwise_cons.mp hy).2
        simp only [List.length_cons] at room
        rw [scan]
        split
        · subst y
          rw [ih p q (by omega), includes_equal hy, includes_equal hx]
        rename_i ne
        split
        · rename_i lt
          rw [includes_less lt hy, Bool.and_eq_true, ih p hy (by simp; omega)]
          simp [action]
        · rename_i nlt
          have gt : y < x := String.not_le.mp fun le =>
            ne (String.le_antisymm le (String.not_lt.mp nlt))
          rw [and_comm, includes_less gt hx, Bool.and_eq_true,
            ih hx q (by simp; omega)]
          simp [action, and_comm]

theorem early_exit {N : Type} (x y : Row N)
    (hx : Ordered (labels x.edges)) (hy : Ordered (labels y.edges)) :
    scan x.kind y.kind (x.edges.length + y.edges.length) (labels x.edges) (labels y.edges) =
    (admits x y && admits y x) := by
  have incl (r t : Row N) : Includes r.kind (labels r.edges) (labels t.edges) ↔ admits r t := by
    rw [admits_iff]
    unfold Includes
    cases e : r.kind <;> simp [closed,exactTag,tag]
  exact Bool.eq_iff_iff.mpr (by
    rw [scan_iff _ _ _ hx hy (by simp [labels]), incl, incl, Bool.and_eq_true])

-- The ordering hypothesis is preserved by the edge loop, so a new
-- representative is suitable as either operand of a subsequent merge.
variable {N : Type} {es fs : Edges N} {n : Nat}

private theorem ordered_cons {l : String} (a : ∀ t ∈ labels es, l < t)
    (b : ∀ t ∈ labels fs, l < t) (ih : Ordered (labels (sweep n es fs).edges)) :
    Ordered (l :: labels (sweep n es fs).edges) := by
  refine List.pairwise_cons.mpr ⟨?_,ih⟩
  intro t m
  exact (((sweep_ok n es fs).1 t).mp m).elim (a t) (b t)

private theorem earlier (h : x < y) (ord : Ordered (y::ys)) :
    ∀ t ∈ y::ys, x < t := by
  intro t m
  rcases List.mem_cons.mp m with rfl|mem
  · exact h
  exact String.lt_trans h ((List.pairwise_cons.mp ord).1 t mem)

theorem sweep_ordered (a : Ordered (labels es)) (b : Ordered (labels fs))
    (room : es.length + fs.length ≤ n) : Ordered (labels (sweep n es fs).edges) := by
  induction n generalizing es fs with
  | zero =>
    have e : es = [] ∧ fs = [] := by simpa using room
    simp [sweep,e.1,e.2,labels,Ordered]
  | succ n ih =>
    cases es with
    | nil => simpa [sweep] using b
    | cons x es =>
      cases fs with
      | nil => simpa [sweep] using a
      | cons y fs =>
        obtain ⟨p,h⟩ := List.pairwise_cons.mp a
        obtain ⟨q,j⟩ := List.pairwise_cons.mp b
        simp only [List.length_cons] at room
        rw [sweep]
        split
        · rename_i eq
          exact ordered_cons p (eq.symm ▸ q) (ih h j (by omega))
        rename_i ne
        split
        · rename_i lt
          exact ordered_cons p (earlier lt b) (ih h b (by simp; omega))
        · rename_i nlt
          have gt : y.1 < x.1 := String.not_le.mp fun le =>
            ne (String.le_antisymm le (String.not_lt.mp nlt))
          exact ordered_cons (earlier gt a) q (ih a j (by simp; omega))

theorem merge_ordered {x y z : Row N} {more} (a : Ordered (labels x.edges))
    (b : Ordered (labels y.edges)) (ok : merge x y = some (z,more)) :
    Ordered (labels z.edges) := by
  cases e : mix x.kind y.kind with
  | none => simp [merge,e] at ok
  | some k =>
    by_cases both : admits x y && admits y x
    · have ⟨ab,ba⟩ := Bool.and_eq_true_iff.mp both
      simp [merge,e,ab,ba] at ok
      obtain ⟨rfl,rfl⟩ := ok
      exact sweep_ordered a b (Nat.le_refl _)
    · simp [merge,e,both] at ok

#print axioms free_merge
#print axioms early_exit
#print axioms merge_ordered
end Pattern.CBind
