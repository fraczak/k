/- k_build scans the growing rule vector once. Calls are emitted at the
   point where a child is interned, including calls back to the current
   rule. A subsequent rehash must preserve every such index. -/
import formal.CRuleIntern
import formal.PatternOrder

namespace Pattern.CBind.Intern

variable {I : Type} [DecidableEq I] {p q r : Pool I} {hash : I → Nat}

def Extends (p q : Pool I) := ∀ (j : Nat) i, p.keys[j]? = some i → q.keys[j]? = some i

omit [DecidableEq I] in
theorem Extends.trans (a : Extends p q) (b : Extends q r) : Extends p r :=
  fun j i e => b j i (a j i e)

omit [DecidableEq I] in
theorem Extends.mem (a : Extends p q) {i : I} (h : i ∈ p.keys) : i ∈ q.keys := by
  obtain ⟨j,e⟩ := List.mem_iff_getElem?.mp h
  exact List.mem_of_getElem? (a j i e)

-- The numeric results of calls can be read against any later prefix extension.
structure Emits {A : Type} (hash : I → Nat) (p q : Pool I) (xs : List I)
    (out : A) (code : (I → Nat) → A) : Prop where
  ok : Ok hash q
  keep : Extends p q
  members : ∀ i, i ∈ q.keys ↔ i ∈ p.keys ∨ i ∈ xs
  refs : ∀ r, Ok hash r → Extends q r → out = code (fun k => idx k r.keys)

theorem one (ok : Ok hash p) (i : I) :
    Emits hash p (intern hash p i).1 [i] (intern hash p i).2 (fun f => f i) := by
  obtain ⟨valid,hit,keys⟩ := intern_ok ok i
  change (intern hash p i).1.keys = (if i ∈ p.keys then p.keys else p.keys ++ [i]) at keys
  refine ⟨valid,?_,?_,fun _ later keep => (get_idx later.unique (keep _ _ hit)).symm⟩
  · intro j k e
    rw [keys]
    split
    · exact e
    · rw [List.getElem?_append_left (List.getElem?_eq_some_iff.mp e).choose,e]
  intro k
  rw [keys]
  split
  · rename_i h
    simp only [List.mem_singleton]
    exact ⟨Or.inl,fun v => v.elim id (fun eq => eq.symm ▸ h)⟩
  · exact List.mem_append

theorem cons {A : Type} {a : A} {as : List A} {f : (I → Nat) → A}
    {g : (I → Nat) → List A} {xs ys : List I}
    (first : Emits hash p q xs a f) (next : Emits hash q r ys as g) :
    Emits hash p r (xs ++ ys) (a::as) (fun h => f h :: g h) := by
  refine ⟨next.ok,first.keep.trans next.keep,fun i => ?_,?_⟩
  · rw [next.members,first.members,List.mem_append,or_assoc]
  · intro s ok keep
    rw [first.refs s ok (next.keep.trans keep),next.refs s ok keep]

theorem nil {A : Type} (ok : Ok hash p) :
    Emits hash p p [] ([] : List A) (fun _ => []) :=
  ⟨ok,fun _ _ => id,by simp,fun _ _ _ => rfl⟩

def emit (hash : I → Nat) (p : Pool I) : List I → Pool I × List Nat
  | [] => (p,[])
  | i::xs =>
    let (q,j) := intern hash p i
    let (r,js) := emit hash q xs
    (r,j::js)

theorem emit_ok (ok : Ok hash p) (xs : List I) :
    Emits hash p (emit hash p xs).1 xs (emit hash p xs).2 (fun f => xs.map f) := by
  induction xs generalizing p with
  | nil => exact nil ok
  | cons i xs ih =>
    have h := one ok i
    exact cons h (ih h.ok)

abbrev Arms (I : Type) := List (List I)
def define (hash : I → Nat) (p : Pool I) : Arms I → Pool I × Arms Nat
  | [] => (p,[])
  | xs::more =>
    let (q,js) := emit hash p xs
    let (r,rest) := define hash q more
    (r,js::rest)

theorem define_ok (ok : Ok hash p) (arms : Arms I) :
    Emits hash p (define hash p arms).1 arms.flatten (define hash p arms).2
      (fun f => arms.map (List.map f)) := by
  induction arms generalizing p with
  | nil => exact nil ok
  | cons xs more ih =>
    have h := emit_ok ok xs
    exact cons h (ih h.ok)

structure Output (I : Type) where
  pool : Pool I
  built : Nat
  calls : I → Arms Nat

variable {code : I → Arms I} {root : I} {s : Output I}

inductive Reached (code : I → Arms I) (root : I) : I → Prop where
  | start : Reached code root root
  | call {i k} : Reached code root i → k ∈ (code i).flatten → Reached code root k

structure Progress (hash : I → Nat) (code : I → Arms I) (root : I) (s : Output I) : Prop where
  ok : Ok hash s.pool
  bound : s.built ≤ s.pool.keys.length
  start : root ∈ s.pool.keys
  sound : ∀ i ∈ s.pool.keys, Reached code root i
  done : ∀ j i, j < s.built → s.pool.keys[j]? = some i →
    (∀ k ∈ (code i).flatten, k ∈ s.pool.keys) ∧
    ∀ r, Ok hash r → Extends s.pool r →
      s.calls i = (code i).map (List.map (fun k => idx k r.keys))

