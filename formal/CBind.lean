/- Representative-based unification. Store.rep is the result of find on
   each original node. Fresh C representatives can use either old name
   since only equality of pointers is observable. -/
import formal.CBindRow
import formal.PatternWorklist

namespace Pattern.CBind
open ProductEnvelope

structure Store (N : Type) where
  rep : N → N
  row : N → Row N

variable {N T : Type}

def Store.atNode (s : Store N) (i : N) := s.row (s.rep i)
def Constant (s : Store N) (f : N → T) :=
  ∀ i j, s.rep i = s.rep j → f i = f j

def Sat (s : Store N) (todo : Jobs N) (U : Graph T) (f : N → T) :=
  Constant s f ∧ (∀ i, Allows U f (f i) (s.atNode i)) ∧ Agrees f todo

def start (g : N → Row N) : Store N := ⟨id,g⟩

theorem initial_iff {g : N → Row N} (unique : ∀ i, (labels (g i).edges).Nodup)
    (todo : Jobs N) (U : Graph T) (f : N → T) :
    Solves (graph g) todo U f ↔ Sat (start g) todo U f := by
  have h : Constant (start g) f := fun _ _ eq => congrArg f eq
  rw [Sat, and_iff_right h, Solves, hom_iff unique]
  rfl

variable [DecidableEq N] {s : Store N} {U : Graph T} {f : N → T}
  {x y : N} {tail more : Jobs N} {r : Row N}

-- The logical update is the same for a direct link and for allocation
-- of a third, fresh representative. Edges are never relabelled here.
def link (s : Store N) (x y : N) (r : Row N) : Store N :=
  ⟨fun i => if s.rep i = s.rep x then s.rep y else s.rep i,
   fun j => if j = s.rep y then r else s.row j⟩

theorem link_eq {i j} (h : s.rep i = s.rep j) :
    (link s x y r).rep i = (link s x y r).rep j := by simp [link,h]

theorem link_node (i : N) :
    (link s x y r).atNode i =
      if s.rep i = s.rep x ∨ s.rep i = s.rep y then r else s.atNode i := by
  by_cases h : s.rep i = s.rep x <;> simp [Store.atNode, link, h]

theorem constant_iff :
    Constant (link s x y r) f ↔ Constant s f ∧ f x = f y := by
  constructor
  · intro h
    exact ⟨fun _ _ same => h _ _ (link_eq same), h x y (by simp [link])⟩
  · rintro ⟨old,eq⟩ i j same
    simp only [link] at same
    split at same <;> split at same
    · exact old i j (by simp_all)
    · exact (old i x ‹_›).trans (eq.trans (old y j same))
    · exact (old i y same).trans (eq.symm.trans (old j x ‹_›).symm)
    · exact old i j same

omit [DecidableEq N] in
theorem skip (eq : s.rep x = s.rep y) :
    Sat s ((x,y)::tail) U f ↔ Sat s tail U f := by
  simp only [Sat, Agrees, List.forall_mem_cons]
  exact ⟨fun h => ⟨h.1,h.2.1,h.2.2.2⟩,fun h => ⟨h.1,h.2.1,h.1 _ _ eq,h.2.2⟩⟩

omit [DecidableEq N] in
theorem conflict (bad : merge (s.atNode x) (s.atNode y) = none) :
    ¬Sat s ((x,y)::tail) U f := by
  rintro ⟨_,rows,jobs⟩
  have eq : f x = f y := jobs (x,y) (by simp)
  obtain ⟨_,_,h,_⟩ := (merge_iff _ _ U f (f x)).mp ⟨rows x, eq.symm ▸ rows y⟩
  rw [bad] at h
  contradiction

theorem advance (step : merge (s.atNode x) (s.atNode y) = some (r,more)) :
    Sat s ((x,y)::tail) U f ↔ Sat (link s x y r) (more ++ tail) U f := by
  have m : (Allows U f (f x) (s.atNode x) ∧ Allows U f (f x) (s.atNode y)) ↔
      Allows U f (f x) r ∧ Agrees f more := by
    rw [merge_iff, step]
    constructor
    · rintro ⟨r',j',e,h⟩
      obtain ⟨rfl,rfl⟩ := Prod.mk.inj (Option.some.inj e)
      exact h
    exact fun h => ⟨_,_,rfl,h⟩
  constructor
  · rintro ⟨old,rows,jobs⟩
    have eq : f x = f y := jobs (x,y) (by simp)
    obtain ⟨merged,extra⟩ := m.mp ⟨rows x,eq.symm ▸ rows y⟩
    refine ⟨constant_iff.mpr ⟨old,eq⟩, ?_, ?_⟩
    · intro i
      rw [link_node]
      split
      · rename_i same
        have e : f i = f x := same.elim (old i x) (fun h => (old i y h).trans eq.symm)
        rw [e]; exact merged
      exact rows i
    · intro p hp
      exact (List.mem_append.mp hp).elim (extra p) (fun h => jobs p (List.mem_cons_of_mem _ h))
  · rintro ⟨new,rows,jobs⟩
    obtain ⟨old,eq⟩ := constant_iff.mp new
    have hx : Allows U f (f x) r := by simpa [link_node] using rows x
    obtain ⟨a,b⟩ := m.mpr ⟨hx, fun p h => jobs p (List.mem_append_left _ h)⟩
    refine ⟨old, ?_, ?_⟩
    · intro i
      by_cases ix : s.rep i = s.rep x
      · rw [old i x ix, Store.atNode, ix]; exact a
      by_cases iy : s.rep i = s.rep y
      · rw [old i y iy, ← eq, Store.atNode, iy]; exact b
      simpa [link_node,ix,iy] using rows i
    · intro p hp
      rcases List.mem_cons.mp hp with rfl|h
      · exact eq
      exact jobs p (List.mem_append_right _ h)

