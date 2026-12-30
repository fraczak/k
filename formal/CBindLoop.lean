/- Loop refinement, from a populated arena to exhaustion of the worklist
   or rejection. Fuel bounds the number of pops, never allocation size.
   All admitted choices of addresses and record copies are covered. -/
import formal.CBindSupply

namespace Pattern.CBind.Arena.Loop
open Vec Work ProductEnvelope

variable {I N : Type} {env : Context I} {a : Reps I N} {v : Desc}
  {s : Store I} {jobs : Jobs I} {i j : I}

def Discard (m : State) :=
  Valid m ∧ (reset m).1.Nodup ∧ ∀ e b, ¬ Live (reset m).2 e b

theorem discard {m : State} (ok : Valid m) : Discard m :=
  ⟨ok,(reset_ok ok).2.1,(reset_ok ok).2.2.2.2⟩

abbrev Cont (I : Type) :=
  ∀ {M : Type}, [DecidableEq M] → Reps I M → Desc → Store I → Jobs I → Prop

variable [DecidableEq I] [DecidableEq N]

-- Follow the tests in binding.h, reading both kind words from the
-- post-search arena. Only the constructor name needs the logical row.
def branch (env : Context I) (r : Result I) (next : Cont I)
    (a : Reps I N) (v : Desc) (s : Store I) (i j : I) (tail : Jobs I) : Prop :=
  if (a.nodes.obj (a.lead i)).ptr = (a.nodes.obj (a.lead j)).ptr then
    next a (pop v) s tail
  else if a.kind (a.lead i) = 0 then
    next (attach a (a.lead i) (a.lead j)) (pop v) (link s i j (s.atNode j)) tail
  else if a.kind (a.lead j) = 0 then
    next (attach a (a.lead j) (a.lead i)) (pop v) (link s i j (s.atNode i)) tail
  else if a.kind (a.lead i) % 2 ≠ a.kind (a.lead j) % 2 then
    r = .rejected ∧ Discard a.mem
  else
    let x := s.atNode i
    let y := s.atNode j
    let k := if a.kind (a.lead i) < a.kind (a.lead j) then x.kind else y.kind
    let events := done x y
    (∀ e ∈ events, Supplied env e) ∧
    ∃ g : Good a, ∀ base, ∀ room : Supply a.mem 40 base,
      let grant := alloc_ok g.ready.valid (by decide : 0 < 40) room
      let z := joinFresh g grant k i j
      let start : Buffers := ⟨z.mem,Vec.empty,pop v⟩
      Progress env start events ∧
      ∀ last, Run env.node env.label start events last →
        let b := (alloc a.mem 40 base).2
        if success x y then
          let writes := output events
          next (posted z last b) last.work (link s i j ⟨k,writes.edges⟩)
            (writes.more.reverse ++ tail)
        else r = .rejected ∧ Discard (finish last b).mem

-- The worklist descriptor lives on the C stack. Only the second
-- search may use the parent words changed by the first one.
def iteration (env : Context I) (r : Result I) (next : Cont I)
    (a : Reps I N) (v : Desc) (s : Store I) (i j : I) (tail : Jobs I) : Prop :=
  0 < v.n ∧ read (pairs env.node) a.mem v (v.n-1) = some (i,j) ∧
  ∃ t p u q,
    let first := {a with mem := t, parent := p}
    let second := {a with mem := u, parent := q}
    Lookup a i t ∧ Inv env first v s ((i,j)::tail) ∧
    Lookup first j u ∧ Inv env second v s ((i,j)::tail) ∧
    branch env r next second v s i j tail

-- A finite proof tree. At every continuation the next invariant
-- is a conclusion. No intermediate invariants are hypotheses.
def Checks [DecidableEq I] (env : Context I) (r : Result I) (n : Nat) : Cont I :=
  Nat.rec (motive := fun _ => Cont I)
  (fun a v s jobs =>
    Inv env a v s jobs ∧ jobs = [] ∧ v.n = 0 ∧ r = .solved s ∧ Discard a.mem)
  (fun _ next {_} _ a v s jobs =>
    Inv env a v s jobs ∧
    match jobs with
    | [] => v.n = 0 ∧ r = .solved s ∧ Discard a.mem
    | (i,j)::tail => iteration env r next a v s i j tail) n

omit [DecidableEq I] [DecidableEq N] in
theorem variable_row {r : Row I} (ok : Normal r) (zero : tag r.kind = 0) :
    r = ⟨.any,[]⟩ := by
  have free : r.kind = .any := by cases k : r.kind <;> simp_all [tag]
  exact (show r = ⟨r.kind,r.edges⟩ from rfl).trans (by rw [ok.2 free,free])

def Continues [DecidableEq I] (env : Context I) (n : Nat) :=
  ∀ {M : Type} [DecidableEq M] {z : Reps I M} {w t todo}, Inv env z w t todo →
    run n t todo ≠ .timeout → Checks env (run n t todo) n z w t todo

