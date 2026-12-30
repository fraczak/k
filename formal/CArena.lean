/- Native factor workspace in storage.h. Each page starts with the
   two-word KPage header. The unused prefix of data shrinks downwards.
   The stack models prev links. Blocks and epochs are proof witnesses,
   never searched or stored by the C allocator. -/
import Std

namespace Pattern.CBind.Arena

structure Page where
  base : Nat
  cap : Nat
  left : Nat

structure Block where
  ptr : Nat
  size : Nat

structure State where
  pages : List Page
  blocks : List Block
  bytes : Nat → UInt8
  epoch : Nat

structure Page.Well (p : Page) : Prop where
  nonzero : 0 < p.base
  aligned : p.base % 16 = 0
  addressable : p.base + 16 + p.cap ≤ 2^64
  capacity : p.cap % 16 = 0
  cursor : p.left % 16 = 0
  room : p.left ≤ p.cap

def Page.Apart (p r : Page) :=
  p.base + 16 + p.cap ≤ r.base ∨ r.base + 16 + r.cap ≤ p.base

def Page.Owns (p : Page) (b : Block) :=
  p.base + 16 + p.left ≤ b.ptr ∧ b.ptr + b.size ≤ p.base + 16 + p.cap

def Block.Apart (a b : Block) := a.ptr + a.size ≤ b.ptr ∨ b.ptr + b.size ≤ a.ptr

def Block.Has (b : Block) (q : Nat) := b.ptr ≤ q ∧ q < b.ptr + b.size

structure Valid (s : State) : Prop where
  well : ∀ p ∈ s.pages, p.Well
  pages : s.pages.Pairwise Page.Apart
  owned : ∀ b ∈ s.blocks, 0 < b.size ∧ b.ptr % 16 = 0 ∧ ∃ p ∈ s.pages, p.Owns b
  blocks : s.blocks.Pairwise Block.Apart
  zero : ∀ p ∈ s.pages, ∀ q, p.base + 16 ≤ q → q < p.base + 16 + p.left → s.bytes q = 0

def empty (epoch : Nat) : State := ⟨[], [], fun _ => 0, epoch⟩

theorem empty_valid (epoch : Nat) : Valid (empty epoch) := by
  constructor <;> simp [empty]

variable {s t u : State} {a b : Block} {p : Page}

theorem positive (v : Valid s) (live : b ∈ s.blocks) : 0 < b.ptr := by
  obtain ⟨_,_,r,_,lo,_⟩ := v.owned b live
  omega

theorem addressable (v : Valid s) (live : b ∈ s.blocks) : b.ptr < 256^8 := by
  obtain ⟨pos,_,r,hr,_,hi⟩ := v.owned b live
  have := (v.well r hr).addressable
  omega

theorem separate (v : Valid s) (ha : a ∈ s.blocks) (hb : b ∈ s.blocks)
    (ne : a ≠ b) : a.Apart b := by
  let R := fun x y : Block => x ≠ y → x.Apart y
  have pair : s.blocks.Pairwise R := v.blocks.imp (S := R) (fun h _ => h)
  have rev : s.blocks.Pairwise (flip R) := v.blocks.imp (S := flip R) (fun h _ => Or.symm h)
  exact List.Pairwise.forall_of_forall_of_flip (fun _ _ h => (h rfl).elim) pair rev ha hb ne

-- A slot inside the free prefix is disjoint from every live object.
theorem outside (v : Valid s) (hp : p ∈ s.pages) (hb : b ∈ s.blocks)
    (q : Nat) (lo : p.base + 16 ≤ q) (hi : q < p.base + 16 + p.left) : ¬b.Has q := by
  obtain ⟨_,_,r,hr,le,ge⟩ := v.owned b hb
  intro hit
  by_cases eq : p = r
  · subst r; unfold Block.Has at hit; omega
  let R := fun x y : Page => x ≠ y → x.Apart y
  have pair : s.pages.Pairwise R := v.pages.imp (S := R) (fun h _ => h)
  have rev : s.pages.Pairwise (flip R) := v.pages.imp (S := flip R) (fun h _ => Or.symm h)
  have ap : p.Apart r :=
    List.Pairwise.forall_of_forall_of_flip (fun _ _ h => (h rfl).elim) pair rev hp hr eq
  have room := (v.well p hp).room
  unfold Page.Apart at ap
  unfold Block.Has at hit
  omega

-- Any sequence of writes confined to a live block respects the arena.
def write (s : State) (b : Block) (f : Nat → UInt8) : State :=
  { s with bytes := fun q => if b.ptr ≤ q ∧ q < b.ptr + b.size then f (q - b.ptr) else s.bytes q }

