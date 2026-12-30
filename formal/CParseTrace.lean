/- First-pass allocation and write history. A key identifies a logical
   owner or vector. Reallocation changes its block. Old buffers stay in
   the arena but drop out of the active inventory. -/
import formal.CParseMemory

namespace Pattern.CBind.Arena.Parse
open Vec Loop

inductive Piece : Type 1 where
  | unused
  | reserved (b : Block) (fresh : State)
  | object (b : Block) (emit : State → Block → State)
  | vector {A : Type} (codec : Codec A) (v : Desc) (values : List A)

def Piece.block : Piece → Block
  | .unused => Vec.empty.data
  | .reserved b _ | .object b _ => b
  | .vector _ v _ => v.data

def Holds (m : State) : Piece → Prop
  | .unused => True
  | .reserved b z => b ∈ m.blocks ∧ (∃ s, Grant s z b 40) ∧ Loop.Same z m b
  | .object b emit => Owner m b emit
  | .vector c v xs => Built c m v xs

variable {m t : State} {a b : Piece} {K : Type} {f : K → Piece}

theorem occupied (ok : Holds m a) (ne : a.block ≠ Vec.empty.data) : a.block ∈ m.blocks := by
  cases a with
  | unused => exact (ne rfl).elim
  | reserved => exact ok.1
  | object => exact ok.1
  | vector c v xs =>
    have built : Built c m v xs := ok
    exact built.ok.2.allocated.resolve_left (fun z => ne z.2)

theorem untouched (ok : Holds m a) (valid : Valid t)
    (keep : a.block ≠ Vec.empty.data → a.block ∈ t.blocks ∧ Loop.Same m t a.block) :
    Holds t a := by
  cases a with
  | unused => trivial
  | reserved b z =>
    obtain ⟨liveB,grant,old⟩ := ok
    obtain ⟨live',same⟩ := keep (by
      obtain ⟨s,g⟩ := grant
      intro eq; have sz := g.size; change b = Vec.empty.data at eq; rw [eq] at sz; contradiction)
    exact ⟨live',grant,fun q hit => (same q hit).trans (old q hit)⟩
  | object b emit =>
    obtain ⟨_,s,z,grant,old⟩ := ok
    obtain ⟨live',same⟩ := keep (by
      intro eq; have sz := grant.size; change b = Vec.empty.data at eq; rw [eq] at sz; contradiction)
    exact ⟨live',s,z,grant,fun q hit => (same q hit).trans (old q hit)⟩
  | vector c v xs =>
    have built : Built c m v xs := ok
    exact Built.pause built valid (fun pos =>
      keep (not_empty built.ok.1 (live built.ok.2 pos)))

-- Record the final writer of each field once. The producer may use
-- the bytes of its zeroed allocation for untouched fields. Commit
-- writes only this one owner into the current arena.
def commit (m z : State) (b : Block) (emit : State → Block → State) :=
  write m b (fun i => (emit z b).bytes (b.ptr+i))

-- Values written by the three K_ADD sites. The codec's read-back
-- equations follow from the field stores and the integer bounds.
inductive Record : {A : Type} → Codec A → A → (Nat → UInt8) → Prop where
  | pointer {ptr} : ptr < 256^8 → Record pointers ptr (byte ptr)
  | scalar {n} : n < 256^4 → Record scalars n (byte n)
  | edge {ptr n} : ptr < 256^8 → n < 256^4 → Record pending (ptr,n) (edgeBytes ptr n)

theorem record_ok {A : Type} {c : Codec A} {x : A} {raw : Nat → UInt8}
    (record : Record c x raw) : c.decode (window raw 0 c.width) = some x := by
  cases record with
  | pointer small => exact word_bytes small
  | scalar small => exact word_bytes small
  | edge ptr target => exact edge_bytes ptr target

inductive Edit : State → Piece → State → Piece → Prop where
  | reserve {m base} : Supply m 40 base →
      Edit m .unused (alloc m 40 base).1 (.reserved (alloc m 40 base).2 (alloc m 40 base).1)
  | finalize {m z b} (emit) :
      Edit m (.reserved b z) (commit m z b emit) (.object b emit)
  | start {A : Type} {m} (c : Codec A) : Edit m .unused m (.vector c Vec.empty [])
  | append {A : Type} {m c v xs} {x : A} {raw base} : Room c m v base → Record c x raw →
      Edit m (.vector c v xs) (add c m v base raw).1 (.vector c (add c m v base raw).2 (xs ++ [x]))

