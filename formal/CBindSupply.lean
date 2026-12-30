/- Every record requested by the scan comes from the input vectors.
   A scan can stop for lack of space. Missing records are never a
   reason for a run of the memory model to be absent. -/
import formal.CBindInvariant

namespace Pattern.CBind.Arena.Loop
open Vec Work

variable {I N A : Type} {env : Context I} {a : Reps I N} {v : Desc}
  {s : Store I} {jobs : Jobs I} {m : State}

def Material (c : Codec A) (x : A) :=
  ∃ raw, c.decode (window raw 0 c.width) = some x

theorem supply_row {r : Row I} {b : Block} (h : RowAt env m v b r)
    (e : String × I) (mem : e ∈ r.edges) : Material (edges env.node env.label) e := by
  obtain ⟨_,_,stores,_⟩ := h
  obtain ⟨_,seen⟩ := List.mem_iff_getElem?.mp mem
  exact ⟨_,(source stores seen).2⟩

def Supplied (env : Context I) (e : Event I) :=
  Material (edges env.node env.label) e.edge ∧
    ∀ pair, e.job = some pair → Material (pairs env.node) pair

theorem supply_plan {n : Nat} {xs ys : Edges I}
    (left : ∀ x ∈ xs, Material (edges env.node env.label) x)
    (right : ∀ y ∈ ys, Material (edges env.node env.label) y) :
    ∀ e ∈ plan n xs ys, Supplied env e := by
  have lone {zs : Edges I} (g : String × I → Event I)
      (side : ∀ e, (g e).edge = e ∧ (g e).job = none)
      (ok : ∀ e ∈ zs, Material (edges env.node env.label) e) :
      ∀ e ∈ zs.map g, Supplied env e := by
    intro e mem
    obtain ⟨x,hx,rfl⟩ := List.mem_map.mp mem
    exact ⟨(side x).1.symm ▸ ok x hx,by simp [(side x).2]⟩
  induction n generalizing xs ys with
  | zero =>
    cases xs with
    | nil => rw [plan]; exact lone Event.right (fun _ => ⟨rfl,rfl⟩) right
    | cons x xs =>
      cases ys with
      | nil => exact lone Event.left (fun _ => ⟨rfl,rfl⟩) left
      | cons => simp [plan]
  | succ n ih =>
    cases xs with
    | nil => rw [plan]; exact lone Event.right (fun _ => ⟨rfl,rfl⟩) right
    | cons x xs =>
      cases ys with
      | nil => exact lone Event.left (fun _ => ⟨rfl,rfl⟩) left
      | cons y ys =>
        have l := left x (by simp)
        have r := right y (by simp)
        have ll := fun e h => left e (List.mem_cons_of_mem x h)
        have rr := fun e h => right e (List.mem_cons_of_mem y h)
        rw [plan]
        split
        · rename_i eq
          rw [List.forall_mem_cons]
          refine ⟨⟨l,?_⟩,ih ll rr⟩
          rintro _ eq'
          obtain ⟨u,hu⟩ := l
          obtain ⟨w,hw⟩ := r
          cases x; cases y; simp only at eq; subst_vars
          cases eq'
          exact ⟨_,shared_pair hu hw⟩
        split <;> rw [List.forall_mem_cons]
        · exact ⟨⟨l,by simp [Event.job]⟩,ih ll right⟩
        · exact ⟨⟨r,by simp [Event.job]⟩,ih left rr⟩

theorem supply_done (h : Inv env a v s jobs) (i j : I) :
    ∀ e ∈ done (s.atNode i) (s.atNode j), Supplied env e := by
  intro e seen
  have all : ∀ x ∈ comparisons (s.atNode i) (s.atNode j), Supplied env x :=
    supply_plan (supply_row (h.rows i)) (supply_row (h.rows j))
  apply all
  unfold done at seen
  have kept := List.mem_append_left ((comparisons (s.atNode i) (s.atNode j)).dropWhile
    (allowed (s.atNode i).kind (s.atNode j).kind)) seen
  rwa [List.takeWhile_append_dropWhile] at kept

-- A failed request identifies the actual vector and a prefix of
-- successful operations. No such request counts as a rejection.
inductive Short (env : Context I) : Buffers → List (Event I) → Prop where
  | pair {b e es p} : e.job = some p →
      (¬ ∃ base, Room (pairs env.node) b.mem b.work base) → Short env b (e::es)
  | edge {b u e es} : enqueue env.node b u e.job →
      (¬ ∃ base, Room (edges env.node env.label) u.mem u.row base) → Short env b (e::es)
  | later {b u w e es} : enqueue env.node b u e.job →
      Push (edges env.node env.label) u.mem u.row e.edge w.mem w.row →
      w.work = u.work → Short env w es → Short env b (e::es)

theorem push_or_short {c : Codec A} {x : A} (h : Material c x) (m : State) (v : Desc) :
    (∃ t w, Push c m v x t w) ∨ ¬ ∃ base, Room c m v base := by
  by_cases ok : ∃ base, Room c m v base
  · obtain ⟨base,r⟩ := ok
    obtain ⟨raw,decode⟩ := h
    exact .inl ⟨(add c m v base raw).1,(add c m v base raw).2,⟨⟨base,raw,r,decode,rfl⟩⟩⟩
  exact .inr ok

def Progress (env : Context I) (b : Buffers) (es : List (Event I)) :=
  (∃ last, Run env.node env.label b es last) ∨ Short env b es

theorem progress {es : List (Event I)} (h : ∀ e ∈ es, Supplied env e) (b : Buffers) :
    Progress env b es := by
  induction es generalizing b with
  | nil => exact .inl ⟨b,.nil b⟩
  | cons e es ih =>
    obtain ⟨⟨edge,job⟩,rest⟩ := List.forall_mem_cons.mp h
    have queue : (∃ u, enqueue env.node b u e.job) ∨ Short env b (e::es) := by
      cases eq : e.job with
      | none => exact .inl ⟨b,rfl⟩
      | some p =>
        rcases push_or_short (job p eq) b.mem b.work with ⟨t,w,step⟩|no
        · exact .inl ⟨⟨t,b.row,w⟩,rfl,step⟩
        · exact .inr (.pair eq no)
    rcases queue with ⟨u,q⟩|no
    · rcases push_or_short edge u.mem u.row with ⟨t,w,step⟩|no
      · rcases ih rest ⟨t,w,u.work⟩ with ⟨last,r⟩|no
        · exact .inl ⟨last,.cons (v := ⟨t,w,u.work⟩) q step rfl r⟩
        · exact .inr (.later (w := ⟨t,w,u.work⟩) q step rfl no)
      · exact .inr (.edge q no)
    · exact .inr no

#print axioms supply_done
#print axioms progress
end Pattern.CBind.Arena.Loop
