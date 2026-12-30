/- The call schedule comes from the cached visitor, not a guessed stack
   history. Each next or return checks the current arena bytes. The
   verifier quantifies over every permitted choice of allocation base. -/
import formal.CRuleCache

namespace Pattern.CBind.Arena.Frames
open Vec Visit
open FactorHandles (Bits)
open ProductEnvelope (WireFits Fits effective)

inductive Op (I : Type) where
  | hit (i : I)
  | fetch (i : I)
  | push (i : I) (b : Bits)
  | pop (i : I) (b mid : Bits)

variable {I : Type} {g : Layout I} {p m u : State} {d : Nodes I} {v : Desc}
  {env : Loop.Context I} {rows : I → Row I} {t : Program I}
  {todo log : List I} {i : I} {b c : Bits} {xs ys : List Frame}
  {s r : Cache I} {root : Bool} {ops : List (Op I)}

-- Only the root is supplied directly. All nested calls, including
-- cache hits, fetch and advance the caller first.
def fetches (root : Bool) (i : I) : List (Op I) := if root then [] else [.fetch i]

inductive Script (t : Program I) [DecidableEq I] :
    Bool → List I → Bits → Cache I → Bits → Cache I → List (Op I) → Prop where
  | nil {b s} : Script t false [] b s b s []
  | hit {i s rest b tail r after root} : i ∈ s.empty → Script t false rest b s tail r after →
      Script t root (i::rest) b s tail r (fetches root i ++ .hit i :: after)
  | enter {i s b body c mid z inside rest tail r after root} : i ∉ s.empty → (i,b) ∉ s.active → select (t i) b = some (body,c) →
      Script t false body c (s.push i b) mid z inside →
      Script t false rest mid (z.pop i b mid) tail r after →
      Script t root (i::rest) b s tail r
        (fetches root i ++ .push i b :: (inside ++ .pop i b mid :: after))

theorem schedule [DecidableEq I] {fuel : Nat} (root : Bool)
    (one : root → todo ≠ []) (ok : exec t fuel todo b s = some (c,r)) :
    ∃ ops, Script t root todo b s c r ops := by
  induction fuel generalizing root todo b c s r with
  | zero => simp [exec] at ok
  | succ n ih =>
    cases todo with
    | nil =>
      cases root
      · simp [exec] at ok
        obtain ⟨rfl,rfl⟩ := ok
        exact ⟨_,.nil⟩
      exact (one rfl rfl).elim
    | cons i rest =>
      rw [exec] at ok
      split at ok
      · rename_i hit
        obtain ⟨_,next⟩ := ih false (by simp) ok
        exact ⟨_,.hit hit next⟩
      rename_i miss
      split at ok
      · contradiction
      rename_i fresh
      cases step : select (t i) b with
      | none => simp [step] at ok
      | some pair =>
        obtain ⟨body,start⟩ := pair
        cases sub : exec t n body start (s.push i b) with
        | none => simp [step,sub] at ok
        | some pair =>
          obtain ⟨mid,z⟩ := pair
          simp [step,sub] at ok
          obtain ⟨_,inside⟩ := ih false (by simp) sub
          obtain ⟨_,after⟩ := ih false (by simp) ok
          exact ⟨_,.enter miss fresh step inside after⟩

theorem Script.consumes [DecidableEq I] (p : Script t root todo b s c r ops) :
    ∃ pre, b = pre ++ c := by
  induction p with
  | nil => exact ⟨[],rfl⟩
  | hit _ _ ih => exact ih
  | enter _ _ step _ _ ih jh =>
    obtain ⟨x,rfl,_⟩ := selected step
    obtain ⟨y,rfl⟩ := ih
    obtain ⟨z,rfl⟩ := jh
    exact ⟨x ++ y ++ z,by simp⟩

-- A nonempty top is advanced from its current address. A return
-- must recover the rule and both saved counters from an exhausted top.
def Check (g : Layout I) (d : Nodes I) (post : State → Desc → Prop) :
    List (Op I) → State → Desc → Prop
  | [], u, v => post u v
  | .fetch i :: rest, u, v =>
      readsCall g u v i ∧ Check g d post rest (advance u v) v
  | .hit i :: rest, u, v =>
      Linked g u i ∧ field u (g.addr i) 32 = 1 ∧ Check g d post rest u v
  | .push i b :: rest, u, v =>
      let start := g.endBit - b.length
      let z := activate (Visit.enter u d i) (g.addr i) start
      Linked g u i ∧ field u (g.addr i) 32 = 0 ∧
      field u (g.addr i) 28 ≠ start+1 ∧ field u (g.addr i) 24 ≠ 0 ∧ start+1 < 256^4 ∧
      ∀ base, Room frames z v base →
        let out := add frames z v base (pack (g.frame i b))
        Check g d post rest out.1 out.2
  | .pop i b mid :: rest, u, v =>
      let f := top u v
      liveTop u v ∧ f.n = 0 ∧ f.rule = g.addr i ∧ Linked g u i ∧ f.start = g.endBit - b.length ∧
        f.events = 0 ∧ ((f.start = g.endBit - mid.length ∧ f.events = 0) ↔ mid = b) ∧
        Check g d post rest (complete u f (g.endBit - mid.length) 0) (Vec.pop v)

