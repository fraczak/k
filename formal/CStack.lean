/- Native KFrame records in the arena vector of k_run_rule.
   The stack descriptor itself is a local variable. A word in a frame
   is a cursor into a production, not a mutable copy of its steps. -/
import formal.CBindFrame

namespace Pattern.CBind.Arena.Frames
open Vec Loop

@[ext] structure Frame where
  rule : Nat
  data : Nat
  n : Nat
  cap : Nat
  start : Nat
  events : Nat

def Frame.Fits (f : Frame) : Prop :=
  f.rule < 256^8 ∧ f.data < 256^8 ∧ f.n < 256^4 ∧
  f.cap < 256^4 ∧ f.start < 256^4 ∧ f.events < 256^4

def Frame.advance (f : Frame) := {f with data := f.data + 48, n := f.n - 1}

def unpack (raw : Nat → UInt8) : Frame :=
  ⟨word raw 0 8, word raw 8 8, word raw 16 4, word raw 20 4,
    word raw 24 4, word raw 28 4⟩

def frames : Codec Frame := ⟨32,by decide,fun raw => some (unpack raw)⟩

def pack (f : Frame) (j : Nat) : UInt8 :=
  if j < 8 then byte f.rule j
  else if j < 16 then byte f.data (j-8)
  else if j < 20 then byte f.n (j-16)
  else if j < 24 then byte f.cap (j-20)
  else if j < 28 then byte f.start (j-24)
  else byte f.events (j-28)

variable {m t : State} {v w : Desc} {f : Frame} {xs : List Frame} {base : Nat}

attribute [local irreducible] word

theorem load (fit : f.Fits) : frames.decode (window (pack f) 0 frames.width) = some f := by
  obtain ⟨a,b,c,d,e,g⟩ := fit
  change some (unpack _) = some f
  apply congrArg some
  apply Frame.ext
  all_goals
    simp only [unpack]
    apply word_load (by assumption)
    intro i hi
    simp only [window,frames,pack,Nat.zero_add]
    repeat' first | rw [if_pos (by omega)] | rw [if_neg (by omega)]
    all_goals first | rfl | exact congrArg (byte _) (by omega)

-- Every other live arena block stays outside the (possibly relocated)
-- stack, with its original bytes and address.
def Saved (m : State) (v : Desc) (t : State) (w : Desc) :=
  t.epoch = m.epoch ∧ ∀ b, Outside m v b → Outside t w b ∧ Same m t b

theorem push (valid : Valid m) (s : Stack frames m v xs) (fit : f.Fits)
    (room : Room frames m v base) (eq : add frames m v base (pack f) = (t,w)) :
    Valid t ∧ Stack frames t w (f::xs) ∧ Saved m v t w := by
  have op : Push frames m v f t w := ⟨base,_,room,load fit,eq⟩
  obtain ⟨ok,store,_,_⟩ := add_ok valid s (Vec.start frames m) (fun _ h => by cases h) op
  refine ⟨ok,by simpa [Stack] using store,?_,fun b old => ?_⟩
  · generalize prep : prepare frames m v base = result
    obtain ⟨u,z⟩ := result
    have keep := (prepare_ok valid s room prep).2.1
    simp only [add,prep,Prod.mk.injEq] at eq
    rw [← eq.1]
    exact keep.epoch
  obtain ⟨outside,same,_⟩ := push_outside valid s op old
  exact ⟨outside,same⟩

def topBytes (m : State) (v : Desc) :=
  window m.bytes (v.data.ptr + (v.n-1)*32) 32

def top (m : State) (v : Desc) := unpack (topBytes m v)

theorem peek (s : Stack frames m v (f::xs)) :
    0 < v.n ∧ top m v = f ∧ Stack frames m (pop v) xs := by
  obtain ⟨pos,cell,rest⟩ := pop_ok s
  exact ⟨pos,Option.some.inj cell,rest⟩

-- The two field stores in *f->word.v++ followed by f->word.n--.
-- Work from the bytes read at the current top, never a saved stack address.
def patch (raw : Nat → UInt8) (j : Nat) :=
  if 8 ≤ j ∧ j < 20 then pack (unpack raw).advance j else raw j

def advance (m : State) (v : Desc) := put frames m (pop v) (patch (topBytes m v))

theorem patch_value {raw : Nat → UInt8} (eq : unpack raw = f)
    (fit : f.advance.Fits) :
    frames.decode (window (patch raw) 0 frames.width) = some f.advance := by
  have saved (q n : Nat) (h : q+n ≤ 8 ∨ 20 ≤ q) (lim : q+n ≤ 32) :
      word (window (patch raw) 0 frames.width) q n = word raw q n := by
    apply word_eq
    intro i hi
    simp only [window,frames,patch,Nat.zero_add,if_pos (show q+i < 32 by omega),
      if_neg (show ¬(8 ≤ q+i ∧ q+i < 20) by omega)]
  have same (q n : Nat) (lo : 8 ≤ q) (hi : q+n ≤ 20) :
      word (window (patch raw) 0 frames.width) q n =
      word (window (pack f.advance) 0 frames.width) q n := by
    apply word_eq
    intro i lt
    simp only [window,patch,Nat.zero_add,eq,if_pos (show 8 ≤ q+i ∧ q+i < 20 by omega)]
  change some (unpack _) = some _
  apply congrArg some
  have dec : unpack (window (pack f.advance) 0 frames.width) = f.advance :=
    Option.some.inj (load fit)
  apply Frame.ext
  · exact (saved 0 8 (by decide) (by decide)).trans (congrArg Frame.rule eq)
  · exact (same 8 8 (by decide) (by decide)).trans (congrArg Frame.data dec)
  · exact (same 16 4 (by decide) (by decide)).trans (congrArg Frame.n dec)
  · exact (saved 20 4 (by decide) (by decide)).trans (congrArg Frame.cap eq)
  · exact (saved 24 4 (by decide) (by decide)).trans (congrArg Frame.start eq)
  · exact (saved 28 4 (by decide) (by decide)).trans (congrArg Frame.events eq)