inductive Result (N : Type) where
  | solved (s : Store N)
  | rejected
  | timeout

-- A timeout never certifies rejection. Structural recursion lets the
-- kernel reduce concrete verification conditions without native code.
def run : Nat → Store N → Jobs N → Result N
  | _, s, [] => .solved s
  | 0, _, _::_ => .timeout
  | n+1, s, (x,y)::tail =>
    if s.rep x = s.rep y then run n s tail
    else match merge (s.atNode x) (s.atNode y) with
      | none => .rejected
      | some (r,more) => run n (link s x y r) (more ++ tail)

def Correct (s : Store N) (jobs : Jobs N) : Result N → Prop
  | .timeout => True
  | .rejected => ∀ {T : Type} (U : Graph T) (f : N → T), ¬Sat s jobs U f
  | .solved t => ∀ {T : Type} (U : Graph T) (f : N → T), Sat s jobs U f ↔ Sat t [] U f

omit [DecidableEq N] in
theorem transfer {s t : Store N} {a b : Jobs N} {v}
    (eq : ∀ {M : Type} (U : Graph M) (f : N → M), Sat s a U f ↔ Sat t b U f)
    (p : Correct t b v) : Correct s a v := by
  cases v with
  | timeout => trivial
  | rejected => exact fun _ _ h => p _ _ ((eq _ _).mp h)
  | solved _ => exact fun _ _ => (eq _ _).trans (p _ _)

theorem run_ok (n : Nat) (s : Store N) (jobs : Jobs N) :
    Correct s jobs (run n s jobs) := by
  induction n generalizing s jobs with
  | zero => cases jobs <;> simp [run,Correct]
  | succ n ih =>
    cases jobs with
    | nil => simp [run,Correct]
    | cons p rest =>
      obtain ⟨i,j⟩ := p
      rw [run]
      split
      · rename_i same
        exact transfer (fun _ _ => skip same) (ih s rest)
      split
      · rename_i h
        exact fun _ _ => conflict h
      · rename_i r more h
        exact transfer (fun _ _ => advance h) (ih _ _)


-- Every proper link removes at least one separated pair. A skipped
-- equation strictly shortens the worklist, even in a cyclic graph.
variable {G : Graph N}
noncomputable def separated (d : Enumeration G) (s : Store N) :=
  weight d.pairs fun p => s.rep p.1 ≠ s.rep p.2

theorem decreases (d : Enumeration G) (ne : s.rep x ≠ s.rep y) :
    separated d (link s x y r) < separated d s :=
  shrinks (fun _ small eq => small (link_eq eq)) (d.mem_pairs x y)
    (fun diff => diff (by simp [link])) ne

theorem terminates (d : Enumeration G) (s : Store N) (jobs : Jobs N) :
    ∃ n, ∀ m ≥ n, run m s jobs ≠ .timeout := by
  match jobs with
  | [] => exact ⟨0, fun _ _ => by simp [run]⟩
  | (i,j)::rest =>
    by_cases eq : s.rep i = s.rep j
    · obtain ⟨n,h⟩ := terminates d s rest
      refine ⟨n+1, ?_⟩
      rintro (_|m) hm
      · omega
      simpa [run,eq] using h m (by omega)
    cases e : merge (s.atNode i) (s.atNode j) with
    | none =>
      refine ⟨1, ?_⟩
      rintro (_|m) hm
      · omega
      simp [run,eq,e]
    | some pair =>
      obtain ⟨a,extra⟩ := pair
      obtain ⟨n,h⟩ := terminates d (link s i j a) (extra ++ rest)
      refine ⟨n+1, ?_⟩
      rintro (_|m) hm
      · omega
      simpa [run,eq,e] using h m (by omega)
termination_by (separated d s, jobs.length)
decreasing_by
  · exact Prod.Lex.right _ (Nat.lt_succ_self _)
  · exact Prod.Lex.left _ _ (decreases d ‹_›)

#print axioms run_ok
#print axioms terminates
end Pattern.CBind