theorem branch_ok {n : Nat} (ih : Continues env n) (h : Inv env a v s ((i,j)::jobs))
    (ends : run (n+1) s ((i,j)::jobs) ≠ .timeout) :
    branch env (run (n+1) s ((i,j)::jobs)) (Checks env (run (n+1) s ((i,j)::jobs)) n)
      a v s i j jobs := by
  have eq : (a.nodes.obj (a.lead i)).ptr = (a.nodes.obj (a.lead j)).ptr ↔
      s.rep i = s.rep j := by
    rw [← h.reps.classes]
    exact ⟨fun e => (layout h.reps.ready).unique _ _ e,
      fun e => congrArg (fun x => (a.nodes.obj x).ptr) e⟩
  unfold branch
  rw [run] at ends ⊢
  by_cases same : s.rep i = s.rep j
  · rw [if_pos same] at ends
    rw [if_pos (eq.mpr same),if_pos same]
    exact ih {h with stack := (pop_ok h.stack).2.2} ends
  rw [if_neg same] at ends
  rw [if_neg (mt eq.mp same),if_neg same,h.reps.kinds i,h.reps.kinds j]
  by_cases l : tag (s.atNode i).kind = 0
  · have ok : merge (s.atNode i) (s.atNode j) = some (s.atNode j,[]) := by
      rw [variable_row (h.normal i) l]; exact (free_merge _).1
    rw [if_pos l]
    rw [ok] at ends ⊢
    exact ih (direct_inv h same (.inl ⟨rfl,rfl⟩)) ends
  rw [if_neg l]
  by_cases r : tag (s.atNode j).kind = 0
  · have ok : merge (s.atNode i) (s.atNode j) = some (s.atNode i,[]) := by
      rw [variable_row (h.normal j) r]; exact (free_merge _).2
    rw [if_pos r]
    rw [ok] at ends ⊢
    exact ih (direct_inv h same (.inr ⟨rfl,rfl⟩)) ends
  rw [if_neg r]
  by_cases diff : tag (s.atNode i).kind % 2 ≠ tag (s.atNode j).kind % 2
  · have bad : merge (s.atNode i) (s.atNode j) = none := by
      simp [merge,mix,l,r,diff]
    rw [if_pos diff,bad]
    exact ⟨rfl,discard h.reps.ready.valid⟩
  rw [if_neg diff]
  let k := if tag (s.atNode i).kind < tag (s.atNode j).kind then
    (s.atNode i).kind else (s.atNode j).kind
  have kind : mix (s.atNode i).kind (s.atNode j).kind = some k := by
    unfold mix
    rw [if_neg l,if_neg r,if_neg diff]
  have nonvar : k ≠ .any := by
    unfold k
    split <;> intro e
    · exact l (by rw [e]; rfl)
    · exact r (by rw [e]; rfl)
  have merged := result _ _ kind (h.normal i).1 (h.normal j).1
  have src := supply_done h i j
  refine ⟨src,h.reps.toGood,?_⟩
  intro base room
  let grant := alloc_ok h.reps.ready.valid (by decide : 0 < 40) room
  refine ⟨progress src _,?_⟩
  intro last steps
  by_cases yes : success (s.atNode i) (s.atNode j) = true
  · rw [if_pos yes] at merged
    simp only [merged,yes,if_true] at ends ⊢
    exact ih (fresh_inv h same kind nonvar grant steps yes) ends
  · rw [if_neg yes] at merged
    obtain ⟨_,_,_,bufs,_⟩ := merge_bytes h.sizes h.reps same kind
      (h.normal i).1 (h.normal j).1 grant h.stack steps
    simp only [merged,if_neg yes]
    exact ⟨True.intro,discard bufs.valid⟩

theorem loop (env : Context I) (n : Nat) : Continues env n := by
  induction n with
  | zero =>
    intro M inst z w t todo h ends
    cases todo with
    | nil => exact ⟨h,rfl,h.stack.length,rfl,discard h.reps.ready.valid⟩
    | cons => exact (ends rfl).elim
  | succ n ih =>
    intro M inst z w t todo h ends
    cases todo with
    | nil => exact ⟨h,h.stack.length,rfl,discard h.reps.ready.valid⟩
    | cons pair tail =>
      obtain ⟨x,y⟩ := pair
      obtain ⟨pos,readTop,_⟩ := pop_ok h.stack
      obtain ⟨m,p,first,h₁⟩ := find_inv h x
      obtain ⟨u,q,second,h₂⟩ := find_inv h₁ y
      exact ⟨h,pos,readTop,m,p,u,q,first,h₁,second,h₂,branch_ok ih h₂ ends⟩

-- With a finite graph there is a single pop bound independent of the
-- page addresses chosen during execution. Correct quantifies over all
-- candidate solutions, including graphs with cycles.
theorem complete {G : Graph I} (d : Enumeration G) (h : Inv env a v s jobs) :
    ∃ n, ∀ m ≥ n, run m s jobs ≠ .timeout ∧ Correct s jobs (run m s jobs) ∧
      Checks env (run m s jobs) m a v s jobs := by
  obtain ⟨n,limit⟩ := terminates d s jobs
  exact ⟨n,fun m le => ⟨limit m le,run_ok m s jobs,loop env m h (limit m le)⟩⟩

#print axioms branch_ok
#print axioms loop
#print axioms complete
end Pattern.CBind.Arena.Loop
