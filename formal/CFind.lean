/- Path halving in k_find. None is the C null parent. The rank is an
   upper bound on distance to a root, not stored in the runtime. -/
import Std

namespace Pattern.CBind
variable {N : Type}

def Forest (p : N → Option N) (root : N → N) (rank : N → Nat) :=
  ∀ i, match p i with
  | none => root i = i
  | some j => root i = root j ∧ rank j < rank i

variable [DecidableEq N] {p : N → Option N} {root : N → N} {rank : N → Nat}

def redirect (p : N → Option N) (x z : N) (i : N) :=
  if i = x then some z else p i

theorem halve {x y z : N} (h : Forest p root rank) (xy : p x = some y) (yz : p y = some z) :
    Forest (redirect p x z) root rank ∧ root x = root z ∧ rank z < rank x := by
  have a : root x = root y ∧ rank y < rank x := by simpa [xy] using h x
  have b : root y = root z ∧ rank z < rank y := by simpa [yz] using h y
  have c := And.intro (a.1.trans b.1) (Nat.lt_trans b.2 a.2)
  refine ⟨?_,c⟩
  intro i
  by_cases e : i = x
  · subst i; simpa [redirect] using c
  simpa [redirect,e] using h i

def find : Nat → (N → Option N) → N → Option (N × (N → Option N))
  | 0, _, _ => none
  | fuel+1, p, x =>
    match p x with
    | none => some (x,p)
    | some y =>
      match p y with
      | none => find fuel p y
      | some z => find fuel (redirect p x z) z

theorem find_ok (h : Forest p root rank) (x : N) (fuel : Nat) (room : rank x < fuel) :
    ∃ p', find fuel p x = some (root x,p') ∧ Forest p' root rank := by
  induction fuel generalizing x p with
  | zero => omega
  | succ n ih =>
    cases xy : p x with
    | none =>
      have eq : root x = x := by simpa [xy] using h x
      exact ⟨p, by simp [find,xy,eq],h⟩
    | some y =>
      cases yz : p y with
      | none =>
        have a : root x = root y ∧ rank y < rank x := by simpa [xy] using h x
        simpa [find,xy,yz,a.1] using ih h y (by omega)
      | some z =>
        have ⟨inv,eq,lt⟩ := halve h xy yz
        simpa [find,xy,yz,eq] using ih inv z (by omega)


-- A direct link attaches a root x to a different root y. Increase the
-- rank of precisely the old x-class by enough for the new edge.
def move (root : N → N) (x y i : N) := if root i = x then y else root i

theorem link_root {x y : N} (h : Forest p root rank)
    (a : p x = none) (b : p y = none) (ne : x ≠ y) :
    ∃ rank', Forest (redirect p x y) (move root x y) rank' := by
  have rx : root x = x := by simpa [a] using h x
  have ry : root y = y := by simpa [b] using h y
  refine ⟨fun i => if root i = x then rank i + rank y + 1 else rank i, ?_⟩
  intro i
  by_cases atX : i = x
  · subst i
    simp [redirect, move, rx, ry, Ne.symm ne]; omega
  simp only [redirect, if_neg atX]
  cases e : p i with
  | none =>
    have ri : root i = i := by simpa [e] using h i
    simp [move,ri,atX]
  | some j =>
    have ⟨eq,lt⟩ : root i = root j ∧ rank j < rank i := by simpa [e] using h i
    simp [move,eq]
    split <;> omega

-- The general branch redirects two roots to a fresh node z. On the
-- original nodes the equality test is the same as for one direct link.
theorem fresh {x y z i j : N} (iOld : root i ≠ z) (jOld : root j ≠ z) :
    move (move root x z) y z i = move (move root x z) y z j ↔
    move root x y i = move root x y j := by
  by_cases ix : root i = x <;> by_cases jx : root j = x <;>
    by_cases iy : root i = y <;> by_cases jy : root j = y <;>
    simp_all [move, eq_comm]

#print axioms link_root
#print axioms fresh
#print axioms find_ok
end Pattern.CBind