theorem write_valid (v : Valid s) (live : b ∈ s.blocks) (f : Nat → UInt8) :
    Valid (write s b f) := by
  refine ⟨v.well,v.pages,v.owned,v.blocks,?_⟩
  intro r hr q lo hi
  exact (if_neg (outside v hr live q lo hi)).trans (v.zero r hr q lo hi)

theorem write_frame (ap : a.Apart b) (f : Nat → UInt8) {q : Nat} (hit : a.Has q) :
    (write s b f).bytes q = s.bytes q := by
  unfold Block.Apart at ap
  unfold Block.Has at hit
  exact if_neg (by omega : ¬(b.ptr ≤ q ∧ q < b.ptr + b.size))

structure Preserves (s t : State) : Prop where
  epoch : t.epoch = s.epoch
  live : ∀ b ∈ s.blocks, b ∈ t.blocks
  frame : ∀ b ∈ s.blocks, ∀ q, b.Has q → t.bytes q = s.bytes q

theorem Preserves.trans (st : Preserves s t) (tu : Preserves t u) : Preserves s u :=
  ⟨tu.epoch.trans st.epoch, fun x h => tu.live x (st.live x h),
   fun x h q hx => (tu.frame x (st.live x h) q hx).trans (st.frame x h q hx)⟩

def round16 (n : Nat) := (n + 15) / 16 * 16

-- Unsigned 64-bit (n + 15) & ~(size_t)15, before the page decision.
theorem mask {n : Nat} (bound : n + 15 < 2^64) :
    (n + 15) &&& (2^64 - 1 - 15) = round16 n := by
  let x := n + 15
  let y := 2^64 - 1 - 15
  have div : (x &&& y) / 2^4 = x / 2^4 := by
    rw [Nat.and_div_two_pow,show y / 2^4 = 2^60 - 1 by decide]
    apply Nat.and_two_pow_sub_one_of_lt_two_pow
    exact (Nat.div_lt_iff_lt_mul (by decide)).mpr bound
  have mod : (x &&& y) % 2^4 = 0 := by
    rw [Nat.and_mod_two_pow,show y % 2^4 = 0 by decide,Nat.and_zero]
  change x &&& y = x / 16 * 16
  omega

theorem request {n width : Nat} (w : 0 < width) (guard : n ≤ (2147483647 - 16) / width) :
    n * width ≤ round16 (n * width) ∧ round16 (n * width) < 2147483647 ∧
    round16 (n * width) % 16 = 0 ∧ (round16 (n * width) = 0 ↔ n = 0) := by
  have lim := (Nat.le_div_iff_mul_le w).mp guard
  have h : n * width = 0 ↔ n = 0 := by simp [Nat.mul_eq_zero, Nat.ne_of_gt w]
  unfold round16
  omega

def fresh (base size : Nat) : Page :=
  let cap := if size < 65536 then 65536 else size
  ⟨base,cap,cap⟩

-- The platform supplies a fresh aligned extent on successful calloc.
-- Only the new payload is zeroed. The header is represented by Page.
structure Available (s : State) (p : Page) : Prop where
  nonzero : 0 < p.base
  aligned : p.base % 16 = 0
  addressable : p.base + 16 + p.cap ≤ 2^64
  separate : ∀ r ∈ s.pages, p.Apart r

def push (s : State) (p : Page) : State :=
  { s with
    pages := p :: s.pages
    bytes := fun q => if p.base + 16 ≤ q ∧ q < p.base + 16 + p.cap then 0 else s.bytes q }

theorem push_ok (v : Valid s) (av : Available s p) (well : p.Well) :
    Valid (push s p) ∧ Preserves s (push s p) := by
  refine ⟨⟨?_,List.pairwise_cons.mpr ⟨av.separate,v.pages⟩,?_,v.blocks,?_⟩,⟨rfl,fun _ h => h,?_⟩⟩
  · intro r hr
    rcases List.mem_cons.mp hr with rfl | h
    · exact well
    · exact v.well r h
  · intro x hx
    obtain ⟨pos,align,r,hr,owns⟩ := v.owned x hx
    exact ⟨pos,align,r,List.mem_cons_of_mem _ hr,owns⟩
  · intro r hr q lo hi
    simp only [push]
    split
    · rfl
    · rcases List.mem_cons.mp hr with rfl | h
      · have := well.room; omega
      · exact v.zero r h q lo hi
  · intro x hx q hit
    obtain ⟨_,_,r,hr,le,ge⟩ := v.owned x hx
    have sep := av.separate r hr
    unfold Page.Apart at sep
    unfold Block.Has at hit
    exact if_neg (by omega : ¬(p.base + 16 ≤ q ∧ q < p.base + 16 + p.cap))