-- Replacing the top record is a pop and a non-growing push at the
-- same address. The descriptor has its original value afterwards.
theorem advance_ok (valid : Valid m) (s : Stack frames m v (f::xs))
    (fit : f.advance.Fits) :
    Valid (advance m v) ∧ Stack frames (advance m v) v (f.advance::xs) ∧
      Saved m v (advance m v) v := by
  obtain ⟨pos,eq,rest⟩ := peek s
  have less : (pop v).n < (pop v).cap := by
    have := s.bound
    simp [pop]; omega
  have back : bump (pop v) = v := by
    simp [bump,pop,Nat.sub_add_cancel pos]
  have op : Push frames m (pop v) f.advance (advance m v) v := by
    refine ⟨0,patch (topBytes m v),fun full => (Nat.ne_of_lt less full).elim,
      patch_value eq fit,?_⟩
    simp only [add,prepare,if_neg (Nat.ne_of_lt less),back,advance]
  obtain ⟨ok,store,_,_⟩ := add_ok valid rest (Vec.start frames m) (fun _ h => by cases h) op
  refine ⟨ok,by simpa [Stack] using store,rfl,fun b old => ?_⟩
  obtain ⟨outside,same,_⟩ := push_outside valid rest op (b := b) old
  exact ⟨outside,same⟩

-- Keep the original backing vector, including the consumed prefix.
-- cap is copied once and is not a bound relative to the moving cursor.
structure Cursor (f : Frame) (a : Desc) (k : Nat) : Prop where
  data : f.data = a.data.ptr + k*48
  left : k + f.n = a.n
  capacity : f.cap = a.cap

-- Each KStep occupies 48 bytes. Its first field is the opcode and
-- its second is the call pointer. Only a K_CALL interprets that pointer.
def calls : Codec Nat :=
  ⟨48,by decide,fun raw =>
    if word raw 0 4 = 0 then some (word raw 8 8) else none⟩

variable {a : Desc} {k : Nat} {words : List Nat}

theorem fetch (store : Stores calls m a words) (cur : Cursor f a k)
    (more : 0 < f.n) :
    (∀ j < 48, a.data.Has (f.data+j)) ∧
    calls.decode (window m.bytes f.data 48) = words[k]? ∧ Cursor f.advance a (k+1) := by
  have lt : k < a.n := by have := cur.left; omega
  refine ⟨?_,?_,⟨?_,?_,cur.capacity⟩⟩
  · intro j hj
    have fit := within store (Nat.lt_of_lt_of_le lt store.bound) (j := j) hj
    change k*48 + j < a.data.size at fit
    unfold Block.Has
    rw [cur.data]; omega
  · rw [cur.data]
    exact store.cells k lt
  · simp [Frame.advance,cur.data,Nat.add_mul,Nat.add_assoc]
  · have := cur.left
    simp [Frame.advance]; omega

-- The one-past address must fit in a native pointer even when the last
-- active instruction is the final slot of the allocation.
theorem advance_fits (fit : f.Fits) (store : Stores calls m a words)
    (cur : Cursor f a k) (more : 0 < f.n)
    (endPtr : a.data.ptr + a.data.size < 256^8) : f.advance.Fits := by
  have size : a.data.size = a.cap*48 := store.size
  have := cur.left
  have bound := store.bound
  obtain ⟨rule,_,n,cap,start,events⟩ := fit
  exact ⟨rule,by simp only [Frame.advance,cur.data]; omega,
    by simp only [Frame.advance]; omega,cap,start,events⟩

-- A call advances the parent before any possible stack growth by the
-- child. The instruction buffer remains live at the same address.
theorem dispatch {addr : Nat} (valid : Valid m) (s : Stack frames m v (f::xs))
    (fit : f.Fits) (store : Stores calls m a words) (apart : a.data ≠ v.data)
    (cur : Cursor f a k) (more : 0 < f.n) (endPtr : a.data.ptr + a.data.size < 256^8)
    (step : words[k]? = some addr) :
    let head := top m v
    let code := window m.bytes head.data 48
    word code 0 4 = 0 ∧ word code 8 8 = addr ∧
    Valid (advance m v) ∧ Stack frames (advance m v) v (f.advance::xs) ∧
    Stores calls (advance m v) a words ∧ Cursor f.advance a (k+1) := by
  obtain ⟨_,ptr,next⟩ := fetch store cur more
  obtain ⟨ok,stack,keep⟩ := advance_ok valid s (advance_fits fit store cur more endPtr)
  dsimp only
  rw [(peek s).2.1]
  rw [step] at ptr
  simp only [calls] at ptr
  split at ptr
  · rename_i op
    refine ⟨op,Option.some.inj ptr,ok,stack,vector_kept valid store ?_,next⟩
    intro cap
    obtain ⟨safe,same⟩ := keep.2 _ ⟨live store cap,apart⟩
    exact ⟨safe.1,same⟩
  contradiction

#print axioms push
#print axioms advance_ok
#print axioms dispatch
end Pattern.CBind.Arena.Frames
