/- Active calls and empty-rule caching in k_run_rule. A cursor on a fixed
   tape is represented by its unread suffix. Costs count calls and actions
   before any cache hits. They are proof witnesses only. -/
import formal.CMachine

namespace Boundary.C
open FactorHandles

inductive Trace (t : Code) : Word → Bits → Bits → List Action → Nat → Prop where
  | nil : Trace t [] b b [] 0
  | say : Trace t xs b tail as n → Trace t (.say a :: xs) b tail (a :: as) (n+1)
  | call : readArm t k b = some (body, c) →
      Trace t body c mid as n → Trace t xs mid tail os m →
      Trace t (.call k :: xs) b tail (as ++ os) (n+m+1)

section
variable {t : Code} {L : Layout} {xs : Word} {b c d : Bits} {as os : List Action} {n m : Nat}

theorem Trace.unique (h : Trace t xs b c as n) (j : Trace t xs b d os m) :
    c = d ∧ as = os ∧ n = m := by
  induction h generalizing d os m with
  | nil => cases j; simp
  | say _ ih => cases j with
    | say p => obtain ⟨rfl,rfl,rfl⟩ := ih p; simp
  | call read _ _ ih jh =>
    cases j with
    | call step child after =>
      obtain ⟨rfl,rfl⟩ := Prod.mk.inj (Option.some.inj (read.symm.trans step))
      obtain ⟨rfl,rfl,rfl⟩ := ih child
      obtain ⟨rfl,rfl,rfl⟩ := jh after
      simp

theorem trace_of_play (ok : valid t L) (p : Play L xs b as)
    (dom : Rules.calls (known t) xs) (tail : Bits) :
    ∃ n, Trace t xs (b ++ tail) tail as n := by
  induction p generalizing tail with
  | nil => exact ⟨_, .nil⟩
  | say _ ih =>
    obtain ⟨_,h⟩ := ih dom tail
    exact ⟨_, .say h⟩
  | @call k code body b as xs c os path _ _ ih jh =>
    have ⟨hk, rest⟩ := Bool.and_eq_true_iff.mp dom
    obtain ⟨read, child⟩ := covers ok hk path
    obtain ⟨_, p⟩ := ih child (c ++ tail)
    obtain ⟨_, q⟩ := jh rest tail
    rw [List.append_assoc, List.append_assoc]
    exact ⟨_, .call (read_ok read _) p q⟩

theorem Trace.run (p : Trace t xs b c as n) {S : Type} (act : S → Action → S)
    (fuel : Nat) (ys : Word) (x : S) :
    C.run t act (fuel+n) (xs ++ ys) b x = C.run t act fuel ys c (as.foldl act x) := by
  induction p generalizing fuel ys x with
  | nil => simp
  | say _ ih => simp [C.run, ih]
  | @call k b body c mid as n xs tail os m read _ _ ih jh =>
    rw [Nat.add_succ, Nat.add_comm n m, ← Nat.add_assoc, List.cons_append, C.run, read]
    exact (ih (fuel+m) (xs ++ ys) x).trans (by rw [jh, List.foldl_append])

theorem Trace.play (ok : valid t L) (dom : Rules.calls (known t) xs)
    (p : Trace t xs b c as n) : ∃ u, b = u ++ c ∧ Play L xs u as := by
  let log := fun (acc : List Action) (a : Action) => acc ++ [a]
  have fold (xs acc : List Action) : xs.foldl log acc = acc ++ xs := by
    induction xs generalizing acc with
    | nil => simp
    | cons _ _ ih => simp [ih, log] at *
  have h : C.run t log (1+n) xs b [] = some (c,as) := by
    simpa [C.run, fold] using p.run log 1 [] []
  obtain ⟨u,a,e,f,q⟩ := reflects ok dom h
  exact ⟨u,e,by simpa [f, fold] using q⟩

abbrev Stack := List (Key × Bits)
-- A hit policy can vary with the call stack and cursor. Each hit needs
-- an empty derivation, which is reusable at *any* subsequent cursor.
abbrev Hits := Stack → Key → Bits → Bool
def Sound (L : Layout) (hit : Hits) :=
  ∀ a k b, hit a k b → Play L [.call k] [] []

theorem certify_empty {k} (ok : valid t L) (hk : known t k)
    (p : Trace t [.call k] b b [] n) : Play L [.call k] [] [] := by
  obtain ⟨u,e,q⟩ := p.play ok (by simp [Rules.calls,hk])
  have same : [] ++ b = u ++ b := e
  rw [List.append_cancel_right same]; exact q

end
inductive Guarded (t : Code) (hit : Hits) : Stack → Word → Bits → Bits → List Action → Prop where
  | nil : Guarded t hit a [] b b []
  | say : Guarded t hit a xs b tail as → Guarded t hit a (.say x :: xs) b tail (x :: as)
  | skip : hit a k b → Guarded t hit a xs b tail os → Guarded t hit a (.call k :: xs) b tail os
  | call : hit a k b = false → (k,b) ∉ a → readArm t k b = some (body,c) →
      Guarded t hit ((k,b)::a) body c mid as → Guarded t hit a xs mid tail os →
      Guarded t hit a (.call k :: xs) b tail (as ++ os)

