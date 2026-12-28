/- Finite saturation by merging classes and queuing child equations.
   The reference algorithm checks conflicts at the end. -/
import formal.PatternQuotient

namespace Pattern
open ProductEnvelope
open scoped Classical
noncomputable section

variable {N : Type} {G : Graph N}

structure Enumeration (g : Graph N) where
  nodes : List N
  allNodes : ∀ i, i ∈ nodes
  keys : N → List String
  labels : ∀ i a, a ∈ keys i ↔ g.lists i a

def Enumeration.pairs (d : Enumeration G) :=
  d.nodes.flatMap fun i => d.nodes.map fun j => (i, j)

theorem Enumeration.mem_pairs (d : Enumeration G) (i j : N) : (i, j) ∈ d.pairs :=
  List.mem_flatMap.mpr ⟨i, d.allNodes i, List.mem_map.mpr ⟨j, d.allNodes j, rfl⟩⟩

def weight {A : Type} (xs : List A) (p : A → Prop) : Nat :=
  (xs.filter fun i => decide (p i)).length

theorem shrinks {A : Type} {xs : List A} {p q : A → Prop}
    (sub : ∀ i, p i → q i) {x} (mem : x ∈ xs) (small : ¬p x) (big : q x) :
    weight xs p < weight xs q := by
  let ps := fun i => decide (p i)
  let qs := fun i => decide (q i)
  have eq : (xs.filter qs).filter ps = xs.filter ps := by
    rw [List.filter_filter]
    have hp : (fun i => ps i && qs i) = ps := by
      funext i
      by_cases h : p i
      · simp [ps, qs, h, sub i h]
      · simp [ps, h]
    rw [hp]
  have ss : (xs.filter ps).Sublist (xs.filter qs) := eq ▸ List.filter_sublist
  exact Nat.lt_of_le_of_ne ss.length_le (by
    intro he
    have : x ∈ xs.filter ps := (ss.eq_of_length he).symm ▸ List.mem_filter.mpr
      ⟨mem, decide_eq_true big⟩
    exact small (of_decide_eq_true (List.mem_filter.mp this).2))

/-- Redirect one entire class, leaving all other classes alone. -/
def redirect (s : Setoid N) (x y i : N) := if s.r i x then y else i

def join (s : Setoid N) (x y : N) : Setoid N where
  r i j := s.r (redirect s x y i) (redirect s x y j)
  iseqv := ⟨fun _ => s.iseqv.refl _, s.iseqv.symm, s.iseqv.trans⟩

variable {s : Setoid N} {x y i j : N} {E : List (N × N)}

theorem join_extends (x y) (h : s.r i j) : (join s x y).r i j := by
  change s.r (redirect ..) (redirect ..)
  by_cases hix : s.r i x
  · have hjx := s.iseqv.trans (s.iseqv.symm h) hix
    simpa only [redirect, if_pos hix, if_pos hjx] using s.iseqv.refl y
  · have hjx : ¬s.r j x := fun m => hix (s.iseqv.trans h m)
    simpa only [redirect, if_neg hix, if_neg hjx] using h

theorem joined (s : Setoid N) (x y) : (join s x y).r x y := by
  change s.r (redirect ..) (redirect ..)
  simp [redirect, s.iseqv.refl, ite_self]

theorem new_pair (h : (join s x y).r i j) (old : ¬s.r i j) :
    (join s x y).r i x := by
  by_cases a : s.r i x
  · exact join_extends x y a
  by_cases b : s.r j x
  · exact (join s x y).iseqv.trans h (join_extends x y b)
  · exact (old (by simpa only [join, redirect, if_neg a, if_neg b] using h)).elim

theorem join_forced (r : ∀ a b, s.r a b → Forced G E a b) (e : Forced G E x y)
    (h : (join s x y).r i j) : Forced G E i j := by
  have move (k) : Forced G E k (redirect s x y k) := by
    unfold redirect
    split
    · exact (r _ _ ‹_›).trans e
    · exact .refl _
  exact (move i).trans ((r _ _ h).trans (move j).symm)

