/- K_RECODE runs a grammar on a bounded slice, with no handles. The
   key .output s t in this separate table means source s to target t.
   Check every required product and tag against the actual C calls. -/
import formal.CMachine

namespace Boundary.C
open FactorHandles

def moveWord (f : Nat → Nat) (ss : List Nat) : Word :=
  ss.map fun s => .call (.output s (f s))

def spelled (t : Code) (k : Key) (b : Bits) (xs : Word) :=
  decide (b.length = width t k ∧ arm t k (number b) = some xs)

def checkCopy (t : Code) (f : Nat → Nat) (dst : Graph) (s : Nat) : Node → Bool
  | .prod false ss => spelled t (.output s (f s)) [] (moveWord f (ss.map Prod.snd))
  | .sum _ ss =>
    match dst (f s) with
    | .sum _ ts => ss.all fun e =>
      spelled t (.output s (f s)) (tag ss e.1)
        (say (emit (tag ts e.1)) ++ moveWord f [e.2])
    | _ => false
  | _ => true

def allCopies (t : Code) (f : Nat → Nat) (src : List Node) (dst : Graph) :=
  decide (keys t |>.Nodup) && (List.range src.length).all fun s => checkCopy t f dst s (graph src s)

def put (bits : Bits) : Action → Bits
  | .emit b => bits ++ [b]
  | _ => bits

-- A successful prefix for any continuation and output buffer.
def Writes (t : Code) (xs : Word) (b u : Bits) :=
  ∃ cost, ∀ n ys rest acc, run t put (n+cost) (xs ++ ys) (b ++ rest) acc =
    run t put n ys rest (acc ++ u)

variable {t : Code} {f : Nat → Nat} {L : Layout} {xs ys : Word} {b c u v : Bits}

theorem Writes.append (h : Writes t xs b u) (j : Writes t ys c v) :
    Writes t (xs ++ ys) (b ++ c) (u ++ v) := by
  obtain ⟨i,p⟩ := h
  obtain ⟨j,q⟩ := j
  exact ⟨j+i, by intros; simp [← Nat.add_assoc, p, q]⟩

theorem Writes.call {k code} (p : spelled t k code xs) (h : Writes t xs b u) :
    Writes t [.call k] (code ++ b) u := by
  obtain ⟨i,q⟩ := h
  have step : realizes t k code xs := by unfold realizes; exact of_decide_eq_true p
  refine ⟨i+1, ?_⟩
  intro n ys rest acc
  simp [← Nat.add_assoc, run, read_ok step, q]

theorem Writes.emit (t : Code) (u : Bits) : Writes t (say (Boundary.emit u)) [] u := by
  induction u with
  | nil => exact ⟨0, by simp [say, Boundary.emit]⟩
  | cons a u ih =>
    obtain ⟨i,q⟩ := ih
    exact ⟨i+1, by intros; simp [say, Boundary.emit, run, put] at *; simp [q]⟩

theorem copy_value {ss} (image : ImageOf L f)
    (ok : ∀ s, checkCopy t f L.dst s (L.src s)) (val : Payload L.src ss b) :
    ∃ u, Same L f ss b u ∧ Writes t (moveWord f ss) b u := by
  induction val with
  | nil => exact ⟨[], .nil, 0, by simp [moveWord]⟩
  | join _ _ ih jh =>
    obtain ⟨u,h,p⟩ := ih
    obtain ⟨v,j,q⟩ := jh
    exact ⟨_, .join h j, by simpa [moveWord] using p.append q⟩
  | @prod s es b eq _ ih =>
    obtain ⟨u,h,p⟩ := ih
    have step := ok s
    rw [eq, checkCopy] at step
    exact ⟨u, .prod eq (image.prod eq).1 h, p.call step⟩
  | @sum s ext es l j b eq mem _ ih =>
    obtain ⟨u,h,p⟩ := ih
    obtain ⟨_,ts,dst,edge⟩ := image.sum eq
    have step := ok s
    simp only [eq, checkCopy, dst] at step
    have branch := List.all_eq_true.mp step (l,j) mem
    exact ⟨_, .sum eq dst mem (edge (l,j) mem) h,
      ((Writes.emit t (tag ts l)).append p).call branch⟩

