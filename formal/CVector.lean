/- Native K_VEC storage. The active prefix has a list interpretation.
   Popping a slot leaves its bytes behind. The next append may reuse it.
   A codec observes only the bytes of one element, including after growth. -/
import formal.CArenaFind

namespace Pattern.CBind.Arena.Vec

structure Codec (A : Type) where
  width : Nat
  positive : 0 < width
  decode : (Nat → UInt8) → Option A

structure Desc where
  data : Block
  n : Nat
  cap : Nat

def empty : Desc := ⟨⟨0,0⟩,0,0⟩

variable {A B : Type} {s t u : State} {v w : Desc} {c : Codec A} {d : Codec B}
  {xs : List A} {ys : List B} {x : A} {b : Block}

def window (f : Nat → UInt8) (start width : Nat) :=
  fun j => if j < width then f (start + j) else 0

def read (c : Codec A) (s : State) (v : Desc) (i : Nat) :=
  c.decode (window s.bytes (v.data.ptr + i*c.width) c.width)

structure Stores (c : Codec A) (s : State) (v : Desc) (xs : List A) : Prop where
  length : v.n = xs.length
  bound : v.n ≤ v.cap
  small : v.cap < 2^32
  size : v.data.size = v.cap * c.width
  allocated : (v.cap = 0 ∧ v.data = empty.data) ∨ v.data ∈ s.blocks
  cells : ∀ i, i < v.n → read c s v i = xs[i]?

theorem start (c : Codec A) (s : State) : Stores c s empty [] := by
  constructor <;> simp [empty]

theorem live (h : Stores c s v xs) (pos : 0 < v.cap) : v.data ∈ s.blocks :=
  h.allocated.resolve_left (fun e => Nat.ne_of_gt pos e.1)

theorem within (h : Stores c s v xs) {i j : Nat} (hi : i < v.cap) (hj : j < c.width) :
    i*c.width + j < v.data.size := by
  have l := Nat.mul_le_mul_right c.width hi
  rw [Nat.succ_mul] at l
  rw [h.size]
  omega

-- The step of transferring a prefix is common to memcpy and to
-- preserving an independent buffer while this one is being updated.
theorem transfer (h : Stores c s v xs) (i : Nat) (hi : i < v.n)
    (same : ∀ j < v.data.size, t.bytes (w.data.ptr+j) = s.bytes (v.data.ptr+j)) :
    read c t w i = read c s v i := by
  apply congrArg c.decode
  funext j
  unfold window
  split
  · rename_i lt
    rw [Nat.add_assoc,Nat.add_assoc]
    exact same _ (within h (Nat.lt_of_lt_of_le hi h.bound) lt)
  · rfl

theorem kept (h : Stores c s v xs) (keep : Preserves s t) : Stores c t v xs := by
  refine ⟨h.length,h.bound,h.small,h.size,h.allocated.imp_right (keep.live _),?_⟩
  intro i hi
  rw [← h.cells i hi]
  apply transfer h i hi
  intro j lt
  exact keep.frame _ (live h (by have := h.bound; omega)) _ (by unfold Block.Has; omega)

-- A request to grow is permitted only if k_alloc's guard passes and
-- the platform can supply a new page when required.
def Room (c : Codec A) (s : State) (v : Desc) (base : Nat) :=
  v.n = v.cap → nextCap v.cap ≤ (2147483647 - 16) / c.width ∧
    Supply s (nextCap v.cap * c.width) base

def prepare (c : Codec A) (s : State) (v : Desc) (base : Nat) : State × Desc :=
  if v.n = v.cap then
    let (t,b) := alloc s (nextCap v.cap * c.width) base
    (if v.cap = 0 then t else copy t v.data b, ⟨b,v.n,nextCap v.cap⟩)
  else (s,v)

