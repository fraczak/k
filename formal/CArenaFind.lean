/- Connect the native byte arena to the word semantics of k_find.
   One K_NEW(KNode,1) block per node. Like the native checks, use
   64-bit, little-endian pointer representations with zero for NULL. -/
import formal.CArena
import formal.CFindMemory

namespace Pattern.CBind.Arena

def word (f : Nat → UInt8) (q : Nat) : Nat → Nat
  | 0 => 0
  | n+1 => (f q).toNat + 256 * word f (q+1) n

def byte (v : Nat) : Nat → UInt8
  | 0 => UInt8.ofNat v
  | i+1 => byte (v/256) i

theorem word_load {n q v : Nat} {f : Nat → UInt8} (small : v < 256^n)
    (bytes : ∀ i < n, f (q+i) = byte v i) : word f q n = v := by
  induction n generalizing q v with
  | zero => simp at small; exact (Nat.eq_zero_of_le_zero (by omega : v ≤ 0)).symm
  | succ n ih =>
    rw [Nat.pow_succ] at small
    have h : word f (q+1) n = v/256 := by
      apply ih ((Nat.div_lt_iff_lt_mul (by decide)).mpr small)
      intro i lt
      rw [show q+1+i = q+(i+1) by omega,bytes (i+1) (by omega)]; rfl
    rw [word,h,show f q = byte v 0 by simpa using bytes 0 (by omega), byte]
    exact Nat.mod_add_div v 256

theorem word_eq {n q : Nat} {f g : Nat → UInt8}
    (same : ∀ i < n, f (q+i) = g (q+i)) : word f q n = word g q n := by
  induction n generalizing q with
  | zero => rfl
  | succ n ih =>
    have first : f q = g q := by simpa using same 0 (by omega)
    rw [word,word,first,ih (q := q+1)]
    intro i lt
    rw [show q+1+i = q+(i+1) by omega]
    exact same _ (by omega)

variable {N : Type} {s t : State} {b : Block}

-- The compiler supplies offsetof(KNode,rep) and sizeof(KNode).
structure Nodes (N : Type) where
  obj : N → Block
  off : Nat
  injective : ∀ i j, obj i = obj j → i = j
  fits : ∀ i, off + 8 ≤ (obj i).size

def Nodes.slot (d : Nodes N) (i : N) := (d.obj i).ptr + d.off

structure Ready (s : State) (d : Nodes N) : Prop where
  valid : Valid s
  live : ∀ i, d.obj i ∈ s.blocks

variable {d : Nodes N} {p : N → Option N}

theorem Nodes.has (d : Nodes N) (x : N) {i : Nat} (lt : i < 8) :
    (d.obj x).Has (d.slot x + i) := by
  have := d.fits x
  unfold Block.Has Nodes.slot; omega

def layout (r : Ready s d) : Memory.Layout N where
  base i := (d.obj i).ptr
  offset := d.off
  live i := Nat.ne_of_gt (positive r.valid (r.live i))
  unique i j eq := by
    change (d.obj i).ptr = (d.obj j).ptr at eq
    apply d.injective
    by_cases h : d.obj i = d.obj j
    · exact h
    have ap := separate r.valid (r.live i) (r.live j) h
    have a := d.fits i
    have b' := d.fits j
    unfold Block.Apart at ap
    omega

-- The heap projection exposes exactly the parent fields.
noncomputable def slots (s : State) (d : Nodes N) : Memory.Heap := by
  classical
  exact fun q => if ∃ i, q = d.slot i then some (word s.bytes q 8) else none

def Encodes (s : State) (d : Nodes N) (p : N → Option N) :=
  ∀ i, word s.bytes (d.slot i) 8 = ((p i).map (fun j => (d.obj j).ptr)).getD 0

theorem holds (r : Ready s d) (h : Encodes s d p) :
    Memory.Holds (layout r) (slots s d) p := by
  intro i
  change slots s d (d.slot i) = _
  rw [slots,if_pos (show ∃ j, d.slot i = d.slot j from ⟨i,rfl⟩),h i]
  rfl

theorem retained (r : Ready s d) (h : Encodes s d p) (v : Valid t) (keep : Preserves s t) :
    Ready t d ∧ Encodes t d p := by
  refine ⟨⟨v,fun i => keep.live _ (r.live i)⟩,?_⟩
  intro i
  rw [← h i]
  exact word_eq (fun j hj => keep.frame _ (r.live i) _ (d.has i hj))

theorem null_rep {n off : Nat} (g : Grant s t b n) (fit : off + 8 ≤ n) :
    word t.bytes (b.ptr + off) 8 = 0 := by
  apply word_load (by decide)
  intro i hi
  rw [Nat.add_assoc,g.zero (off+i) (by omega)]
  clear hi
  induction i with
  | zero => rfl
  | succ i ih => exact ih

-- A redirect can change only the eight bytes of the destination field.
def redirectBytes (s : State) (d : Nodes N) (x z : N) :=
  write s (d.obj x) (fun i =>
    if d.off ≤ i ∧ i < d.off + 8 then byte (d.obj z).ptr (i - d.off)
    else s.bytes ((d.obj x).ptr + i))

