/- Memory events of the first pass of k_parse. Project an interleaved
   construction onto one vector. A pause covers only operations that
   leave that vector's active block alone. A K_NEW owner is represented
   by the last writes to its fields, before any target pointer is set. -/
import formal.CBindEntry

namespace Pattern.CBind.Arena.Parse
open Vec Loop
open ProductEnvelope (Kind)

variable {A : Type} {m t : State} {v : Desc} {b : Block} {xs : List A} {c : Codec A}

-- Each history starts from the zero descriptor. The length, capacity,
-- storage block and active cells are conclusions of the induction.
inductive Built (c : Codec A) : State → Desc → List A → Prop where
  | zero {m} : Valid m → Built c m Vec.empty []
  | append {m t v w xs x} : Built c m v xs → Push c m v x t w → Built c t w (xs ++ [x])
  | pause {m t v xs} : Built c m v xs → Valid t →
      (0 < v.cap → v.data ∈ t.blocks ∧ Loop.Same m t v.data) → Built c t v xs

theorem Built.ok (h : Built c m v xs) : Valid m ∧ Stores c m v xs := by
  induction h with
  | zero ok => exact ⟨ok,Vec.start _ _⟩
  | append _ step ih =>
    obtain ⟨valid,stored,_⟩ := add_ok ih.1 ih.2 (Vec.start c _)
      (fun _ pos => (Nat.lt_irrefl 0 pos).elim) step
    exact ⟨valid,stored⟩
  | pause _ valid same ih => exact ⟨valid,vector_kept ih.1 ih.2 same⟩

-- The scalar and node-pointer vectors store single machine words.
def words (n : Nat) (pos : 0 < n) : Codec Nat :=
  ⟨n,pos,fun raw => some (word raw 0 n)⟩
abbrev pointers := words 8 (by decide)
abbrev scalars := words 4 (by decide)

-- Read label and target while the 'to' slot is still null.
def pending : Codec (Nat × Nat) := ⟨24,by decide,fun f =>
  if word f 16 8 = 0 then some (word f 0 8,word f 8 4) else none⟩

def edgeBytes (ptr target : Nat) (j : Nat) :=
  if j < 8 then byte ptr j else if j < 12 then byte target (j-8) else 0

theorem edge_bytes {p n : Nat} (ptr : p < 256^8) (target : n < 256^4) :
    pending.decode (window (edgeBytes p n) 0 24) = some (p,n) := by
  let f := window (edgeBytes p n) 0 24
  have l : word f 0 8 = p := by
    apply word_load ptr
    intro i lt; simp [f,window,edgeBytes,lt,show i < 24 by omega]
  have r : word f 8 4 = n := by
    apply word_load target
    intro i lt
    simp [f,window,edgeBytes,show 8+i < 24 by omega,show ¬8+i < 8 by omega,
      show 8+i < 12 by omega,show 8+i-8 = i by omega]
  have z : word f 16 8 = 0 := by
    apply word_load (by decide)
    intro i lt
    have zero : byte 0 i = 0 := by clear lt; induction i <;> simp_all [byte]
    simp [f,window,edgeBytes,show 16+i < 24 by omega,show ¬ 16+i < 8 by omega,show ¬ 16+i < 12 by omega,zero]
  simp only [pending]
  change (if word f 16 8 = 0 then some (word f 0 8, word f 8 4) else none) = _
  rw [z,if_pos rfl,l,r]

theorem word_bytes {n x : Nat} {pos : 0 < n} (bound : x < 256^n) :
    (words n pos).decode (window (byte x) 0 n) = some x := by
  exact congrArg some (word_load bound (by intro j lt; simp [window,lt]))

theorem part {q n i len : Nat} (lt : i+len ≤ n) :
    word (window m.bytes q n) i len = word m.bytes (q+i) len := by
  induction len generalizing i with
  | zero => rfl
  | succ len ih =>
    rw [word,word,ih (by omega),show q+(i+1) = q+i+1 by omega]
    simp [window,show i < n by omega]

theorem single {n : Nat} {pos : 0 < n} {i x : Nat} {ls : List Nat}
    (h : Stores (words n pos) m v ls) (seen : ls[i]? = some x) :
    i < v.n ∧ word m.bytes (v.data.ptr+i*n) n = x := by
  have lt := (List.getElem?_eq_some_iff.mp seen).choose
  rw [← h.length] at lt
  have eq := (h.cells i lt).trans seen
  simp only [Vec.read,words,Option.some.injEq,part (by omega : 0+n ≤ n),Nat.add_zero] at eq
  exact ⟨lt,eq⟩

theorem bounds (valid : Valid m) (store : Stores c m v xs) :
    v.data.ptr < 256^8 ∧ v.n < 256^4 ∧ v.cap < 256^4 := by
  have p : v.data.ptr < 256^8 := by
    rcases store.allocated with z|l
    · rw [z.2]; decide
    exact addressable valid l
  have := store.bound
  have := store.small
  exact ⟨p,by omega,by omega⟩