theorem prepare_ok (valid : Valid s) (h : Stores c s v xs) {base : Nat}
    (room : Room c s v base) (step : prepare c s v base = (t,w)) :
    Valid t ∧ Preserves s t ∧ Stores c t w xs ∧ w.n < w.cap ∧
    (w.data = v.data ∨ ∀ a ∈ s.blocks, w.data.Apart a) := by
  unfold prepare at step
  split at step
  · rename_i full
    obtain ⟨guard,av⟩ := room full
    have greater : v.cap < nextCap v.cap := by unfold nextCap; split <;> omega
    have pos := Nat.mul_pos (Nat.zero_lt_of_lt greater) c.positive
    have small : nextCap v.cap < 2^32 := by
      have lim := (Nat.le_div_iff_mul_le c.positive).mp guard
      have le := Nat.mul_le_mul_left (nextCap v.cap) c.positive
      rw [Nat.mul_one] at le
      omega
    have g := alloc_ok valid pos av
    generalize alloc s (nextCap v.cap * c.width) base = res at step g
    obtain ⟨m,z⟩ := res
    dsimp only at step g
    cases step
    have lt : v.n < nextCap v.cap := full.symm ▸ greater
    split
    · rename_i zero
      exact ⟨g.valid,g.keeps,⟨h.length,Nat.le_of_lt lt,small,g.size,.inr g.live,
        fun i hi => by change i < v.n at hi; omega⟩,lt,.inr g.apart⟩
    · rename_i ne
      have fits := Nat.mul_le_mul_right c.width (Nat.le_of_lt greater)
      obtain ⟨ok,keep,eq,_⟩ := grow g (live h (Nat.pos_of_ne_zero ne)) (h.size ▸ fits)
      refine ⟨ok,keep,⟨h.length,Nat.le_of_lt lt,small,g.size,.inr g.live,?_⟩,lt,.inr g.apart⟩
      intro i hi
      rw [← h.cells i hi]
      exact transfer h i hi eq
  · rename_i ne
    cases step
    exact ⟨valid,⟨rfl,fun _ e => e,fun _ _ _ _ => rfl⟩,h,
      Nat.lt_of_le_of_ne h.bound ne,.inl rfl⟩

-- A store updates one full record at the old n, then publishes n+1.
def put (c : Codec A) (s : State) (v : Desc) (raw : Nat → UInt8) :=
  let first := v.n * c.width
  write s v.data (fun i => if first ≤ i ∧ i < first + c.width then raw (i - first)
    else s.bytes (v.data.ptr+i))

def bump (v : Desc) := { v with n := v.n+1 }

theorem put_ok (valid : Valid s) (h : Stores c s v xs) (space : v.n < v.cap)
    {raw : Nat → UInt8} (value : c.decode (window raw 0 c.width) = some x) :
    Valid (put c s v raw) ∧ Stores c (put c s v raw) (bump v) (xs ++ [x]) := by
  have l := live h (Nat.zero_lt_of_lt space)
  refine ⟨by unfold put; exact write_valid valid l _,⟨by simp [bump,h.length],space,h.small,h.size,h.allocated,?_⟩⟩
  intro i hi
  change i < v.n + 1 at hi
  have fit {j} (hj : j < c.width) := within h (Nat.lt_of_le_of_lt (Nat.le_of_lt_succ hi) space) hj
  by_cases eq : i = v.n
  · subst i
    rw [show (xs ++ [x])[v.n]? = some x by simp [h.length],← value]
    apply congrArg c.decode
    funext j
    simp only [window,bump]
    split
    · rename_i lt
      have bound := fit lt
      simp [put,write,Nat.add_assoc,Nat.add_sub_cancel_left,bound,lt]
    · rfl
  · have prev : i < v.n := by omega
    rw [List.getElem?_append_left (by rw [← h.length]; exact prev),← h.cells i prev]
    apply congrArg c.decode
    funext j
    simp only [window,bump]
    split
    · rename_i lt
      have bound := fit lt
      have endOf := Nat.mul_le_mul_right c.width prev
      rw [Nat.succ_mul] at endOf
      have below : ¬ v.n*c.width ≤ i*c.width+j := by omega
      simp [put,write,Nat.add_assoc,Nat.add_sub_cancel_left,bound,below]
    · rfl

def Apart (v w : Desc) := 0 < v.cap → 0 < w.cap → v.data ≠ w.data

