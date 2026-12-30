/- Small-step interpreter for observed C productions. The concatenated
   stack lists the unprocessed suffix of each frame, innermost first.
   A whole ordinal is consumed before executing any action in its arm. -/
import formal.CGrammar

namespace Boundary.C
open FactorHandles

def readArm (t : Code) (k : Key) (bits : Bits) : Option (Word × Bits) := do
  let w := width t k
  if bits.length < w then none else
    return (← arm t k (number (bits.take w)), bits.drop w)

def run {S : Type} (t : Code) (act : S → Action → S) :
    Nat → Word → Bits → S → Option (Bits × S)
  | 0, _, _, _ => none
  | _+1, [], bits, x => some (bits,x)
  | n+1, .say a :: rest, bits, x => run t act n rest bits (act x a)
  | n+1, .call k :: rest, bits, x => do
    let (word, tail) ← readArm t k bits
    run t act n (word ++ rest) tail x

variable {t : Code} {L : Layout} {S : Type} {act : S → Action → S}

theorem read_ok {k b body} (h : realizes t k b body) (tail : Bits) :
    readArm t k (b ++ tail) = some (body, tail) := by
  simp [readArm, ← h.1, h.2, show ¬b.length + tail.length < b.length by omega]

theorem follow {word b as} (ok : valid t L) (p : Play L word b as)
    (dom : Rules.calls (known t) word) (act : S → Action → S) :
    ∃ steps, ∀ n xs tail x,
      run t act (n + steps) (word ++ xs) (b ++ tail) x =
      run t act n xs tail (as.foldl act x) := by
  induction p with
  | nil => exact ⟨0, by simp⟩
  | say _ ih =>
    obtain ⟨n,h⟩ := ih dom
    exact ⟨n+1, by intros; simp [run, h]⟩
  | @call k code body b as xs c os path _ _ ih jh =>
    have ⟨hk, rest⟩ := Bool.and_eq_true_iff.mp dom
    obtain ⟨read, child⟩ := covers ok hk path
    obtain ⟨m, h⟩ := ih child
    obtain ⟨n, j⟩ := jh rest
    refine ⟨n + m + 1, ?_⟩
    intro fuel ys tail x
    simp only [← Nat.add_assoc, List.cons_append, List.append_assoc, List.foldl_append]
    rw [run, read_ok read]
    exact (h (fuel + n) (xs ++ ys) (c ++ tail) x).trans (j fuel ys tail _)

theorem executes {k b as} (ok : valid t L) (entry : known t k)
    (p : Play L [.call k] b as) (act : S → Action → S) (x : S) (tail : Bits) :
    ∃ n, ∀ fuel ≥ n, run t act fuel [.call k] (b ++ tail) x =
      some (tail, as.foldl act x) := by
  obtain ⟨n, h⟩ := follow ok p (by simp [Rules.calls, entry]) act
  refine ⟨n+1, fun fuel enough => ?_⟩
  rw [show fuel = fuel - (n + 1) + 1 + n by omega]
  simpa [run] using h (fuel - (n + 1) + 1) [] tail x

-- Splitting a finite derivation recovers a frame and its caller.
theorem split_play {word b as} (p : Play L word b as) {xs ys} (eq : word = xs ++ ys) :
    ∃ u v a z, b = u ++ v ∧ as = a ++ z ∧ Play L xs u a ∧ Play L ys v z := by
  induction p generalizing xs with
  | nil =>
    simp at eq
    obtain ⟨rfl,rfl⟩ := eq
    exact ⟨[], [], [], [], rfl, rfl, .nil, .nil⟩
  | @say rest b as a p ih =>
    cases xs with
    | nil =>
      simp at eq
      subst ys
      exact ⟨[], b, [], a :: as, rfl, rfl, .nil, .say p⟩
    | cons _ _ =>
      obtain ⟨rfl,e⟩ := List.cons.inj eq
      obtain ⟨u,v,l,r,rfl,rfl,h,j⟩ := ih e
      exact ⟨u,v,a::l,r,rfl,rfl,.say h,j⟩
  | @call k code body b as rest c os path p q _ ih =>
    cases xs with
    | nil =>
      simp at eq
      subst ys
      exact ⟨[], _, [], _, rfl, rfl, .nil, .call path p q⟩
    | cons _ _ =>
      obtain ⟨rfl,e⟩ := List.cons.inj eq
      obtain ⟨u,v,l,r,rfl,rfl,h,j⟩ := ih e
      exact ⟨_,v,_,r,by simp,by simp,.call path p h,j⟩