structure Grant (s t : State) (b : Block) (n : Nat) : Prop where
  valid : Valid t
  keeps : Preserves s t
  live : b ∈ t.blocks
  size : b.size = n
  apart : ∀ a ∈ s.blocks, b.Apart a
  zero : ∀ i < n, t.bytes (b.ptr + i) = 0

def carve (s : State) (p : Page) (tail : List Page) (n : Nat) : State × Block :=
  let r := { p with left := p.left - round16 n }
  let b := Block.mk (p.base + 16 + r.left) n
  ({ s with pages := r :: tail, blocks := b :: s.blocks }, b)

theorem carve_ok (v : Valid s) {tail : List Page} (head : s.pages = p :: tail)
    {n : Nat} (pos : 0 < n) (room : round16 n ≤ p.left) :
    Grant s (carve s p tail n).1 (carve s p tail n).2 n := by
  let r := { p with left := p.left - round16 n }
  let x := Block.mk (p.base + 16 + r.left) n
  have hp : p ∈ s.pages := by simp [head]
  obtain ⟨nonzero,align,addr,multiple,aligned,limit⟩ := v.well p hp
  have size : n ≤ round16 n ∧ round16 n % 16 = 0 := by unfold round16; omega
  have hr : r.Well := by
    refine ⟨nonzero,align,addr,multiple,?_,?_⟩ <;> simp only [r] <;> omega
  have freshBlock : ∀ a ∈ s.blocks, x.Apart a := by
    intro a ha
    have positiveSize := (v.owned a ha).1
    apply Classical.byContradiction
    intro overlap
    have outside' := outside v hp ha (max a.ptr x.ptr)
    simp only [Block.Apart,x,r] at overlap outside'
    apply outside' (by omega) (by omega)
    unfold Block.Has; omega
  have sep := v.pages
  rw [head,List.pairwise_cons] at sep
  refine ⟨⟨?_,List.pairwise_cons.mpr ⟨sep.1,sep.2⟩,?_,List.pairwise_cons.mpr
    ⟨freshBlock,v.blocks⟩,?_⟩,⟨rfl,fun _ h => List.mem_cons_of_mem _ h,fun _ _ _ _ => rfl⟩,
    List.mem_cons_self, rfl, freshBlock,?_⟩
  · intro z hz
    rcases List.mem_cons.mp hz with eq | h
    · exact eq.symm ▸ hr
    · exact v.well z (by rw [head]; exact List.mem_cons_of_mem _ h)
  · intro y hy
    change y ∈ x :: s.blocks at hy
    rcases List.mem_cons.mp hy with rfl | h
    · refine ⟨pos,?_,r,List.mem_cons_self,?_⟩
      · simp only [x,r]; omega
      · simp only [Page.Owns,x,r]; omega
    obtain ⟨h₁,h₂,z,hz,oz⟩ := v.owned y h
    refine ⟨h₁,h₂,?_⟩
    rw [head] at hz
    rcases List.mem_cons.mp hz with rfl | h'
    · refine ⟨r,List.mem_cons_self,?_⟩
      simp only [Page.Owns,r] at oz ⊢; omega
    · exact ⟨z,List.mem_cons_of_mem _ h',oz⟩
  · intro z hz q lo hi
    change z ∈ r :: tail at hz
    rcases List.mem_cons.mp hz with rfl | h
    · apply v.zero p hp q lo
      simp only [r] at hi; omega
    · exact v.zero z (by rw [head]; exact List.mem_cons_of_mem _ h) q lo hi
  · intro i hi
    change s.bytes (x.ptr + i) = 0
    apply v.zero p hp <;> simp only [x,r] <;> omega

-- Successful, nonempty requests. supply is consulted exactly when a
-- new page is required. Zero requests return NULL without changing s.
def refill (s : State) (n base : Nat) :=
  let p := fresh base (round16 n)
  carve (push s p) p s.pages n

def alloc (s : State) (n base : Nat) : State × Block :=
  match s.pages with
  | [] => refill s n base
  | p :: tail => if round16 n > p.left then refill s n base else carve s p tail n

def Supply (s : State) (n base : Nat) :=
  (∀ p tail, s.pages = p :: tail → round16 n > p.left) → Available s (fresh base (round16 n))

