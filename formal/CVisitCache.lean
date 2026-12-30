/- k_run_rule on visit tables. Each rule has one active cursor and an
   empty flag. The visit log records actual entries, including repeated
   entries, in the order expected by the arena invariant. -/
import formal.CVisitGrammar

namespace Pattern.CBind.Arena.Visit
open FactorHandles (Bits)
open ProductEnvelope (Value Visits WireFits Fits effective)
open Loop

variable {I : Type} {t : Program I} {xs path more : List I} {b c d : Bits}

theorem Walk.unique (p : Walk t xs b c path) (q : Walk t xs b d more) :
    c = d ∧ path = more := by
  induction p generalizing d more with
  | nil => cases q; simp
  | call read _ _ ih jh =>
    cases q with
    | call step sub rest =>
      obtain ⟨rfl,rfl⟩ := Prod.mk.inj (Option.some.inj (read.symm.trans step))
      obtain ⟨rfl,rfl⟩ := ih sub
      obtain ⟨rfl,rfl⟩ := jh rest
      simp

theorem selected {arms : List (List I)} (read : select arms b = some (xs,c)) :
    ∃ u, b = u ++ c ∧ ∀ tail, select arms (u ++ tail) = some (xs,tail) := by
  unfold select at read
  dsimp only at read
  split at read
  · contradiction
  rename_i ge
  obtain ⟨word,hit,pair⟩ := Option.map_eq_some.mp read
  obtain ⟨rfl,rfl⟩ := Prod.mk.inj pair
  let w := Boundary.levels arms.length arms.length
  have len : (b.take w).length = w := List.length_take_of_le (Nat.le_of_not_lt ge)
  refine ⟨b.take w,(List.take_append_drop _ _).symm,?_⟩
  intro tail
  change select arms (b.take (Boundary.levels arms.length arms.length) ++ tail) = _
  unfold w at len
  unfold select
  dsimp only
  rw [if_neg (by rw [List.length_append,len]; omega)]
  have take := List.take_left (l₁ := b.take w) (l₂ := tail)
  have drop := List.drop_left (l₁ := b.take w) (l₂ := tail)
  unfold w at take drop
  rw [len] at take drop
  rw [take,drop,hit]; rfl

-- A successful zero-bit call has the same complete derivation at every
-- position, even when the next bits belong to a different field.
theorem Walk.prefixed (p : Walk t xs b c path) :
    ∃ u, b = u ++ c ∧ ∀ tail, Walk t xs (u ++ tail) tail path := by
  induction p with
  | nil => exact ⟨[],rfl,fun _ => .nil⟩
  | call read _ _ ih jh =>
    obtain ⟨u,rfl,step⟩ := selected read
    obtain ⟨v,rfl,child⟩ := ih
    obtain ⟨w,rfl,rest⟩ := jh
    refine ⟨u ++ v ++ w,by simp,fun tail => ?_⟩
    simp only [List.append_assoc]
    exact .call (step _) (child _) (rest _)

theorem Walk.empty (p : Walk t xs b b path) (tail : Bits) : Walk t xs tail tail path := by
  obtain ⟨u,eq,h⟩ := p.prefixed
  have : u = [] := by simpa using (congrArg List.length eq).symm
  subst u
  exact h tail

structure Cache (I : Type) where
  empty : List I := []
  log : List I := []
  active : List (I × Bits) := []

variable [DecidableEq I]

def Cache.push (s : Cache I) (i : I) (b : Bits) : Cache I :=
  {s with log := i::s.log, active := (i,b)::s.active.filter (fun e => e.1 != i)}

def Cache.pop (s : Cache I) (i : I) (b mid : Bits) : Cache I :=
  {s with
    empty := if mid = b then i::s.empty else s.empty.filter (· != i),
    active := s.active.filter (fun e => e.1 != i)}

-- The cursor is the unread suffix. Fuel bounds recursion in Lean only.
-- A call executes the selected word and then the rest of the caller.
def exec (t : Program I) : Nat → List I → Bits → Cache I → Option (Bits × Cache I)
  | 0, _, _, _ => none
  | _+1, [], b, s => some (b,s)
  | n+1, i::rest, b, s =>
    if i ∈ s.empty then exec t n rest b s
    else if (i,b) ∈ s.active then none
    else do
      let (body,c) ← select (t i) b
      let (mid,r) ← exec t n body c (s.push i b)
      exec t n rest mid (r.pop i b mid)