theorem redirectFrame (x z : N) (q : Nat) (away : q < d.slot x ∨ d.slot x + 8 ≤ q) :
    (redirectBytes s d x z).bytes q = s.bytes q := by
  simp only [redirectBytes,write]
  unfold Nodes.slot at away
  split
  · split
    · omega
    · rw [show (d.obj x).ptr + (q - (d.obj x).ptr) = q by omega]
  · rfl

variable [DecidableEq N]

theorem redirect_ok (r : Ready s d) (h : Encodes s d p) (x z : N) :
    Ready (redirectBytes s d x z) d ∧ Encodes (redirectBytes s d x z) d (redirect p x z) := by
  refine ⟨⟨write_valid r.valid (r.live x) _,r.live⟩,?_⟩
  intro i
  by_cases eq : i = x
  · subst i
    simp only [redirect,if_pos rfl,Option.map_some,Option.getD_some]
    apply word_load (addressable r.valid (r.live z))
    intro j hj
    have hit := d.has x hj
    simp only [redirectBytes,write,if_pos (show _ ∧ _ from hit)]
    unfold Nodes.slot
    rw [show (d.obj x).ptr + d.off + j - (d.obj x).ptr = d.off + j by omega,
        if_pos (by omega), Nat.add_sub_cancel_left]
  · simp only [redirect,if_neg eq,← h i]
    have ap := separate r.valid (r.live i) (r.live x) (fun e => eq (d.injective i x e))
    exact word_eq (fun j hj => write_frame ap _ (d.has i hj))

omit [DecidableEq N] in
theorem same_slots {h : Memory.Heap} (r : Ready s d) (enc : Encodes t d p)
    (ok : Memory.Holds (layout r) h p) (frame : Memory.Frame (layout r) (slots s d) h) :
    h = slots t d := by
  funext q
  by_cases atSlot : ∃ i, q = d.slot i
  · obtain ⟨i,rfl⟩ := atSlot
    rw [slots,if_pos (show ∃ j, d.slot i = d.slot j from ⟨i,rfl⟩),enc i]
    exact ok i
  · rw [frame q (fun i eq => atSlot ⟨i,eq⟩)]
    simp only [slots,if_neg atSlot]

theorem store_agrees (r : Ready s d) (enc : Encodes s d p) (x z : N) :
    Memory.store (slots s d) d.off (d.obj x).ptr (d.obj z).ptr =
      some (slots (redirectBytes s d x z) d) := by
  obtain ⟨_,step,ok,frame⟩ := Memory.write (holds r enc) x z
  rw [same_slots r (redirect_ok r enc x z).2 ok frame] at step
  exact step

def ByteFrame (s t : State) (d : Nodes N) :=
  ∀ q, (∀ i, q < d.slot i ∨ d.slot i + 8 ≤ q) → t.bytes q = s.bytes q

-- Replay precisely the redirects of the halving algorithm. Each store
-- is an in-bounds byte update. No other operation changes the arena.
theorem replay (r : Ready s d) (enc : Encodes s d p)
    {fuel : Nat} {x y : N} {p' : N → Option N} (done : find fuel p x = some (y,p')) :
    ∃ t, Ready t d ∧ Encodes t d p' ∧ ByteFrame s t d ∧
      t.pages = s.pages ∧ t.blocks = s.blocks ∧ t.epoch = s.epoch := by
  induction fuel generalizing s p x with
  | zero => contradiction
  | succ fuel ih =>
    cases xy : p x with
    | none =>
      simp [find,xy] at done
      obtain ⟨rfl,rfl⟩ := done
      exact ⟨s,r,enc,fun _ _ => rfl,rfl,rfl,rfl⟩
    | some j =>
      cases jz : p j with
      | none =>
        simp [find,xy,jz] at done
        exact ih r enc done
      | some z =>
        simp [find,xy,jz] at done
        obtain ⟨r',enc'⟩ := redirect_ok r enc x z
        obtain ⟨t,ready,final,frame,rest⟩ := ih r' enc' done
        exact ⟨t,ready,final,fun q away =>
          (frame q away).trans (redirectFrame x z q (away x)),rest⟩

theorem find_bytes {root : N → N} {rank : N → Nat}
    (forest : Forest p root rank) (r : Ready s d) (enc : Encodes s d p)
    (x : N) (fuel : Nat) (room : rank x < fuel) :
    ∃ t p', Memory.run Memory.halving d.off fuel (slots s d) (d.obj x).ptr =
        some ((d.obj (root x)).ptr,slots t d) ∧
      Ready t d ∧ Encodes t d p' ∧ Forest p' root rank ∧ ByteFrame s t d ∧
      t.pages = s.pages ∧ t.blocks = s.blocks ∧ t.epoch = s.epoch := by
  obtain ⟨p',done,inv⟩ := find_ok forest x fuel room
  obtain ⟨t,ready,final,rest⟩ := replay r enc done
  obtain ⟨h,run,ok,frame⟩ := Memory.simulates (holds r enc) fuel x _ _ done
  rw [same_slots r final ok frame] at run
  exact ⟨t,p',run,ready,final,inv,rest⟩

#print axioms retained
#print axioms null_rep
#print axioms store_agrees
#print axioms find_bytes
end Pattern.CBind.Arena