def step (hash : I → Nat) (code : I → Arms I) (s : Output I) (i : I) : Output I :=
  let (q,arms) := define hash s.pool (code i)
  ⟨q,s.built+1,fun k => if k = i then arms else s.calls k⟩

theorem advance (inv : Progress hash code root s) {i : I}
    (cur : s.pool.keys[s.built]? = some i) : Progress hash code root (step hash code s i) := by
  have out := define_ok inv.ok (code i)
  have hit := out.keep _ _ cur
  have src := inv.sound i (List.mem_of_getElem? cur)
  refine ⟨out.ok,(List.getElem?_eq_some_iff.mp hit).choose,out.keep.mem inv.start,?_,?_⟩
  · intro k mem
    exact ((out.members k).mp mem).elim (inv.sound k) (Reached.call src)
  · intro j k lt e
    change j < s.built+1 at lt
    by_cases eq : j = s.built
    · subst j
      obtain rfl := Option.some.inj (e.symm.trans hit)
      exact ⟨fun a mem => (out.members a).mpr (.inr mem),fun r ok keep => by
        simp only [step,if_true]; exact out.refs r ok keep⟩
    have small : j < s.built := by omega
    have old := List.getElem?_eq_getElem (l := s.pool.keys) (Nat.lt_of_lt_of_le small inv.bound)
    have same := Option.some.inj (e.symm.trans (out.keep _ _ old))
    rw [← same] at old
    have ne : k ≠ i := fun yes => eq ((get_idx inv.ok.unique old).symm.trans
      (by rw [yes,get_idx inv.ok.unique cur]))
    obtain ⟨closed,refs⟩ := inv.done j k small old
    refine ⟨fun a mem => out.keep.mem (closed a mem),fun r ok keep => ?_⟩
    simp only [step,if_neg ne]
    exact refs r ok (out.keep.trans keep)

def loop (hash : I → Nat) (code : I → Arms I) (s : Output I) : Nat → Output I
  | 0 => s
  | n+1 => match s.pool.keys[s.built]? with
    | none => s
    | some i => loop hash code (step hash code s i) n

theorem finish (all : List I) (covers : ∀ i, i ∈ all) (inv : Progress hash code root s)
    (fuel : Nat) (room : all.length ≤ s.built + fuel) :
    let t := loop hash code s fuel
    Progress hash code root t ∧ t.built = t.pool.keys.length := by
  induction fuel generalizing s with
  | zero =>
    have bound : s.pool.keys.length ≤ (all.map (fun i => idx i s.pool.keys)).length := by
      apply Refine.lowerBound
      intro j lt
      exact List.mem_map.mpr ⟨_,covers _,get_idx inv.ok.unique (List.getElem?_eq_getElem lt)⟩
    rw [List.length_map] at bound
    exact ⟨inv,Nat.le_antisymm inv.bound (by simp only [loop]; omega)⟩
  | succ n ih =>
    rw [loop]
    cases e : s.pool.keys[s.built]? with
    | none => exact ⟨inv,Nat.le_antisymm inv.bound (List.getElem?_eq_none_iff.mp e)⟩
    | some i => exact ih (advance inv e) (by simp only [step]; omega)

def build (hash : I → Nat) (code : I → Arms I) (root : I) (fuel : Nat) :=
  loop hash code ⟨(intern hash (zero root 0) root).1,0,fun _ => []⟩ fuel

theorem complete (hash : I → Nat) (code : I → Arms I) (root : I)
    (all : List I) (covers : ∀ i, i ∈ all) :
    let t := build hash code root all.length
    Progress hash code root t ∧ t.built = t.pool.keys.length := by
  have start := one (zero_ok hash root 0) root
  apply finish all covers _ _ (Nat.le_add_left _ _)
  refine ⟨start.ok,Nat.zero_le _,(start.members root).mpr (.inr (by simp)),?_,?_⟩
  · intro i mem
    have eq : i = root := by simpa [zero] using (start.members i).mp mem
    exact eq.symm ▸ Reached.start
  · exact fun _ _ h => False.elim (Nat.not_lt_zero _ h)

theorem produced (inv : Progress hash code root s) (endAt : s.built = s.pool.keys.length)
    {i : I} (mem : i ∈ s.pool.keys) :
    (∀ k ∈ (code i).flatten, k ∈ s.pool.keys) ∧
    s.calls i = (code i).map (List.map (fun k => idx k s.pool.keys)) := by
  obtain ⟨j,e⟩ := List.mem_iff_getElem?.mp mem
  obtain ⟨closed,refs⟩ := inv.done j i (endAt.symm ▸ (List.getElem?_eq_some_iff.mp e).choose) e
  exact ⟨closed,refs _ inv.ok (fun _ _ => id)⟩

theorem exact_keys (inv : Progress hash code root s) (endAt : s.built = s.pool.keys.length)
    (i : I) : i ∈ s.pool.keys ↔ Reached code root i := by
  refine ⟨inv.sound i,fun h => ?_⟩
  induction h with
  | start => exact inv.start
  | call _ mem ih => exact (produced inv endAt ih).1 _ mem

#print axioms complete
#print axioms produced
#print axioms exact_keys
end Pattern.CBind.Intern