inductive Source (g : Layout I) (m : State) :
    Bool → List I → List Frame → List Frame → Prop where
  | external {i} : Source g m true [i] [] []
  | done {xs} : Source g m false [] xs xs
  | parent {f todo xs} : Pending g m f todo → Source g m false todo (f::xs) (finish f::xs)

variable {post : State → Desc → Prop}

theorem startCall (dec : Loop.Decoded env p d rows)
    (src : Source g m root (i::todo) xs ys) (h : Inv p m d log u v xs)
    (cache : Matches g m u s b)
    (next : ∀ {z w stack}, Source g m false todo stack ys →
      Inv p m d log z w stack → Matches g m z s b → Check g d post ops z w) :
    Check g d post (fetches root i ++ ops) u v := by
  cases src with
  | external => exact next .done h cache
  | parent p =>
    obtain ⟨read,save,safe,rest,endEq⟩ := takeStep dec h p
    exact ⟨read,next (by rw [← endEq]; exact .parent rest) safe (cache.stack h save)⟩

theorem replay [DecidableEq I] (dec : Loop.Decoded env p d rows)
    (built : Built p m g) (table : Table g m t)
    (plan : Script t root todo b s c r ops) (fits : b.length ≤ g.endBit)
    (src : Source g m root todo xs ys) (h : Inv p m d s.log u v xs)
    (cache : Matches g m u s b) (suffix : List (Op I))
    (next : ∀ {z w}, Inv p m d r.log z w ys → Matches g m z r c → Check g d post suffix z w) :
    Check g d post (ops ++ suffix) u v := by
  induction plan generalizing u v xs ys suffix with
  | nil =>
    cases src with
    | done => exact next h cache
    | @parent f _ _ p =>
      have zero : f.n = 0 := p.count
      have eq : finish f = f := by apply Frame.ext <;> simp [finish,zero]
      rw [eq] at next
      exact next h cache
  | @hit i s rest b tail r after root hit _ ih =>
    rw [List.append_assoc]
    apply startCall dec src h cache
    intro state desc stack left safe current
    have link := current.named i hit
    exact ⟨safe.link link,(current.flag link).1.mpr hit,
      ih fits left safe current suffix next⟩
  | @enter i s b body c mid z inside rest tail r after root miss fresh read sub _ ih jh =>
    rw [List.append_assoc]
    apply startCall dec src h cache
    intro state desc stack left safe current
    simp only [List.cons_append,List.append_assoc]
    rw [Check]
    have link := (table.arms i b _ _ read).1
    have limit := table.limit
    refine ⟨safe.link link,(current.flag link).2.mpr miss,
      mt (current.guard link).mp fresh,?_,by omega,?_⟩
    · rw [safe.count table link]
      intro zero
      rw [List.length_eq_zero_iff.mp zero] at read
      simp [select] at read
    intro base room
    have parent := pending built.valid table read
    have entered := safe.enter dec i
    have start := entered.store dec built link (Or.inl rfl : 28 = 28 ∨ 28 = 32)
      (g.endBit - b.length + 1)
    have active := (current.enter dec safe i).push entered
      (Visit.kept dec entered.trace).valid table link fits
    have valid := (Visit.kept dec start.trace).valid
    have ⟨ok,stored,save⟩ := push valid start.stack parent.fit room rfl
    have pushed := start.work ok stored save
    obtain ⟨x,hx,_⟩ := selected read
    have child := (active.stack start save).keep (z := _) (fun _ _ _ _ => rfl) ⟨x,hx⟩
    obtain ⟨y,hy⟩ := sub.consumes
    have le : c.length ≤ g.endBit := by rw [hx,List.length_append] at fits; omega
    have small : mid.length ≤ g.endBit := by rw [hy,List.length_append] at le; omega
    have empty : g.endBit - b.length = g.endBit - mid.length ↔ mid = b := by
      constructor
      · intro eq
        have len : b.length = mid.length := by omega
        rw [hx,hy,List.length_append,List.length_append] at len
        have ex : x = [] := List.length_eq_zero_iff.mp (by omega)
        have ey : y = [] := List.length_eq_zero_iff.mp (by omega)
        simp [hx,hy,ex,ey]
      · intro eq; rw [eq]
    apply ih le (.parent parent) pushed child
    intro a w finished atEnd
    have eq := (peek finished.stack).2.1
    have rule : (top a w).rule = g.addr i := by rw [eq]; rfl
    have test : ((top a w).start = g.endBit - mid.length ∧ (top a w).events = 0) ↔
        mid = b := by simpa [eq,finish,Layout.frame] using empty
    have popped := finished.ret dec built link (show (finish (g.frame i b)).rule = g.addr i from rfl)
      (g.endBit - mid.length) 0
    rw [← eq] at popped
    have updated := atEnd.pop finished (Visit.kept dec finished.trace).valid link rule test
    rw [Check]
    refine ⟨liveTop_of_stack finished.stack,?_,rule,finished.link link,?_,?_,test,
      jh small left popped updated suffix next⟩
    all_goals rw [eq]; rfl