variable {t : Code} {L : Layout} {xs : Word} {b c d : Bits} {as os : List Action} {n m : Nat}
variable {hit : Hits} {a : Stack}

theorem read_children {k body} (ok : valid t L) (hk : known t k)
    (read : readArm t k b = some (body,c)) : Rules.calls (known t) body := by
  simp only [readArm] at read
  split at read
  · contradiction
  rename_i enough
  cases armEq : arm t k (number (b.take (width t k))) with
  | none => simp [armEq] at read
  | some word =>
    have eq : word = body := by simp [armEq] at read; exact read.1
    subst word
    have req : realizes t k (b.take (width t k)) body :=
      ⟨by simp [Nat.min_eq_left (Nat.le_of_not_lt enough)], armEq⟩
    exact (covers ok hk ((exact_path ok hk).1 req)).2

-- Every pending ancestor has strictly larger cost than the work below it.
def Larger (t : Code) (a : Stack) (n : Nat) :=
  ∀ k b, (k,b) ∈ a → ∃ c os m, Trace t [.call k] b c os m ∧ n < m

theorem Larger.shrink (h : Larger t a n) (le : m ≤ n) : Larger t a m := by
  intro k b mem
  obtain ⟨c,os,j,p,_⟩ := h k b mem
  exact ⟨c,os,j,p,by omega⟩

theorem Trace.guard (p : Trace t xs b c as n) (ok : valid t L) (sound : Sound L hit)
    (dom : Rules.calls (known t) xs) (anc : Larger t a n) : Guarded t hit a xs b c as := by
  induction p generalizing a with
  | nil => exact .nil
  | say _ ih => exact .say (ih dom (anc.shrink (by omega)))
  | @call k b body c mid as n xs tail os m read child after ih jh =>
    have ⟨hk, rest⟩ := Bool.and_eq_true_iff.mp dom
    have single : Trace t [.call k] b mid as (n+1) := by
      simpa using Trace.call read child (.nil (b := mid))
    have next := jh rest (anc.shrink (by omega))
    cases e : hit a k b with
    | true =>
      obtain ⟨_,empty⟩ := trace_of_play ok (sound a k b e) (by simp [Rules.calls,hk]) b
      obtain ⟨rfl,rfl,_⟩ := single.unique empty
      exact .skip e next
    | false =>
      have fresh : (k,b) ∉ a := by
        intro mem
        obtain ⟨_,_,_,parent,lt⟩ := anc k b mem
        have eq := (single.unique parent).2.2
        omega
      have inside := read_children ok hk read
      apply Guarded.call e fresh read _ next
      apply ih inside
      intro j z mem
      rcases List.mem_cons.mp mem with eq | old
      · obtain ⟨rfl,rfl⟩ := Prod.mk.inj eq
        exact ⟨_,_,_,single,by omega⟩
      exact anc.shrink (by omega : n ≤ n+m+1) j z old


theorem Trace.append {ys} (h : Trace t xs b c as n) (j : Trace t ys c d os m) :
    ∃ i, Trace t (xs ++ ys) b d (as ++ os) i := by
  induction h with
  | nil => exact ⟨_,j⟩
  | say _ ih =>
    obtain ⟨_,q⟩ := ih j
    exact ⟨_,.say q⟩
  | call read child _ _ ih =>
    obtain ⟨_,q⟩ := ih j
    rw [List.append_assoc]
    exact ⟨_,.call read child q⟩

theorem Guarded.trace (p : Guarded t hit a xs b c as) (ok : valid t L) (sound : Sound L hit)
    (dom : Rules.calls (known t) xs) : ∃ n, Trace t xs b c as n := by
  induction p with
  | nil => exact ⟨_,.nil⟩
  | say _ ih =>
    obtain ⟨_,h⟩ := ih dom
    exact ⟨_,.say h⟩
  | @skip a k b xs tail os cached _ ih =>
    have ⟨hk,rest⟩ := Bool.and_eq_true_iff.mp dom
    obtain ⟨_,h⟩ := ih rest
    obtain ⟨_,skip⟩ := trace_of_play ok (sound _ _ _ cached) (by simp [Rules.calls,hk]) b
    exact skip.append h
  | call _ _ read _ _ ih jh =>
    have ⟨hk,rest⟩ := Bool.and_eq_true_iff.mp dom
    obtain ⟨_,h⟩ := ih (read_children ok hk read)
    obtain ⟨_,j⟩ := jh rest
    exact ⟨_,.call read h j⟩

theorem guarded_iff (ok : valid t L) (sound : Sound L hit) (dom : Rules.calls (known t) xs) :
    Guarded t hit [] xs b c as ↔ ∃ u, b = u ++ c ∧ Play L xs u as := by
  constructor
  · intro p
    obtain ⟨_,h⟩ := p.trace ok sound dom
    exact h.play ok dom
  · rintro ⟨u,rfl,p⟩
    obtain ⟨_,h⟩ := trace_of_play ok p dom c
    exact h.guard ok sound dom (by simp [Larger])

#print axioms certify_empty
#print axioms guarded_iff
end Boundary.C
