/- Edge scan of k_bind. Keep one record per comparison, including
   exhaustion of either input. Separate the completed writes from
   the first rejected comparison, which writes neither vector. -/
import formal.CBindScan
import formal.CBind
import formal.CVector

namespace Pattern.CBind.Arena.Work
open ProductEnvelope Vec

variable {N : Type}

inductive Event (N : Type) where
  | left (e : String × N)
  | right (e : String × N)
  | shared (e : String × N) (other : N)

def Event.edge : Event N → String × N
  | .left e | .right e | .shared e _ => e

def Event.job : Event N → Option (N × N)
  | .shared e y => some (e.2,y)
  | _ => none

def allowed (a b : Kind) : Event N → Bool
  | .left _ => !(action a b .lt).reject
  | .right _ => !(action a b .gt).reject
  | .shared _ _ => !(action a b .eq).reject

def plan : Nat → Edges N → Edges N → List (Event N)
  | _, [], ys => ys.map Event.right
  | _, xs, [] => xs.map Event.left
  | 0, _::_, _::_ => []
  | n+1, x::xs, y::ys =>
    if x.1 = y.1 then .shared x y.2 :: plan n xs ys
    else if x.1 < y.1 then .left x :: plan n xs (y::ys)
    else .right y :: plan n (x::xs) ys

def output (es : List (Event N)) : Joined N := ⟨es.map Event.edge,es.filterMap Event.job⟩

private theorem rest_left (xs : Edges N) : output (xs.map Event.left) = ⟨xs,[]⟩ := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    change Joined.keep x (output (xs.map Event.left)) = _
    rw [ih]; rfl

private theorem rest_right (ys : Edges N) : output (ys.map Event.right) = ⟨ys,[]⟩ := by
  induction ys with
  | nil => rfl
  | cons y ys ih =>
    change Joined.keep y (output (ys.map Event.right)) = _
    rw [ih]; rfl

theorem output_ok {n : Nat} {xs ys : Edges N} (room : xs.length + ys.length ≤ n) :
    output (plan n xs ys) = sweep n xs ys := by
  induction n generalizing xs ys with
  | zero =>
    have h : xs = [] ∧ ys = [] := by simpa using room
    rw [h.1,h.2]; rfl
  | succ n ih =>
    cases xs with
    | nil => simpa [plan,sweep] using rest_right ys
    | cons x xs =>
      cases ys with
      | nil => simpa only [plan,sweep] using rest_left (x::xs)
      | cons y ys =>
        simp only [List.length_cons] at room
        rw [plan,sweep]
        split
        · exact congrArg (Joined.share x y) (ih (xs := xs) (ys := ys) (by omega))
        split
        · exact congrArg (Joined.keep x) (ih (xs := xs) (ys := y::ys) (by simp; omega))
        · exact congrArg (Joined.keep y) (ih (xs := x::xs) (ys := ys) (by simp; omega))

theorem allowed_ok (a b : Kind) {n : Nat} {xs ys : Edges N} (room : xs.length + ys.length ≤ n) :
    (plan n xs ys).all (allowed a b) = scan a b n (labels xs) (labels ys) := by
  induction n generalizing xs ys with
  | zero =>
    have h : xs = [] ∧ ys = [] := by simpa using room
    rw [h.1,h.2]; rfl
  | succ n ih =>
    cases xs with
    | nil =>
      cases ys with
      | nil => rfl
      | cons y ys =>
        cases e : (action a b .gt).reject <;>
          simp [plan,allowed,labels,scan,List.all_map,Function.comp_def,e]
    | cons x xs =>
      cases ys with
      | nil =>
        cases e : (action a b .lt).reject <;>
          simp [plan,allowed,labels,scan,List.all_map,Function.comp_def,e]
      | cons y ys =>
        simp only [List.length_cons] at room
        simp only [plan,labels,List.map_cons,scan]
        split
        · simpa [allowed,action,labels] using ih (xs := xs) (ys := ys) (by omega)
        split
        · rw [List.all_cons,ih (by simp; omega)]; rfl
        · rw [List.all_cons,ih (by simp; omega)]; rfl

def comparisons (x y : Row N) := plan (x.edges.length+y.edges.length) x.edges y.edges
def done (x y : Row N) := (comparisons x y).takeWhile (allowed x.kind y.kind)
def success (x y : Row N) := (comparisons x y).all (allowed x.kind y.kind)

-- Rejection can occur after a nonempty partial merge. No shared
-- comparison can fail this test, so the failing step enqueues nothing.
theorem stop {x y : Row N} (no : success x y = false) :
    ∃ bad tail, comparisons x y = done x y ++ bad :: tail ∧
      allowed x.kind y.kind bad = false ∧ bad.job = none := by
  unfold done success at *
  generalize comparisons x y = es at *
  induction es with
  | nil => contradiction
  | cons e es ih =>
    cases eq : allowed x.kind y.kind e with
    | false =>
      refine ⟨e,es,by simp [eq],eq,?_⟩
      cases e <;> simp_all only [Event.job,allowed,action,Bool.not_false] <;> contradiction
    | true =>
      obtain ⟨bad,tail,rest,fail,empty⟩ := ih (by simpa [eq] using no)
      exact ⟨bad,tail,by simp [eq,rest.symm],fail,empty⟩

theorem accepted {x y : Row N} (ok : success x y = true) :
    output (done x y) = sweep (x.edges.length+y.edges.length) x.edges y.edges := by
  suffices done x y = comparisons x y by rw [this]; exact output_ok (Nat.le_refl _)
  unfold done success at *
  generalize comparisons x y = es at *
  induction es with
  | nil => rfl
  | cons e es ih =>
    obtain ⟨first,rest⟩ := Bool.and_eq_true_iff.mp ok
    simp [first,ih rest]

