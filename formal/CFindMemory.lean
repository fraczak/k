/- Word-addressed memory semantics for the restricted Clang fragment in
   k_find. Zero is null. A missing word is inaccessible. The field offset
   is a parameter shared by reads and writes. Only complete, disjoint
   pointer slots are modelled here. -/
import formal.CFind

namespace Pattern.CBind.Memory

abbrev Addr := Nat
abbrev Heap := Addr → Option Addr

-- Addresses of live KNodes are non-null and pairwise distinct. Other
-- words of the heap need not be reachable from the starting node.
structure Layout (N : Type) where
  base : N → Addr
  offset : Nat
  live : ∀ i, base i ≠ 0
  unique : ∀ i j, base i = base j → i = j

variable {N : Type} (a : Layout N)
def pointer (p : Option N) := (p.map a.base).getD 0
def Holds (h : Heap) (p : N → Option N) :=
  ∀ i, h (a.base i + a.offset) = some (pointer a (p i))

def Frame (before after : Heap) :=
  ∀ q, (∀ i, q ≠ a.base i + a.offset) → after q = before q

-- Expression depth is the number of ->rep projections starting at x.
def read (h : Heap) (off : Nat) (x : Addr) : Nat → Option Addr
  | 0 => some x
  | n+1 => do
    let b ← read h off x n
    if b = 0 then none else h (b + off)

def store (h : Heap) (off : Nat) (b v : Addr) : Option Heap := do
  if b = 0 then none else
    let _ ← h (b + off)
    return fun q => if q = b + off then some v else h q

-- The loop contains one guarded field assignment and one assignment
-- to x. Each expression is evaluated in the heap current at that point.
structure Program where
  guard : Nat
  condition : Nat
  destinationBase : Nat
  rhs : Nat
  advance : Nat
  result : Nat

def update (op : Program) (off : Nat) (h : Heap) (x : Addr) : Option Heap := do
  let test ← read h off x op.condition
  if test = 0 then return h
  let b ← read h off x op.destinationBase
  let v ← read h off x op.rhs
  store h off b v

def run (op : Program) (off : Nat) : Nat → Heap → Addr → Option (Addr × Heap)
  | 0, _, _ => none
  | fuel+1, h, x => do
    let guard ← read h off x op.guard
    if guard = 0 then return (← read h off x op.result, h)
    let h' ← update op off h x
    let next ← read h' off x op.advance
    run op off fuel h' next

def halving : Program := ⟨1,2,0,2,1,0⟩

variable {a} {h : Heap} {p : N → Option N}

theorem load (ok : Holds a h p) (x : N) :
    read h a.offset (a.base x) 1 = some (pointer a (p x)) := by
  simp [read,a.live,ok x]

theorem twice (ok : Holds a h p) {x y : N} (edge : p x = some y) :
    read h a.offset (a.base x) 2 = some (pointer a (p y)) := by
  simp [read,a.live,ok x,edge,pointer,ok y]

variable [DecidableEq N]

theorem write (ok : Holds a h p) (x z : N) :
    ∃ h', store h a.offset (a.base x) (a.base z) = some h' ∧
      Holds a h' (redirect p x z) ∧ Frame a h h' := by
  refine ⟨fun q => if q = a.base x + a.offset then some (a.base z) else h q,?_,?_,?_⟩
  · simp [store,a.live,ok x]
  · intro i
    by_cases eq : i = x
    · subst i; simp [redirect,pointer]
    · have ne : a.base i ≠ a.base x := fun e => eq (a.unique i x e)
      simp [redirect,ne,eq,ok i]
  · exact fun q other => if_neg (other x)

theorem simulates (ok : Holds a h p) (fuel : Nat) (x r : N) (p' : N → Option N)
    (done : find fuel p x = some (r,p')) :
    ∃ h', run halving a.offset fuel h (a.base x) = some (a.base r,h') ∧
      Holds a h' p' ∧ Frame a h h' := by
  induction fuel generalizing x p h with
  | zero => contradiction
  | succ fuel ih =>
    cases edge : p x with
    | none =>
      simp [find,edge] at done
      obtain ⟨rfl,rfl⟩ := done
      exact ⟨h,by simp [run,halving,load ok,edge,pointer,read,a.live,ok x],ok,fun _ _ => rfl⟩
    | some y =>
      have guard : read h a.offset (a.base x) 1 = some (a.base y) := by rw [load ok,edge]; rfl
      cases parent : p y with
      | none =>
        simp [find,edge,parent] at done
        have noWrite : update halving a.offset h (a.base x) = some h := by
          simp [update,halving,twice ok edge,parent,pointer]
        simpa [run,show halving.guard = 1 from rfl,show halving.advance = 1 from rfl,
          guard,a.live,noWrite] using ih ok y done
      | some z =>
        simp [find,edge,parent] at done
        obtain ⟨h₁,change,rep,frame⟩ := write ok x z
        have saved : update halving a.offset h (a.base x) = some h₁ := by
          have test : read h a.offset (a.base x) 2 = some (a.base z) := by
            rw [twice ok edge,parent]; rfl
          simp [update,halving,test,a.live,show read h a.offset (a.base x) 0 = some (a.base x)
            from rfl,change]
        have advance : read h₁ a.offset (a.base x) 1 = some (a.base z) := by
          rw [load rep]; simp [redirect,pointer]
        obtain ⟨h₂,returns,final,unchanged⟩ := ih rep z done
        exact ⟨h₂,by simp [run,show halving.guard = 1 from rfl,show halving.advance = 1 from rfl,
          guard,a.live,saved,advance,returns],final,
          fun q external => (unchanged q external).trans (frame q external)⟩

theorem correct {root : N → N} {rank : N → Nat}
    (forest : Forest p root rank) (ok : Holds a h p) (x : N) (fuel : Nat) (room : rank x < fuel) :
    ∃ h' p', run halving a.offset fuel h (a.base x) = some (a.base (root x),h') ∧
      Holds a h' p' ∧ Forest p' root rank ∧ Frame a h h' := by
  obtain ⟨p',done,inv⟩ := find_ok forest x fuel room
  obtain ⟨h',result,mem,frame⟩ := simulates ok fuel x _ _ done
  exact ⟨h',p',result,mem,inv,frame⟩

#print axioms correct
end Pattern.CBind.Memory