def obligations (d : Enumeration G) (t : Setoid N) (x : N) : List (N × N) :=
  d.pairs.flatMap fun (i, j) =>
    if t.r i x ∧ t.r i j then
      (d.keys i).filterMap fun a =>
        if G.lists j a then some (G.child i a, G.child j a) else none
    else []

theorem obligation_iff (d : Enumeration G) (t : Setoid N) (x : N) (p : N × N) :
    p ∈ obligations d t x ↔ ∃ i j a, t.r i x ∧ t.r i j ∧ G.lists i a ∧ G.lists j a ∧
      (G.child i a, G.child j a) = p := by
  unfold obligations
  rw [List.mem_flatMap]
  constructor
  · rintro ⟨⟨i, j⟩, _, mem⟩
    dsimp only at mem
    split at mem
    · rename_i e
      obtain ⟨a, ha, eq⟩ := List.mem_filterMap.mp mem
      split at eq
      · exact ⟨i, j, a, e.1, e.2, (d.labels i a).mp ha, ‹_›, Option.some.inj eq⟩
      · contradiction
    · contradiction
  · rintro ⟨i, j, a, ix, ij, hi, hj, rfl⟩
    refine ⟨(i, j), d.mem_pairs i j, ?_⟩
    simp only [if_pos (And.intro ix ij)]
    exact List.mem_filterMap.mpr ⟨a, (d.labels i a).mpr hi, if_pos hj⟩

def remaining (d : Enumeration G) (s : Setoid N) :=
  weight d.pairs fun p => ¬s.r p.1 p.2

theorem join_decreases (d : Enumeration G) (h : ¬s.r x y) :
    remaining d (join s x y) < remaining d s :=
  shrinks (fun _ neg pos => neg (join_extends _ _ pos)) (d.mem_pairs x y)
    (fun neg => neg (joined s x y)) h

def drain (d : Enumeration G) (s : Setoid N) (todo : List (N × N)) : Setoid N :=
  match todo with
  | [] => s
  | (x, y) :: tail =>
    if s.r x y then drain d s tail
    else
      let t := join s x y
      drain d t (obligations d t x ++ tail)
termination_by (remaining d s, todo.length)
decreasing_by
  · exact Prod.Lex.right _ (Nat.lt_succ_self _)
  · exact Prod.Lex.left _ _ (join_decreases d ‹_›)

def covered (s : Setoid N) (todo : List (N × N)) (i j : N) :=
  s.r i j ∨ (i, j) ∈ todo

structure Invariant (g : Graph N) (eqs : List (N × N)) (s : Setoid N)
    (todo : List (N × N)) : Prop where
  classes : ∀ i j, s.r i j → Forced g eqs i j
  queued : ∀ p ∈ todo, Forced g eqs p.1 p.2
  roots : ∀ p ∈ eqs, covered s todo p.1 p.2
  children : ∀ i j, s.r i j → ∀ a, g.lists i a → g.lists j a →
    covered s todo (g.child i a) (g.child j a)

variable {tail : List (N × N)}

theorem Invariant.skip (inv : Invariant G E s ((x, y) :: tail)) (eq : s.r x y) :
    Invariant G E s tail := by
  have keep {a b} : covered s ((x, y) :: tail) a b → covered s tail a b := by
    rintro (e|h)
    · exact .inl e
    rcases List.mem_cons.mp h with h|h
    · cases h
      exact .inl eq
    · exact .inr h
  exact ⟨inv.classes, fun p hp => inv.queued p (List.mem_cons_of_mem _ hp),
    fun p hp => keep (inv.roots p hp), fun _ _ r _ a b => keep (inv.children _ _ r _ a b)⟩