theorem result (x y : Row N) {k : Kind} (kind : mix x.kind y.kind = some k)
    (hx : Ordered (labels x.edges)) (hy : Ordered (labels y.edges)) :
    merge x y = if success x y then
      some (⟨k,(output (done x y)).edges⟩,(output (done x y)).more.reverse) else none := by
  have agrees : success x y = (admits x y && admits y x) := by
    unfold success comparisons
    rw [allowed_ok _ _ (Nat.le_refl _),early_exit x y hx hy]
  cases e : success x y with
  | false => simp [merge,kind,← agrees,e]
  | true => simp [merge,kind,← agrees,e,accepted e]

-- Work is a stack. Its lowest occupied address holds the last job
-- in the logical list. The new representative's edges are in order.
structure Buffers where
  mem : State
  row : Desc
  work : Desc

variable (node : Nat → Option N) (label : Nat → Option String)

structure Holds (b : Buffers) (es : Edges N) (jobs : Jobs N) : Prop where
  valid : Valid b.mem
  row : Stores (edges node label) b.mem b.row es
  work : Stack (pairs node) b.mem b.work jobs
  apart : Apart b.row b.work

def enqueue (b u : Buffers) : Option (N × N) → Prop
  | none => u = b
  | some pair => u.row = b.row ∧ Push (pairs node) b.mem b.work pair u.mem u.work

inductive Run : Buffers → List (Event N) → Buffers → Prop where
  | nil (b) : Run b [] b
  | cons {b u v t e es} :
    enqueue node b u e.job →
    Push (edges node label) u.mem u.row e.edge v.mem v.row →
    v.work = u.work → Run v es t → Run b (e::es) t

variable {node label} {b u t : Buffers} {jobs : Jobs N} {es : Edges N}

theorem enqueue_ok (h : Holds node label b es jobs) {p : Option (N × N)}
    (step : enqueue node b u p) :
    Holds node label u es (p.toList ++ jobs) := by
  cases p with
  | none =>
    have eq : u = b := step
    subst u; exact h
  | some pair =>
    obtain ⟨eq,op⟩ := (show _ ∧ _ from step)
    obtain ⟨valid,stack,row,ap⟩ := add_ok h.valid h.work h.row h.apart.flip op
    refine ⟨valid,eq.symm ▸ row,?_,eq.symm ▸ ap.flip⟩
    change Stores _ _ _ (pair::jobs).reverse
    rw [List.reverse_cons]; exact stack

theorem run_ok {events : List (Event N)} (h : Holds node label b es jobs)
    (run : Run node label b events t) :
    Holds node label t (es ++ (output events).edges) ((output events).more.reverse ++ jobs) := by
  induction run generalizing es jobs with
  | nil => simpa [output] using h
  | @cons b u v t e rest enqueueStep pushStep workEq _ ih =>
    have mid := enqueue_ok h enqueueStep
    obtain ⟨valid,row,stack,ap⟩ := add_ok mid.valid mid.row mid.work mid.apart pushStep
    have next : Holds node label v (es ++ [e.edge]) (e.job.toList ++ jobs) :=
      ⟨valid,row,workEq.symm ▸ stack,workEq.symm ▸ ap⟩
    have tail := ih next
    cases e <;> simpa [output,Event.job] using tail

-- A failed comparison does not erase earlier writes. The surviving
-- buffers encode precisely the completed prefix. The original store
-- and jobs, before any tentative links, determine unsatisfiability.
theorem rejection {s : Store N} {i j : N} {k : Kind}
    (kind : mix (s.atNode i).kind (s.atNode j).kind = some k)
    (hx : Ordered (labels (s.atNode i).edges)) (hy : Ordered (labels (s.atNode j).edges))
    (no : success (s.atNode i) (s.atNode j) = false)
    (h : Holds node label b [] jobs)
    (run : Run node label b (done (s.atNode i) (s.atNode j)) t) :
    let prefixWrites := output (done (s.atNode i) (s.atNode j))
    Holds node label t prefixWrites.edges (prefixWrites.more.reverse ++ jobs) ∧
    (reset t.mem).1.Nodup ∧
    ∀ {T : Type} (U : Graph T) (f : N → T), ¬Sat s ((i,j)::jobs) U f := by
  have final := run_ok h run
  have bad := result _ _ kind hx hy
  rw [if_neg (by simp [no])] at bad
  exact ⟨final,(reset_ok final.valid).2.1,fun _ _ => conflict bad⟩

theorem success_ok [DecidableEq N] {s : Store N} {i j : N} {k : Kind}
    (kind : mix (s.atNode i).kind (s.atNode j).kind = some k)
    (hx : Ordered (labels (s.atNode i).edges)) (hy : Ordered (labels (s.atNode j).edges))
    (ok : success (s.atNode i) (s.atNode j) = true)
    (h : Holds node label b [] jobs)
    (run : Run node label b (done (s.atNode i) (s.atNode j)) t) :
    ∃ r more, merge (s.atNode i) (s.atNode j) = some (r,more) ∧
      Holds node label t r.edges (more ++ jobs) ∧
      ∀ {T : Type} (U : Graph T) (f : N → T),
        Sat s ((i,j)::jobs) U f ↔ Sat (link s i j r) (more ++ jobs) U f := by
  have merged := result _ _ kind hx hy
  rw [if_pos ok] at merged
  exact ⟨_,_,merged,run_ok h run,fun _ _ => advance merged⟩

#print axioms stop
#print axioms result
#print axioms run_ok
#print axioms rejection
#print axioms success_ok
end Pattern.CBind.Arena.Work