-- No successful grouped run has a spurious boundary trace.
theorem reflects {fuel word bits x tail y} (ok : valid t L)
    (dom : Rules.calls (known t) word)
    (h : run t act fuel word bits x = some (tail, y)) :
    ∃ b as, bits = b ++ tail ∧ y = as.foldl act x ∧ Play L word b as := by
  induction fuel generalizing word bits x with
  | zero => simp [run] at h
  | succ n ih =>
    cases word with
    | nil =>
      simp [run] at h
      exact ⟨[], [], h.1, h.2.symm, .nil⟩
    | cons atom rest =>
      cases atom with
      | say a =>
        obtain ⟨b, as, e, f, p⟩ := ih (word := rest) dom (by simpa [run] using h :
          run t act n rest bits (act x a) = some (tail,y))
        exact ⟨b, a::as, e, f, .say p⟩
      | call k =>
        obtain ⟨hk, hr⟩ := Bool.and_eq_true_iff.mp dom
        let w := width t k
        by_cases tooShort : bits.length < w
        · simp [run, readArm, show bits.length < width t k from tooShort] at h
        have enough : ¬bits.length < width t k := tooShort
        cases step : arm t k (number (bits.take (width t k))) with
        | none => simp [run, readArm, enough, step] at h
        | some body =>
          have r : realizes t k (bits.take w) body :=
            ⟨by simp [Nat.min_eq_left (Nat.le_of_not_lt tooShort), w] <;> omega, step⟩
          have path := (exact_path ok hk).1 r
          have inside := (covers ok hk path).2
          have more : Rules.calls (known t) (body ++ rest) := by
            clear r step path
            induction body with
            | nil => exact hr
            | cons a xs ih =>
              cases a with
              | say => exact ih inside
              | call =>
                have ⟨k,ks⟩ := Bool.and_eq_true_iff.mp inside
                exact Bool.and_eq_true_iff.mpr ⟨k,ih ks⟩
          have next : run t act n (body ++ rest) (bits.drop w) x = some (tail,y) := by
            simpa [run, readArm, enough, step, w] using h
          obtain ⟨b, as, e, f, p⟩ := ih more next
          obtain ⟨u,v,l,z,rfl,rfl,child,after⟩ := split_play (xs := body) (ys := rest) p rfl
          refine ⟨_,_,?_,f,.call path child after⟩
          rw [List.append_assoc (bits.take w) u v, List.append_assoc, ← e, List.take_append_drop]

end Boundary.C

namespace Boundary.C
open FactorHandles

-- Tables are generated with the entry rule first. The check also works
-- for a selected entry at any other index.
def entry (t : Code) (i : Nat) (k : Key) := decide ((keys t)[i]? = some k)

theorem entry_known {t i k} (h : entry t i k) : known t k := by
  have mem := List.mem_of_getElem? (of_decide_eq_true h)
  simp [known, domain, mem]

variable {t : Code} {L : Layout}

theorem input_correct {s d i} (links : (keys t).all (aligned (keys t) L))
    (checked : valid t L) (start : entry t i (.input s d))
    {b} (val : Payload L.src [s] b) (pos : Nat) (tail : Bits) :
    ∃ u E n, Pre L [.visit s d] b pos [] u E [] ∧ Closed L.sig [d] u ∧
      ∀ fuel ≥ n, run t allocate fuel [.call (.input s d)] (b ++ tail)
        ⟨pos, [], [], [], [], none⟩ =
        some (tail, ⟨pos+b.length, E, u, [], [], none⟩) := by
  obtain ⟨u,E,pre⟩ := input_total (compatible links)
    (List.mem_of_getElem? (of_decide_eq_true start)) val pos
  obtain ⟨as,p,h⟩ := preprocess pre
  obtain ⟨n,j⟩ := executes checked (entry_known start) p allocate
    ⟨pos, [], [], [], [], none⟩ tail
  exact ⟨u,E,n,pre,pre.closed,by simpa only [h [] [] [], List.nil_append] using j⟩

theorem output_correct {d dest i} (checked : valid t L) (start : entry t i (.output d dest))
    {E r b v} (post : Post L E r [.visit d dest] [] b v 0) (tail : Bits) :
    ∃ frame n, frame.pending [] = some v ∧ frame.gaps = 0 ∧
      ∀ fuel ≥ n, run t (resolve E r) fuel [.call (.output d dest)] (b ++ tail)
        (ready blank []) = some (tail, ready frame []) := by
  obtain ⟨as,p,h⟩ := postprocess post
  obtain ⟨f,eq,done,count⟩ := h blank [] [] rfl
  obtain ⟨n,j⟩ := executes checked (entry_known start) p (resolve E r) (ready blank []) tail
  exact ⟨f,n,done,count,by rw [eq] at j; exact j⟩

theorem roundtrip {q : Code} {s d f i j} (links : (keys t).all (aligned (keys t) L))
    (image : ImageOf L f) (pin : valid t L) (pout : valid q L)
    (first : entry t i (.input s d)) (second : entry q j (.output d (f s)))
    {wire r} (recode : Faithful L f wire r) {b} (val : Payload L.src [s] b)
    {pos} (atPos : At wire pos b) (tail : Bits) :
    ∃ u E v n, Closed L.sig [d] u ∧ Same L f [s] b v ∧ Payload L.dst [f s] v ∧
      (∀ fuel ≥ n, run t allocate fuel [.call (.input s d)] (b ++ tail)
        ⟨pos, [], [], [], [], none⟩ = some (tail, ⟨pos+b.length, E, u, [], [], none⟩)) ∧
      ∀ more, ∃ frame m, frame.pending [] = some v ∧ frame.gaps = 0 ∧
        ∀ fuel ≥ m, run q (resolve E r) fuel [.call (.output d (f s))]
          (u ++ more) (ready blank []) = some (more, ready frame []) := by
  obtain ⟨u,E,n,pre,closed,h⟩ := input_correct links pin first val pos tail
  obtain ⟨v,same,post⟩ := pre.restore image recode atPos [] (row := []) (by intro l x a; cases a)
  rw [List.append_nil] at post
  exact ⟨u,E,v,n,closed,same,same.fits.2,h,output_correct pout second post⟩

#print axioms exact_path
#print axioms reflects
#print axioms input_correct
#print axioms output_correct
#print axioms roundtrip
end Boundary.C