theorem Invariant.merge (d : Enumeration G) (inv : Invariant G E s ((x, y) :: tail)) :
    Invariant G E (join s x y) (obligations d (join s x y) x ++ tail) := by
  let t := join s x y
  let more := obligations d t x
  have keep {a b} : covered s ((x, y) :: tail) a b → covered t (more ++ tail) a b := by
    rintro (e|h)
    · exact .inl (join_extends x y e)
    rcases List.mem_cons.mp h with h|h
    · cases h
      exact .inl (joined s x y)
    · exact .inr (List.mem_append_right _ h)
  have necessary : ∀ a b, t.r a b → Forced G E a b :=
    fun _ _ h => join_forced inv.classes (inv.queued (x, y) (by simp)) h
  refine ⟨necessary, ?_, fun p hp => keep (inv.roots p hp), ?_⟩
  · intro p hp
    rcases List.mem_append.mp hp with h|h
    · obtain ⟨a, b, l, _, ab, u, v, rfl⟩ := (obligation_iff d t x p).mp h
      exact (necessary a b ab).edge u v
    · exact inv.queued p (List.mem_cons_of_mem _ h)
  · intro a b h l u v
    by_cases old : s.r a b
    · exact keep (inv.children a b old l u v)
    · exact .inr (List.mem_append_left _ ((obligation_iff d t x _).mpr
        ⟨a, b, l, new_pair h old, h, u, v, rfl⟩))

/-- Contradictions can be reported before the worklist empties. Every
    equality established so far is forced in every solution. -/
theorem Invariant.reject (inv : Invariant G E s tail) (bad : ¬Compatible G s)
    {M : Type} {H : Graph M} {f : N → M} : ¬Solves G E H f := by
  intro r
  exact bad ⟨fun i j e => r.compatible.kinds i j (inv.classes i j e),
    fun i j e => r.compatible.labels i j (inv.classes i j e)⟩

theorem Invariant.done (inv : Invariant G E s []) : ∀ i j, s.r i j ↔ Forced G E i j := by
  intro i j
  refine ⟨inv.classes i j, ?_⟩
  intro eq
  induction eq with
  | demand p hp => exact (inv.roots p hp).resolve_right (by simp)
  | refl => exact s.iseqv.refl _
  | symm _ ih => exact s.iseqv.symm ih
  | trans _ _ a b => exact s.iseqv.trans a b
  | edge _ a b ih => exact (inv.children _ _ ih _ a b).resolve_right (by simp)

theorem drain_correct (d : Enumeration G) (s : Setoid N) (todo : List (N × N))
    (inv : Invariant G E s todo) : ∀ i j, (drain d s todo).r i j ↔ Forced G E i j := by
  fun_induction drain d s todo with
  | case1 => rw [drain]; exact inv.done
  | case2 _ _ _ _ eq ih => rw [drain, if_pos eq]; exact ih (inv.skip eq)
  | case3 _ _ _ _ ne _ ih => rw [drain, if_neg ne]; exact ih (inv.merge d)

def discrete (N : Type) : Setoid N := ⟨Eq, ⟨Eq.refl, Eq.symm, Eq.trans⟩⟩

theorem worklist (d : Enumeration G) (eqs : List (N × N)) :
    drain d (discrete N) eqs = least G eqs := by
  have init : Invariant G eqs (discrete N) eqs := by
    constructor
    · rintro _ _ (rfl : _ = _)
      exact .refl _
    · exact Forced.demand
    · exact fun _ hp => .inr hp
    · rintro _ _ (rfl : _ = _) _ _ _
      exact .inl rfl
  have ext {s t : Setoid N} (h : ∀ i j, s.r i j ↔ t.r i j) : s = t := by
    cases s; cases t
    congr 1
    exact funext fun i => funext fun j => propext (h i j)
  exact ext (drain_correct d _ _ init)

#print axioms Invariant.reject
#print axioms worklist
end
end Pattern