theorem Apart.flip (h : Apart v w) : Apart w v := fun x y => Ne.symm (h y x)

def add (c : Codec A) (s : State) (v : Desc) (base : Nat) (raw : Nat → UInt8) :=
  let (t,w) := prepare c s v base
  (put c t w raw,bump w)

-- Every admission condition concerns the actual request, never the
-- abstract contents we want to prove for the two resulting vectors.
structure Push (c : Codec A) (s : State) (v : Desc) (x : A) (t : State) (w : Desc) : Prop where
  step : ∃ base raw, Room c s v base ∧ c.decode (window raw 0 c.width) = some x ∧
    add c s v base raw = (t,w)

theorem add_ok (valid : Valid s) (h : Stores c s v xs) (other : Stores d s w ys)
    (sep : Apart v w) {out : Desc} (step : Push c s v x t out) :
    Valid t ∧ Stores c t out (xs ++ [x]) ∧ Stores d t w ys ∧ Apart out w := by
  obtain ⟨base,raw,room,value,run⟩ := step.step
  generalize prep : prepare c s v base = result
  obtain ⟨m,u⟩ := result
  obtain ⟨ok,keep,old,sp,choice⟩ := prepare_ok valid h room prep
  simp only [add,prep,Prod.mk.injEq] at run
  obtain ⟨rfl,rfl⟩ := run
  have separate' : Apart u w := by
    intro hu hw eq
    rcases choice with same | fresh
    · have pos : 0 < v.cap := by
        have sz := (ok.owned _ (live old hu)).1
        rw [same,h.size] at sz
        by_cases zero : v.cap = 0
        · simp [zero] at sz
        · omega
      exact sep pos hw (same.symm.trans eq)
    · have ap := fresh _ (live other hw)
      have pos := (valid.owned _ (live other hw)).1
      rw [eq] at ap
      unfold Block.Apart at ap
      omega
  obtain ⟨post,added⟩ := put_ok ok old sp value
  have saved := kept other keep
  refine ⟨post,added,⟨saved.length,saved.bound,saved.small,saved.size,saved.allocated,?_⟩,separate'⟩
  intro i hi
  have up := Nat.zero_lt_of_lt sp
  have wp : 0 < w.cap := by have := saved.bound; omega
  have ap := separate ok (live saved wp) (live old up) (Ne.symm (separate' up wp))
  rw [← saved.cells i hi]
  apply transfer saved i hi
  intro j lt
  unfold put
  exact write_frame ap _ (by unfold Block.Has; omega)

def Stack (c : Codec A) (s : State) (v : Desc) (jobs : List A) := Stores c s v jobs.reverse

def pop (v : Desc) := { v with n := v.n-1 }

theorem pop_ok (h : Stack c s v (x::xs)) :
    0 < v.n ∧ read c s v (v.n-1) = some x ∧ Stack c s (pop v) xs := by
  unfold Stack at *
  rw [List.reverse_cons] at h
  have len : v.n = xs.reverse.length + 1 := by simpa using h.length
  have pos : 0 < v.n := by omega
  refine ⟨pos,?_,⟨by simp [pop,len],Nat.le_trans (Nat.sub_le _ _) h.bound,
    h.small,h.size,h.allocated,?_⟩⟩
  · rw [h.cells _ (by omega)]
    simp [len]
  · intro i hi
    change i < v.n - 1 at hi
    rw [← List.getElem?_append_left (l₂ := [x]) (by omega : i < xs.reverse.length)]
    exact h.cells i (by omega)

-- The wire target ordinal and padding of KEdge are irrelevant in
-- k_bind. Labels can have distinct addresses but decode identically.
def pairs (node : Nat → Option A) : Codec (A × A) :=
  ⟨16,by decide,fun f => do return (← node (word f 0 8),← node (word f 8 8))⟩

def edges (node : Nat → Option A) (label : Nat → Option String) : Codec (String × A) :=
  ⟨24,by decide,fun f => do return (← label (word f 0 8),← node (word f 16 8))⟩

#print axioms prepare_ok
#print axioms add_ok
#print axioms pop_ok
end Pattern.CBind.Arena.Vec
