/- Check the local layout hypotheses for concrete generated instances.
   No value or bound on the depth of a payload occurs in these checks. -/
import formal.BoundaryClosed
import formal.BoundaryCheck

namespace Boundary
open FactorHandles SimpleGrammar

def linked (keys : List Key) (ss ds : Edges) (ext : Bool) :=
  ss.all fun e =>
    match child ds e.1 with
    | some d => decide (Key.input e.2 d ∈ keys)
    | none => ext

def aligned (keys : List Key) (L : Layout) : Key → Bool
  | .input s d =>
    match L.src s, L.sig d with
    | _, .any => true
    | .prod false ss, .prod ext ds => decide (project ss ds = ds) && linked keys ss ds ext
    | .sum _ ss, .sum ext ds => linked keys ss ds ext
    | .prod false _, _ | .sum .., _ => false
    | _, _ => true
  | _ => true

theorem linked_ok {keys ss ds ext} (h : linked keys ss ds ext) :
    Children (fun s d => Key.input s d ∈ keys) ss ds ext := by
  intro e mem
  have h' := List.all_eq_true.mp h e mem
  cases eq : child ds e.1 <;> simpa [eq] using h'

def compatible {keys : List Key} {L : Layout} (h : keys.all (aligned keys L)) : Compatible L where
  link s d := Key.input s d ∈ keys
  prod := by
    intro s d ss mem src
    have ok := List.all_eq_true.mp h _ mem
    cases sig : L.sig d <;> simp [aligned, src, sig] at ok
    · exact Or.inl rfl
    · exact Or.inr ⟨_, _, rfl, ok.1, linked_ok ok.2⟩
  sum := by
    intro s d o ss mem src
    have ok := List.all_eq_true.mp h _ mem
    cases sig : L.sig d <;> simp [aligned, src, sig] at ok
    · exact Or.inl rfl
    · exact Or.inr ⟨_, _, rfl, linked_ok ok⟩

def graph (nodes : List Node) : Graph := fun i => nodes[i]?.getD .any

def isImage (f : Nat → Nat) (dst : Graph) (s : Nat) : Node → Bool
  | .prod false es =>
    match dst (f s) with
    | .prod false ts => decide (ts = es.map (move f)) && decide (es.map Prod.fst).Nodup
    | _ => false
  | .sum _ es =>
    match dst (f s) with
    | .sum _ ts => es.all fun e => decide (child ts e.1 = some (f e.2))
    | _ => false
  | _ => true

def imageCheck (src : List Node) (f : Nat → Nat) (dst : Graph) :=
  (List.range src.length).all fun s => isImage f dst s (graph src s)

theorem image_ok {src f dst sig} (h : imageCheck src f dst) :
    ImageOf ⟨graph src, sig, dst⟩ f := by
  have all (s : Nat) : isImage f dst s (graph src s) := by
    by_cases lt : s < src.length
    · exact List.all_eq_true.mp h s (List.mem_range.mpr lt)
    · simp [graph, List.getElem?_eq_none (Nat.le_of_not_lt lt), isImage]
  constructor
  · intro s ss eq
    have a := all s
    change graph src s = _ at eq
    rw [eq] at a
    cases e : dst (f s) with
    | prod ext ts => cases ext <;> simp [isImage, e] at a ⊢; exact a
    | _ => simp [isImage, e] at a
  · intro s o ss eq
    have a := all s
    change graph src s = _ at eq
    rw [eq] at a
    cases e : dst (f s) with
    | sum ext ts =>
      simp [isImage, e, List.all_eq_true] at a
      exact ⟨ext, ts, e, fun edge mem => a _ _ mem⟩
    | _ => simp [isImage, e] at a

-- Totality of a checked input entry on all finite fitting payloads.
theorem checked_input {L : Layout} {R : Rules} {s d}
    (links : R.keys.all (aligned R.keys L)) (valid : R.valid L)
    (entry : R.entry (.input s d)) {m im init} (blocks : check R.g m im init)
    {b} (val : Payload L.src [s] b) {t : Tape} {pos suffix}
    (bits : t.unread pos = b ++ suffix) :
    ∃ u E n, Pre L [.visit s d] b pos [] u E [] ∧ Closed L.sig [d] u ∧
      ∀ fuel ≥ n, run (fetch im) t (fun x i => allocate x (R.action i)) fuel init pos
        ⟨pos, [], [], [], [], none⟩ =
        some (pos + b.length, none, ⟨pos + b.length, E, u, [], [], none⟩) := by
  have paired : (compatible links).link s d := by
    simpa [Rules.known, Rules.domain, compatible] using (Bool.and_eq_true_iff.mp entry).1
  obtain ⟨u, E, pre⟩ := input_total (compatible links) paired val pos
  obtain ⟨n, executes⟩ := Rules.input_correct valid entry blocks pre bits
  exact ⟨u, E, n, pre, pre.closed, executes⟩

-- End-to-end statement for the two compiled transformations at a
-- shared port. The second tape can place the closed bits at any offset.
theorem checked_roundtrip {L : Layout} {P Q : Rules} {f s d}
    (links : P.keys.all (aligned P.keys L)) (img : ImageOf L f)
    (pin : P.valid L) (qin : Q.valid L)
    (first : P.entry (.input s d)) (second : Q.entry (.output d (f s)))
    {m im i j} (pc : check P.g m im i) (qc : check Q.g m im j)
    {wire r} (recode : Faithful L f wire r)
    {b} (val : Payload L.src [s] b) {t : Tape} {pos tail}
    (bits : t.unread pos = b ++ tail) (atPos : At wire pos b) :
    ∃ u E v n, Closed L.sig [d] u ∧ Same L f [s] b v ∧ Payload L.dst [f s] v ∧
      (∀ fuel ≥ n, run (fetch im) t (fun x a => allocate x (P.action a)) fuel i pos
        ⟨pos, [], [], [], [], none⟩ =
        some (pos + b.length, none, ⟨pos + b.length, E, u, [], [], none⟩)) ∧
      ∀ (t' : Tape) offset more, t'.unread offset = u ++ more →
        ∃ frame k, frame.pending [] = some v ∧ frame.gaps = 0 ∧
          ∀ fuel ≥ k, run (fetch im) t' (fun x a => resolve E r x (Q.action a))
            fuel j offset (ready blank []) =
            some (offset + u.length, none, ready frame []) := by
  obtain ⟨u, E, n, pre, closed, runIn⟩ := checked_input links pin first pc val bits
  obtain ⟨v, same, post⟩ := pre.restore img recode atPos [] (row := []) (by intro l x h; cases h)
  rw [List.append_nil] at post
  exact ⟨u, E, v, n, closed, same, same.fits.2, runIn, fun _ _ _ h =>
    Rules.output_correct qin second qc post h⟩

#print axioms checked_roundtrip
#print axioms checked_input
#print axioms image_ok
end Boundary