-- The bytes of an owner may be interleaved with other allocations.
-- Their final writers supply kind, id and edges, or raw and chars.
-- There is no writer for the parent field.
def nodeBytes (k : Kind) (id : Nat) (v : Desc) (z : State) (b : Block) :=
  publish (write z b (fun i => if i < 4 then byte (tag k) i
    else if 32 ≤ i ∧ i < 36 then byte id (i-32) else z.bytes (b.ptr+i))) b v

def labelBytes (raw : Nat → UInt8) (v : Desc) (z : State) (b : Block) :=
  write z b (fun i => if i < 24 then raw i else if i < 32 then byte v.data.ptr (i-24)
    else if i < 36 then byte v.n (i-32) else byte v.cap (i-36))

def Owner (m : State) (b : Block) (emit : State → Block → State) :=
  b ∈ m.blocks ∧ ∃ s z, Grant s z b 40 ∧ Loop.Same (emit z b) m b

theorem Owner.size {emit} (h : Owner m b emit) : b.size = 40 := by
  obtain ⟨_,_,_,g,_⟩ := h
  exact g.size

theorem same_word (same : Loop.Same m t b) {off len : Nat} (fit : off+len ≤ b.size) :
    word t.bytes (b.ptr+off) len = word m.bytes (b.ptr+off) len := by
  exact word_eq (fun _ lt => same _ (by unfold Block.Has; omega))

theorem node_fields {k : Kind} {id : Nat} (valid : Valid m)
    (h : Owner m b (nodeBytes k id v)) (store : Stores c m v xs) :
    word m.bytes b.ptr 4 = tag k ∧ word m.bytes (b.ptr+24) 8 = 0 ∧ Fields m b v := by
  have size := h.size
  obtain ⟨_,_,z,g,same⟩ := h
  obtain ⟨ptr,num,cap⟩ := bounds valid store
  refine ⟨?_,?_,?_,?_,?_⟩
  · rw [← Nat.add_zero b.ptr,same_word same (by omega),Nat.add_zero]
    apply word_load (by cases k <;> decide)
    intro i lt
    rw [nodeBytes,publish_frame (.inl (by omega))]
    simp [write,Nat.add_sub_cancel_left,lt,show b.ptr+i < b.ptr+b.size by omega]
  · rw [same_word same (by omega),← null_rep (off := 24) g (by decide)]
    apply word_eq
    intro i lt
    rw [nodeBytes,publish_frame (.inr (by omega)),Nat.add_assoc]
    simp [write,Nat.add_sub_cancel_left,show ¬24+i < 4 by omega,show b.ptr+(24+i) < b.ptr+b.size by omega,show ¬32 ≤ 24+i by omega]
  all_goals rw [same_word same (by omega)]
  · apply word_load ptr
    intro i hi
    simp [nodeBytes,publish,write,Nat.add_assoc,Nat.add_sub_cancel_left,
      show b.ptr+(8+i) < b.ptr+b.size by omega,show 8+i < 16 by omega,show ¬8+i < 8 by omega]
  · apply word_load num
    intro i hi
    simp [nodeBytes,publish,write,Nat.add_assoc,Nat.add_sub_cancel_left,
      show b.ptr+(16+i) < b.ptr+b.size by omega,show 16+i < 20 by omega,
      show ¬16+i < 8 by omega,show ¬16+i < 16 by omega]
  · apply word_load cap
    intro i hi
    simp [nodeBytes,publish,write,Nat.add_assoc,Nat.add_sub_cancel_left,
      show b.ptr+(20+i) < b.ptr+b.size by omega,show 20+i < 24 by omega,
      show ¬20+i < 8 by omega,show ¬20+i < 16 by omega,show ¬20+i < 20 by omega]

theorem label_fields {raw} (valid : Valid m)
    (h : Owner m b (labelBytes raw v)) (store : Stores c m v xs) :
    word m.bytes (b.ptr+24) 8 = v.data.ptr ∧ word m.bytes (b.ptr+32) 4 = v.n := by
  have size := h.size
  obtain ⟨_,_,_,_,same⟩ := h
  obtain ⟨ptr,num,_⟩ := bounds valid store
  constructor <;> rw [same_word same (by omega)]
  · apply word_load ptr
    intro i hi
    simp [labelBytes,write,Nat.add_assoc,Nat.add_sub_cancel_left,show ¬24+i < 24 by omega,
      show b.ptr+(24+i) < b.ptr+b.size by omega,show 24+i < 32 by omega]
  · apply word_load num
    intro i hi
    simp [labelBytes,write,Nat.add_assoc,Nat.add_sub_cancel_left,show ¬32+i < 24 by omega,
      show b.ptr+(32+i) < b.ptr+b.size by omega,show 32+i < 36 by omega,show ¬32+i < 32 by omega]

#print axioms Built.ok
#print axioms node_fields
#print axioms label_fields
end Pattern.CBind.Arena.Parse