theorem edit_ok (valid : Valid m) (old : Holds m a) (step : Edit m a t b) :
    Valid t ∧ Holds t b ∧ ∀ z ∈ m.blocks, z ≠ a.block →
      z ∈ t.blocks ∧ z ≠ b.block ∧ Loop.Same m t z := by
  cases step with
  | @reserve m base supply =>
    let b := (alloc m 40 base).2
    have grant := alloc_ok valid (by decide : 0 < 40) supply
    refine ⟨grant.valid,⟨grant.live,⟨m,grant⟩,fun _ _ => rfl⟩,?_⟩
    intro z hz _
    refine ⟨grant.keeps.live _ hz,?_,grant.keeps.frame _ hz⟩
    intro eq
    have sep := grant.apart _ hz
    change z = b at eq
    rw [eq] at sep
    unfold b at sep
    have := grant.size
    unfold Block.Apart at sep
    omega
  | @finalize m z b emit =>
    obtain ⟨liveB,⟨s,grant⟩,_⟩ := old
    refine ⟨write_valid valid liveB _,⟨liveB,s,z,grant,?_⟩,?_⟩
    · intro q hit
      simp only [commit,write,if_pos (show b.ptr ≤ q ∧ q < b.ptr+b.size from hit),
        Nat.add_sub_of_le hit.1]
    intro x hx ne
    exact ⟨hx,ne,fun _ hit => write_frame (separate valid hx liveB ne) _ hit⟩
  | start c =>
    exact ⟨valid,Built.zero valid,fun _ liveB ne => ⟨liveB,ne,fun _ _ => rfl⟩⟩
  | @append A m c v xs x raw base room record =>
    have op : Push c m v x (add c m v base raw).1 (add c m v base raw).2 :=
      ⟨⟨base,raw,room,record_ok record,rfl⟩⟩
    have built : Built c m v xs := old
    have result := Built.append built op
    refine ⟨result.ok.1,result,?_⟩
    intro z hz ne
    obtain ⟨outside,same,_⟩ := push_outside valid built.ok.2 op ⟨hz,ne⟩
    exact ⟨outside.1,outside.2,same⟩

structure Inventory (m : State) (f : K → Piece) : Prop where
  valid : Valid m
  holds : ∀ k, Holds m (f k)
  separate : ∀ x y, (f x).block ≠ Vec.empty.data → (f x).block = (f y).block → x = y

inductive History (K : Type) : State → (K → Piece) → Prop where
  | begin {m} : Valid m → History K m (fun _ => .unused)
  | next {m t f g} (k : K) : History K m f → Edit m (f k) t (g k) →
      (∀ other, other ≠ k → g other = f other) → History K t g

theorem history (events : History K m f) : Inventory m f := by
  induction events with
  | begin valid => exact ⟨valid,fun _ => True.intro,fun _ _ ne => (ne rfl).elim⟩
  | @next m t f g k _ step rest ih =>
    obtain ⟨valid,head,frame⟩ := edit_ok ih.valid (ih.holds k) step
    have other (i : K) (ne : i ≠ k) (used : (f i).block ≠ Vec.empty.data) :=
      frame _ (occupied (ih.holds i) used) (fun eq => ne (ih.separate i k used eq))
    refine ⟨valid,?_,?_⟩
    · intro i
      by_cases eq : i = k
      · rw [eq]; exact head
      rw [rest i eq]
      exact untouched (ih.holds i) valid (fun used =>
        ⟨(other i eq used).1,(other i eq used).2.2⟩)
    intro i j used eq
    by_cases a : i = k
    · subst i
      by_cases d : j = k
      · exact d.symm
      rw [rest j d] at eq
      exact ((other j d (eq ▸ used)).2.1 eq.symm).elim
    rw [rest i a] at used eq
    by_cases d : j = k
    · subst j; exact ((other i a used).2.1 eq).elim
    rw [rest j d] at eq
    exact ih.separate i j used eq

#print axioms record_ok
#print axioms edit_ok
#print axioms history
end Pattern.CBind.Arena.Parse