-- Every skipped subtree is already accounted for in the actual log.
def Sound (t : Program I) (s : Cache I) :=
  ∀ i ∈ s.empty, ∃ log, (∀ b, Walk t [i] b b log) ∧ ∀ j ∈ log, j ∈ s.log

def Larger (t : Program I) (s : Cache I) (n : Nat) :=
  ∀ i b, (i,b) ∈ s.active → ∃ mid log, Walk t [i] b mid log ∧ n < log.length

def Extends (s r : Cache I) (path : List I) :=
  (∀ j, j ∈ r.log ↔ j ∈ path ∨ j ∈ s.log) ∧ ∀ e ∈ r.active, e ∈ s.active

-- A pending call has a strictly larger derivation than its body.
-- Determinism therefore rules out a return to its exact starting cursor.
theorem Walk.cached (p : Walk t xs b c path) {s : Cache I}
    (ok : Sound t s) (anc : Larger t s path.length) :
    ∃ r, Sound t r ∧ Extends s r path ∧
      ∀ fuel > path.length, exec t fuel xs b s = some (c,r) := by
  induction p generalizing s with
  | nil =>
    refine ⟨s,ok,⟨by simp,fun _ h => h⟩,?_⟩
    rintro (_|n) h
    · contradiction
    rfl
  | @call i b body c mid inside rest tail after read sub _ ih jh =>
    have single := Walk.one read sub
    simp only [List.length_cons,List.length_append] at anc ⊢
    by_cases hit : i ∈ s.empty
    · obtain ⟨log,replay,seen⟩ := ok i hit
      obtain ⟨rfl,rfl⟩ := single.unique (replay b)
      have smaller : Larger t s after.length := by
        intro j d active
        obtain ⟨m,l,w,gt⟩ := anc j d active
        exact ⟨m,l,w,by omega⟩
      obtain ⟨r,sound,ext,run⟩ := jh ok smaller
      refine ⟨r,sound,⟨?_,ext.2⟩,?_⟩
      · intro j
        rw [ext.1,← List.cons_append,List.mem_append,or_assoc,
          or_iff_right_of_imp (fun h => Or.inr (seen j h))]
      rintro (_|n) enough
      · omega
      rw [exec,if_pos hit]
      exact run _ (by omega)
    have fresh : (i,b) ∉ s.active := by
      intro active
      obtain ⟨m,l,w,gt⟩ := anc i b active
      rw [← (single.unique w).2,List.length_cons] at gt
      omega
    have pushed : Sound t (s.push i b) := by
      intro j cached
      obtain ⟨log,replay,seen⟩ := ok j cached
      exact ⟨log,replay,fun k h => List.mem_cons_of_mem _ (seen k h)⟩
    have inner : Larger t (s.push i b) inside.length := by
      intro j d active
      rcases List.mem_cons.mp active with eq|prev
      · obtain ⟨rfl,rfl⟩ := Prod.mk.inj eq
        exact ⟨_,_,single,by simp⟩
      obtain ⟨m,l,w,gt⟩ := anc j d (List.mem_filter.mp prev).1
      exact ⟨m,l,w,by omega⟩
    obtain ⟨u,safe,ext,first⟩ := ih pushed inner
    have popped : Sound t (u.pop i b mid) := by
      intro j cached
      simp only [Cache.pop] at cached ⊢
      split at cached
      · rename_i eq
        rcases List.mem_cons.mp cached with rfl|old
        · subst mid
          refine ⟨_,single.empty,fun k seen => (ext.1 k).mpr ?_⟩
          rcases List.mem_cons.mp seen with rfl|h
          · exact .inr (by simp [Cache.push])
          exact .inl h
        exact safe j old
      exact safe j (List.mem_filter.mp cached).1
    have old : ∀ e ∈ (u.pop i b mid).active, e ∈ s.active := by
      intro e h
      obtain ⟨mem,ne⟩ := List.mem_filter.mp h
      rcases List.mem_cons.mp (ext.2 e mem) with rfl|prev
      · simp at ne
      exact (List.mem_filter.mp prev).1
    have outer : Larger t (u.pop i b mid) after.length := by
      intro j d active
      obtain ⟨m,l,w,gt⟩ := anc j d (old _ active)
      exact ⟨m,l,w,by omega⟩
    obtain ⟨r,sound,done,last⟩ := jh popped outer
    refine ⟨r,sound,⟨?_,fun e h => old _ (done.2 e h)⟩,?_⟩
    · intro j
      simp only [done.1,Cache.pop,ext.1,Cache.push,List.mem_cons,List.mem_append]
      simp only [or_assoc,or_comm,or_left_comm]
    rintro (_|n) enough
    · omega
    rw [exec,if_neg hit,if_neg fresh,read]
    simpa [first n (by omega)] using last n (by omega)