theorem refill_ok {n base : Nat} (v : Valid s) (pos : 0 < n)
    (av : Available s (fresh base (round16 n))) :
    Grant s (refill s n base).1 (refill s n base).2 n := by
  let p := fresh base (round16 n)
  have well : p.Well := by
    refine ⟨av.nonzero,av.aligned,av.addressable,?_,?_,Nat.le_refl _⟩ <;>
      simp only [p,fresh,round16] <;> split <;> omega
  obtain ⟨ok,keeps⟩ := push_ok v av well
  have room : round16 n ≤ p.left := by simp only [p,fresh]; split <;> omega
  have g := carve_ok ok (p := p) (tail := s.pages) rfl pos room
  exact ⟨g.valid,keeps.trans g.keeps,g.live,g.size,g.apart,g.zero⟩

theorem alloc_ok {n base : Nat} (v : Valid s) (pos : 0 < n) (av : Supply s n base) :
    Grant s (alloc s n base).1 (alloc s n base).2 n := by
  unfold alloc
  cases h : s.pages with
  | nil => exact refill_ok v pos (av (by simp [h]))
  | cons p tail =>
    by_cases reload : round16 n > p.left
    · simp only [if_pos reload]
      exact refill_ok v pos (av (by simp [h,reload]))
    · simp only [if_neg reload]
      exact carve_ok v h pos (Nat.le_of_not_gt reload)

-- The guard eliminates oversized requests before multiplication.
-- A zero count has a separate NULL result and needs no fresh page.
def kAlloc (s : State) (n width base : Nat) : Option (State × Option Block) :=
  if n > (2147483647 - 16) / width then none
  else if round16 (n * width) = 0 then some (s,none)
  else
    let result := alloc s (n * width) base
    some (result.1,some result.2)

theorem kAlloc_ok (v : Valid s) {n width base : Nat} (w : 0 < width)
    (av : 0 < n → n ≤ (2147483647 - 16) / width → Supply s (n * width) base) :
    if n > (2147483647 - 16) / width then kAlloc s n width base = none
    else if n = 0 then kAlloc s n width base = some (s,none)
    else ∃ t b, kAlloc s n width base = some (t,some b) ∧ Grant s t b (n * width) := by
  split
  · rename_i h
    simp [kAlloc,h]
  · rename_i h
    have le := Nat.le_of_not_gt h
    have no := (request w le).2.2.2
    simp only [kAlloc,if_neg h,no]
    split
    · rfl
    · rename_i ne
      have pos := Nat.pos_of_ne_zero ne
      exact ⟨_,_,rfl,alloc_ok v (Nat.mul_pos pos w) (av pos le)⟩

-- Copy into a fresh allocation. This is the data operation of k_grow.
-- The cap word is a separate caller-owned lvalue, updated afterwards.
def copy (t : State) (src dst : Block) :=
  write t dst (fun i => if i < src.size then t.bytes (src.ptr + i) else t.bytes (dst.ptr + i))

theorem grow {n : Nat} (g : Grant s t b n) (old : a ∈ s.blocks) (fits : a.size ≤ n) :
    Valid (copy t a b) ∧ Preserves s (copy t a b) ∧
    (∀ i < a.size, (copy t a b).bytes (b.ptr + i) = s.bytes (a.ptr + i)) ∧
    (∀ i, a.size ≤ i → i < n → (copy t a b).bytes (b.ptr + i) = 0) := by
  have size := g.size
  refine ⟨write_valid g.valid g.live _,⟨g.keeps.epoch,g.keeps.live,?_⟩,?_,?_⟩
  · intro x hx q hit
    exact (write_frame (s := t) (Or.symm (g.apart x hx) : x.Apart b) _ hit).trans
      (g.keeps.frame x hx q hit)
  · intro i hi
    have room : b.ptr + i < b.ptr + b.size := by omega
    simpa [copy,write,room,show b.ptr + i - b.ptr = i by omega,hi] using g.keeps.frame a old (a.ptr + i) (by unfold Block.Has; omega)
  · intro i lo hi
    have room : b.ptr + i < b.ptr + b.size := by omega
    simp [copy,write,room,show b.ptr + i - b.ptr = i by omega,Nat.not_lt.mpr lo,g.zero i hi]

def nextCap (cap : Nat) := if cap = 0 then 4 else cap * 2

theorem doubling {cap width : Nat} (w : 0 < width)
    (prior : cap * width ≤ 2147483647 - 16) :
    nextCap cap < 2^32 ∧ cap * width ≤ nextCap cap * width := by
  have le := Nat.mul_le_mul_left cap w
  rw [Nat.mul_one] at le
  constructor
  · unfold nextCap; split <;> omega
  · apply Nat.mul_le_mul_right
    unfold nextCap; split <;> omega