-- No rule storage is needed for the separately parsed signature or for
-- other nodes outside the source graph.
theorem transfer {code : Program I} (walk : Walk code todo b c log)
    (matchAt : ∀ i ∈ log, t i = code i) : Walk t todo b c log := by
  induction walk with
  | nil => exact .nil
  | @call i _ _ _ _ _ _ _ _ step _ _ ih jh =>
    rw [← matchAt i (by simp)] at step
    exact .call step (ih (fun j mem => matchAt j (by simp [mem])))
      (jh (fun j mem => matchAt j (by simp [mem])))

variable [DecidableEq I]

def ReadyToBind (env : Loop.Context I) (d : Nodes I) (rows : I → Row I)
    (root left : I) (u : State) (v : Desc) :=
  v.n = 0 ∧ Loop.Decoded env u d rows ∧
    ∃ limit, ∀ n ≥ limit,
      let r := CBind.run n (CBind.start rows) [(root,left)]
      Loop.Answer env rows [(root,left)] r ∧
      ∀ base, Room (pairs env.node) u Vec.empty base →
        let init := add (pairs env.node) u Vec.empty base (Loop.arguments d root left)
        Loop.Checks env r n (Loop.initial init.1 d) init.2
          (CBind.start rows) [(root,left)]

-- For every finite wire value and suffix, replay starts on an empty
-- KStack. All fetches and returns are checked from the current arena.
-- The resulting graph and byte state are the inputs of the unifier.
theorem visitor {root : I} {value : ProductEnvelope.Value}
    (dec : Loop.Decoded env p d rows) (finite : Enumeration (graph rows))
    (wire : WireFits (graph rows) root value) (tail : Bits) (left : I)
    (built : Built p m g) (table : Table g m t) (size : (payload rows value root ++ tail).length ≤ g.endBit)
    (matchAt : ∀ i, ProductEnvelope.Visits (graph rows) root value i → t i = compile rows i) :
    let input := payload rows value root ++ tail
    ∃ limit r ops, (∀ n ≥ limit, exec t n [root] input {} = some (tail,r)) ∧
      Script t true [root] input {} tail r ops ∧ Sound t r ∧
      graph (adjusted rows r.log) = effective (graph rows) root value ∧
      Fits (graph (adjusted rows r.log)) root value ∧
      Check g d (fun z w => Stable m z ∧ Matches g m z r tail ∧
        (∀ i, Linked g m i → Linked g z i ∧ field z (g.addr i) 28 = 0 ∧
          (field z (g.addr i) 32 = 1 ↔ i ∈ r.empty)) ∧
        ReadyToBind env d (adjusted rows r.log) root left z w) ops m Vec.empty := by
  obtain ⟨log,walk,seen⟩ := traversal (fun i => Loop.unique (dec.normal i)) wire tail
  have path := transfer walk (fun i mem => matchAt i ((seen i).mp mem))
  obtain ⟨r,sound,ext,run⟩ := path.cached (s := {}) (by simp [Sound]) (by simp [Larger])
  obtain ⟨ops,plan⟩ := schedule true (by simp) (run (log.length+1) (by omega))
  have cover : Covers rows r.log root value := fun i _ => by simp [ext.1,seen]
  refine ⟨log.length+1,r,ops,run,plan,sound,effective_graph cover,fitted cover wire,?_⟩
  rw [← List.append_nil ops]
  apply replay dec built table plan size .external (beginStack built.valid built.old) (initial built _)
  intro z w finalState cache
  refine ⟨finalState.stable,cache,fun i l =>
    ⟨finalState.link l,(cache.idle i l).mpr ?_,(cache.flag l).1⟩,
    finalState.stack.length,Visit.decoded dec finalState.trace,
    Visit.bind dec finite finalState.trace root left⟩
  exact fun x mem => List.not_mem_nil (ext.2 (i,x) mem)

#print axioms schedule
#print axioms replay
#print axioms visitor
end Pattern.CBind.Arena.Frames