def recodeAt (t : Code) (fuel : Nat) (wire : Bits) : Recode := fun x d => do
  let ([], u) ← run t put fuel [.call (.output x.node d)] (x.read wire) [] | none
  return u

-- A finite family of eventual properties has a common sufficient bound.
private theorem uniform {P : Nat → Nat → Prop} (limit : Nat)
    (h : ∀ i < limit, ∃ n, ∀ m ≥ n, P i m) :
    ∃ n, ∀ m ≥ n, ∀ i < limit, P i m := by
  induction limit with
  | zero => exact ⟨0, by intros; omega⟩
  | succ k ih =>
    obtain ⟨a,p⟩ := ih (fun i hi => h i (by omega))
    obtain ⟨b,q⟩ := h k (by omega)
    refine ⟨max a b, fun m hm i hi => ?_⟩
    by_cases e : i = k
    · exact e ▸ q m (by omega)
    exact p m (by omega) i (by omega)

theorem copy_faithful {src sig dst} (image : ImageOf ⟨graph src,sig,dst⟩ f)
    (ok : allCopies t f src dst) (wire : Bits) :
    ∃ n, ∀ fuel ≥ n, Faithful ⟨graph src,sig,dst⟩ f wire (recodeAt t fuel wire) := by
  have check (s : Nat) : checkCopy t f dst s (graph src s) := by
    by_cases lt : s < src.length
    · exact List.all_eq_true.mp (Bool.and_eq_true_iff.mp ok).2 s (List.mem_range.mpr lt)
    simp [graph, List.getElem?_eq_none (Nat.le_of_not_lt lt), checkCopy]
  let P := fun s i j fuel =>
    let x : Span := ⟨s,i,j⟩
    Payload (graph src) [s] (x.read wire) →
      ∃ v, recodeAt t fuel wire x (f s) = some v ∧
        Same ⟨graph src,sig,dst⟩ f [s] (x.read wire) v
  have bound : ∃ n, ∀ m ≥ n, ∀ s < src.length, ∀ i < wire.length+1, ∀ j < wire.length+1,
      P s i j m := by
    apply uniform
    intro s _
    apply uniform
    intro i _
    apply uniform
    intro j _
    let x : Span := ⟨s,i,j⟩
    by_cases fit : Payload (graph src) [s] (x.read wire)
    · obtain ⟨v,same,cost,w⟩ := copy_value image check fit
      refine ⟨cost+1, fun m enough _ => ⟨v, ?_, same⟩⟩
      have done := w (m-cost) [] [] []
      rw [show m-cost = m-(cost+1)+1 by omega] at done
      simp only [show m-(cost+1)+1+cost = m by omega, List.append_nil, List.nil_append,
        run, moveWord, List.map_singleton] at done
      simp [recodeAt, show x.node = s from rfl, x] at done ⊢
      rw [done]
      rfl
    exact ⟨0, fun _ _ h => False.elim (fit h)⟩
  obtain ⟨n,h⟩ := bound
  refine ⟨n, fun m enough x ord le fit => ?_⟩
  have lt : x.node < src.length := by
    apply Nat.lt_of_not_ge; intro ge
    have missing : graph src x.node = .any := by
      simp [graph, List.getElem?_eq_none ge]
    have dead : ∀ {ss b}, Payload (graph src) ss b → x.node ∈ ss → False := by
      intro ss b val
      induction val with
      | nil => simp
      | join _ _ ih jh => exact fun mem => (List.mem_append.mp mem).elim ih jh
      | prod eq _ _ | sum eq _ _ _ =>
        intro mem
        rw [List.mem_singleton.mp mem] at missing
        rw [eq] at missing
        contradiction
    exact dead fit (by simp)
  exact h m enough x.node lt x.start (by omega) x.stop (by omega) fit

#print axioms copy_faithful
end Boundary.C