-- Compose allocation and copy for an existing, full vector. The first
-- allocation (cap = 0, old = NULL) uses kAlloc_ok directly with n = 4.
theorem grow_request {cap width base : Nat} (v : Valid s) (live : a ∈ s.blocks)
    (w : 0 < width) (len : a.size = cap * width)
    (guard : nextCap cap ≤ (2147483647 - 16) / width)
    (av : Supply s (nextCap cap * width) base) :
    nextCap cap < 2^32 ∧ ∃ t b,
      kAlloc s (nextCap cap) width base = some (t,some b) ∧
      Grant s t b (nextCap cap * width) ∧ Valid (copy t a b) ∧ Preserves s (copy t a b) ∧
      (∀ i < a.size, (copy t a b).bytes (b.ptr + i) = s.bytes (a.ptr + i)) ∧
      (∀ i, a.size ≤ i → i < nextCap cap * width → (copy t a b).bytes (b.ptr + i) = 0) := by
  have le : cap * width ≤ nextCap cap * width := by
    apply Nat.mul_le_mul_right
    unfold nextCap; split <;> omega
  have safe := doubling w (Nat.le_trans le ((Nat.le_div_iff_mul_le w).mp guard))
  have ne : nextCap cap ≠ 0 := by unfold nextCap; split <;> omega
  have ok := kAlloc_ok v w (n := nextCap cap) (fun _ _ => av)
  rw [if_neg (Nat.not_lt.mpr guard),if_neg ne] at ok
  obtain ⟨t,b,eq,g⟩ := ok
  exact ⟨safe.1,t,b,eq,g,grow g live (len ▸ le)⟩

-- The page list is the prev chain, with NULL represented by [].
-- Record each free before proceeding to the saved predecessor.
def release : List Page → List Nat
  | [] => []
  | p :: tail => p.base :: release tail

def reset (s : State) := (release s.pages, empty (s.epoch+1))

def Live (s : State) (epoch : Nat) (b : Block) := epoch = s.epoch ∧ b ∈ s.blocks

theorem reset_ok (v : Valid s) :
    (reset s).1 = s.pages.map Page.base ∧ (reset s).1.Nodup ∧
    Valid (reset s).2 ∧ (reset s).2.pages = [] ∧ ∀ e x, ¬ Live (reset s).2 e x := by
  have released : ∀ ps, release ps = ps.map Page.base := by
    intro ps
    induction ps <;> simp_all only [release,List.map_nil,List.map_cons]
  refine ⟨released _,?_,empty_valid _,rfl,by simp [Live,reset,empty]⟩
  simp only [reset,released,List.Nodup,List.pairwise_map]
  exact v.pages.imp (fun h => by unfold Page.Apart at h; omega)

-- Arbitrary allocations and writes may interleave with reset. A new
-- page can reuse any old address after reset, including a node's base.
inductive Trace : State → State → Prop where
  | start : Trace x x
  | allocate : Trace x y → 0 < n → Supply y n base → Trace x (alloc y n base).1
  | store : Trace x y → z ∈ y.blocks → Trace x (write y z f)
  | clear : Trace x y → Trace x (reset y).2

theorem trace_ok (v : Valid s) (run : Trace s t) : Valid t ∧ s.epoch ≤ t.epoch ∧
    (s.epoch = t.epoch → ∀ x ∈ s.blocks, x ∈ t.blocks) := by
  induction run with
  | start => exact ⟨v,Nat.le_refl _,fun _ _ h => h⟩
  | allocate _ pos av ih =>
    have g := alloc_ok ih.1 pos av
    refine ⟨g.valid,?_,?_⟩
    · rw [g.keeps.epoch]; exact ih.2.1
    · intro eq x hx
      exact g.keeps.live x (ih.2.2 (eq.trans g.keeps.epoch) x hx)
  | store _ live ih => exact ⟨write_valid ih.1 live _,ih.2⟩
  | clear _ ih =>
    refine ⟨empty_valid _,Nat.le_succ_of_le ih.2.1,?_⟩
    intro eq
    exact (Nat.ne_of_lt (Nat.lt_succ_of_le ih.2.1) eq).elim

theorem expires (v : Valid s) {e : Nat} (live : Live s e b) (later : Trace (reset s).2 t) :
    ¬Live t e b := by
  have lt : s.epoch + 1 ≤ t.epoch := (trace_ok (reset_ok v).2.2.1 later).2.1
  intro again
  have := live.1.symm.trans again.1
  omega

#print axioms mask
#print axioms request
#print axioms kAlloc_ok
#print axioms alloc_ok
#print axioms grow
#print axioms doubling
#print axioms grow_request
#print axioms reset_ok
#print axioms trace_ok
#print axioms expires
end Pattern.CBind.Arena