#print axioms Walk.cached

variable {rows : I → Row I} {root : I} {v : Value} {env : Context I} {m : State}
  {d : Nodes I}

-- Start with fresh rules. No hypothesis about the set of visited nodes.
theorem coverage (unique : ∀ i, (labels (rows i).edges).Nodup)
    (wire : WireFits (graph rows) root v) (tail : Bits) :
    ∃ limit r, (∀ fuel ≥ limit, exec (compile rows) fuel [root]
        (payload rows v root ++ tail) {} = some (tail,r)) ∧
      r.active = [] ∧ (∀ j, j ∈ r.log ↔ Visits (graph rows) root v j) := by
  obtain ⟨log,p,seen⟩ := traversal unique wire tail
  obtain ⟨r,_,ext,run⟩ := p.cached (s := {}) (by simp [Sound]) (by simp [Larger])
  refine ⟨log.length+1,r,run,?_,?_⟩
  · exact List.eq_nil_iff_forall_not_mem.mpr (fun e h => List.not_mem_nil (ext.2 e h))
  simp [ext.1,seen]

def replay (d : Nodes I) (m : State) : List I → State
  | [] => m
  | i::xs => enter (replay d m xs) d i

omit [DecidableEq I] in
theorem replay_trace (d : Nodes I) (m : State) (xs : List I) :
    Trace m d xs (replay d m xs) := by
  induction xs with
  | nil => exact .begin
  | cons i _ ih => exact .call i ih

-- With no reachable open products k_execute can leave the original rows
-- alone. Otherwise the witness cursor is private to the visitor.
def witness (enabled : Bool) (t : Program I) (fuel : Nat) (root : I) (input : Bits) :=
  if enabled then (exec t fuel [root] input {}).map (fun r => r.2.log)
  else some []

theorem prepare (h : Decoded env m d rows) (wire : WireFits (graph rows) root v)
    (tail : Bits) (enabled : Bool)
    (flag : ∀ j, Visits (graph rows) root v j → (rows j).kind = .openProduct → enabled) :
    ∃ limit xs, (∀ fuel ≥ limit, witness enabled (compile rows) fuel root
        (payload rows v root ++ tail) = some xs) ∧
      graph (adjusted rows xs) = effective (graph rows) root v ∧
      Fits (graph (adjusted rows xs)) root v ∧
      Decoded env (replay d m xs) d (adjusted rows xs) ∧
      ∀ u, Trace m d xs u → Decoded env u d (adjusted rows xs) := by
  suffices ∃ limit xs, (∀ fuel ≥ limit, witness enabled (compile rows) fuel root
      (payload rows v root ++ tail) = some xs) ∧ Covers rows xs root v by
    obtain ⟨limit,xs,run,seen⟩ := this
    exact ⟨limit,xs,run,effective_graph seen,fitted seen wire,
      decoded h (replay_trace d m xs),fun _ tr => decoded h tr⟩
  cases enabled with
  | false =>
    refine ⟨0,[],fun _ _ => rfl,fun j op => ?_⟩
    simp [show ¬Visits (graph rows) root v j from fun v => Bool.false_ne_true (flag j v op)]
  | true =>
    obtain ⟨limit,r,run,_,seen⟩ := coverage (fun i => Loop.unique (h.normal i)) wire tail
    exact ⟨limit,r.log,fun fuel ge => by simp [witness,run fuel ge],fun i _ => seen i⟩

#print axioms coverage
#print axioms prepare
end Pattern.CBind.Arena.Visit
