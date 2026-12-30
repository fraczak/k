/- One interleaved builder history. An edit changes one owner. A rule,
   a bucket array, a KWord array and each of its growing KStep vectors
   have separate owners. The insertion vector is another owner. -/
import formal.CRuleStore

namespace Pattern.CBind.Arena.Frames.Store
open Image Vec

inductive Piece where
  | unused
  | rule (a x count arms next : Nat)
  | buckets (a n : Nat) (head : Nat → Nat)
  | array (a n : Nat) (desc : Nat → Desc)
  | code (v : Desc) (js : List Nat)
  | order (v : Desc) (xs : List Nat)

def Piece.block : Piece → Block
  | .unused => Vec.empty.data
  | .rule a _ _ _ _ => ⟨a,56⟩
  | .buckets a n _ => ⟨a,n*8⟩
  | .array a n _ => ⟨a,n*16⟩
  | .code v _ | .order v _ => v.data

def Holds (p : State) (ptr : Nat → Nat) (m : State) : Piece → Prop
  | .unused => True
  | .rule a x count arms next => Rule p m a x count arms next
  | .buckets a n head => (⟨a,n*8⟩ : Block) ∈ m.blocks ∧
      ∀ i < n, Bytes m (a+i*8) 8 (head i)
  | .array a n desc => (⟨a,n*16⟩ : Block) ∈ m.blocks ∧
      ∀ i < n, Fields m (a+i*16) (desc i)
  | .code v js => Word ptr m v js
  | .order v xs => Parse.Built Parse.pointers m v xs

variable {p m t z : State} {ptr : Nat → Nat} {a b : Piece} {u w : Block}

theorem occupied (h : Holds p ptr m a) (used : a.block ≠ Vec.empty.data) :
    a.block ∈ m.blocks := by
  cases a with
  | unused => exact (used rfl).elim
  | rule => exact h.live
  | buckets | array => exact h.1
  | code => exact (word_history h).ok.2.allocated.resolve_left (fun eq => used eq.2)
  | order => exact h.ok.2.allocated.resolve_left (fun eq => used eq.2)

theorem keep (valid : Valid m) (h : Holds p ptr m a) (ok : Valid t)
    (frame : a.block ≠ Vec.empty.data → a.block ∈ t.blocks ∧ Loop.Same m t a.block) :
    Holds p ptr t a := by
  cases a with
  | unused => trivial
  | rule a x n arms next =>
    obtain ⟨live,same⟩ := frame (by intro eq; have := congrArg Block.size eq; contradiction)
    exact Rule.keep h live same
  | buckets a n f =>
    obtain ⟨live,same⟩ := frame (Loop.not_empty valid h.1)
    exact ⟨live,fun i lt => transport same (by simp [Piece.block])
      (by simp only [Piece.block]; omega) (h.2 i lt)⟩
  | array a n f =>
    obtain ⟨live,same⟩ := frame (Loop.not_empty valid h.1)
    refine ⟨live,fun i lt => ?_⟩
    obtain ⟨x,y,z⟩ := h.2 i lt
    exact ⟨transport same (by simp only [Piece.block]; omega) (by simp only [Piece.block]; omega) x,
      transport same (by simp only [Piece.block]; omega) (by simp only [Piece.block]; omega) y,
      transport same (by simp only [Piece.block]; omega) (by simp only [Piece.block]; omega) z⟩
  | code v js =>
    have hist := (word_history h).ok
    exact Word.pause h ok (fun pos => frame (Loop.not_empty hist.1 (live hist.2 pos)))
  | order v xs =>
    have hist := h.ok
    exact Parse.Built.pause h ok (fun pos => frame (Loop.not_empty hist.1 (live hist.2 pos)))

-- Allocation bases are arbitrary, subject to the same supply and size
-- guards as the native allocator. A zero-arm rule needs no array.
def New (m t : State) (a n : Nat) :=
  0 < n ∧ n ≤ 2147483647-16 ∧ ∃ base, Supply m n base ∧ alloc m n base = (t,⟨a,n⟩)

theorem New.grant {q n : Nat} (r : New m t q n) (ok : Valid m) : Grant m t ⟨q,n⟩ n := by
  obtain ⟨pos,_,base,supply,eq⟩ := r
  have g := alloc_ok ok pos supply
  rw [eq] at g
  exact g

inductive Edit (ptr : Nat → Nat) : State → Piece → State → Piece → Prop where
  | rule {m z a x next} : New m z a 56 →
      Edit ptr m .unused (startRule z a x next) (.rule a x 0 0 next)
  | relink {m a x n w old next} :
      Edit ptr m (.rule a x n w old) (patch m (a+48) 8 next) (.rule a x n w next)
  | count {m a x n next} : n < 256^4 →
      Edit ptr m (.rule a x 0 0 next) (patch m (a+24) 4 n) (.rule a x n 0 next)
  | arms {m a x n w next} :
      Edit ptr m (.rule a x n 0 next) (patch m (a+40) 8 w) (.rule a x n w next)
  | buckets {m t a n} : New m t a (n*8) →
      Edit ptr m .unused t (.buckets a n (fun _ => 0))
  | head {m a n f i x} : i < n → Edit ptr m (.buckets a n f) (patch m (a+i*8) 8 x)
      (.buckets a n (fun j => if j = i then x else f j))
  | array {m t a n} : New m t a (n*16) →
      Edit ptr m .unused t (.array a n (fun _ => Vec.empty))
  | descriptor {m a n f i v} : i < n → Edit ptr m (.array a n f) (publish m (a+i*16) v)
      (.array a n (fun j => if j = i then v else f j))
  | startCode {m} : Edit ptr m .unused m (.code Vec.empty [])
  | call {m v js base j} : Room calls m v base → ptr j < 256^8 →
      Edit ptr m (.code v js) (add calls m v base (callBytes (ptr j))).1
        (.code (add calls m v base (callBytes (ptr j))).2 (js ++ [j]))
  | startOrder {m} : Edit ptr m .unused m (.order Vec.empty [])
  | append {m v xs base x} : Room Parse.pointers m v base → x < 256^8 →
      Edit ptr m (.order v xs) (add Parse.pointers m v base (byte x)).1
        (.order (add Parse.pointers m v base (byte x)).2 (xs ++ [x]))

structure Effect (m : State) (u : Block) (t : State) (w : Block) : Prop where
  valid : Valid t
  epoch : t.epoch = m.epoch
  frame : ∀ b ∈ m.blocks, b ≠ u → b ∈ t.blocks ∧ b ≠ w ∧ Loop.Same m t b

theorem Local.effect (h : Local m t u) : Effect m u t u :=
  ⟨h.valid,h.epoch,fun b live ne => ⟨h.live.symm ▸ live,ne,h.rest b live ne⟩⟩

theorem fresh {n : Nat} (g : Grant m t u n) (op : Local t z u) :
    Effect m Vec.empty.data z u := by
  refine ⟨op.valid,op.epoch.trans g.keeps.epoch,?_⟩
  intro b l _
  have ne : b ≠ u := by
    have ap := g.apart _ l
    have pos := (g.valid.owned u g.live).1
    intro eq; rw [eq] at ap; unfold Block.Apart at ap; omega
  have live := g.keeps.live b l
  exact ⟨op.live.symm ▸ live,ne,fun q hit =>
    (op.rest b live ne q hit).trans (g.keeps.frame b l q hit)⟩

theorem idle (ok : Valid m) : Local m m u := ⟨ok,rfl,rfl,fun _ _ _ _ _ => rfl⟩

theorem vector {c : Codec Nat} {v : Desc} {xs : List Nat} {base x : Nat} {raw}
    (ok : Valid m) (store : Stores c m v xs) (room : Room c m v base)
    (value : c.decode (window raw 0 c.width) = some x) :
    Effect m v.data (add c m v base raw).1 (add c m v base raw).2.data := by
  have op : Push c m v x (add c m v base raw).1 (add c m v base raw).2 :=
    ⟨base,raw,room,value,rfl⟩
  obtain ⟨valid,_⟩ := add_ok ok store (Vec.start c _) (fun _ pos => (Nat.lt_irrefl 0 pos).elim) op
  refine ⟨valid,?_,fun b l ne => ?_⟩
  · generalize eq : prepare c m v base = result
    obtain ⟨s,d⟩ := result
    simp only [add,eq]
    exact (prepare_ok ok store room eq).2.1.epoch
  · obtain ⟨outside,same,_⟩ := Loop.push_outside ok store op ⟨l,ne⟩
    exact ⟨outside.1,outside.2,same⟩

theorem edit_ok (ok : Valid m) (old : Preserves p m) (live : Holds p ptr m a)
    (edit : Edit ptr m a t b) : Effect m a.block t b.block ∧ Holds p ptr t b := by
  cases edit with
  | @rule _ addr x next new =>
    have g := new.grant ok
    obtain ⟨op,record⟩ := startRule_ok (x := x) (next := next) old g
    exact ⟨fresh g op,record⟩
  | relink =>
    exact ⟨(patch_ok ok live.live (by dsimp; omega) (by dsimp; omega)).effect,live.relink⟩
  | count small =>
    exact ⟨(patch_ok ok live.live (by dsimp; omega) (by dsimp; omega)).effect,live.setCount small⟩
  | arms =>
    exact ⟨(patch_ok ok live.live (by dsimp; omega) (by dsimp; omega)).effect,live.setArms⟩
  | buckets new =>
    have g := new.grant ok
    exact ⟨fresh g (idle g.valid),g.live,fun _ lt => zero_bytes g (by omega)⟩
  | @head addr n f i x lt =>
    refine ⟨(patch_ok ok live.1 (by dsimp; omega) (by dsimp; omega)).effect,live.1,?_⟩
    intro j hj
    dsimp only
    split
    · subst j; exact written
    exact unchanged (live.2 j hj) (by omega)
  | array new =>
    have g := new.grant ok
    refine ⟨fresh g (idle g.valid),g.live,fun i lt => ?_⟩
    unfold Fields
    simp only [Nat.add_assoc,Vec.empty]
    exact ⟨zero_bytes g (by omega),zero_bytes g (by omega),zero_bytes g (by omega)⟩
  | @descriptor addr n f i v lt =>
    obtain ⟨op,fields⟩ := publish_ok (v := v) (q := addr+i*16) ok live.1
      (by dsimp; omega) (by dsimp; omega)
    refine ⟨op.effect,live.1,?_⟩
    intro j hj
    dsimp only
    split
    · subst j; exact fields
    exact (live.2 j hj).other (by omega)
  | startCode => exact ⟨(idle ok).effect,Word.zero ok⟩
  | call room small =>
    exact ⟨vector ok (word_history live).ok.2 room (decoded_call small),Word.call live room small⟩
  | startOrder => exact ⟨(idle ok).effect,Parse.Built.zero ok⟩
  | append room small =>
    exact ⟨vector ok live.ok.2 room (Parse.word_bytes small),
      Parse.Built.append live ⟨_,_,room,Parse.word_bytes small,rfl⟩⟩

-- Old vectors can move. No edit may change a parser block or another
-- owner's active block. Inactive storage is never reused before reset.
structure Inventory {K : Type} (p : State) (ptr : Nat → Nat) (m : State) (f : K → Piece) : Prop where
  valid : Valid m
  old : Preserves p m
  holds : ∀ k, Holds p ptr m (f k)
  outside : ∀ b ∈ p.blocks, ∀ k, b ≠ (f k).block
  separate : ∀ i j, (f i).block ≠ Vec.empty.data → (f i).block = (f j).block → i = j

variable {K : Type} {f g : K → Piece}

inductive Trace (p : State) (ptr : Nat → Nat) : State → (K → Piece) → Prop where
  | begin : Valid p → Trace p ptr p (fun _ => .unused)
  | next {m t f g} (k : K) : Trace p ptr m f → Edit ptr m (f k) t (g k) →
      (∀ j, j ≠ k → g j = f j) → Trace p ptr t g

theorem inventory (events : Trace p ptr m f) : Inventory p ptr m f := by
  induction events with
  | begin valid =>
    exact ⟨valid,⟨rfl,fun _ h => h,fun _ _ _ _ => rfl⟩,fun _ => trivial,
      fun _ l _ => Loop.not_empty valid l,fun _ _ ne => (ne rfl).elim⟩
  | @next m t f g k _ edit rest ih =>
    obtain ⟨op,head⟩ := edit_ok ih.valid ih.old (ih.holds k) edit
    have saved u l := op.frame u (ih.old.live u l) (ih.outside u l k)
    have other (i) (ne : i ≠ k) (used : (f i).block ≠ Vec.empty.data) :=
      op.frame _ (occupied (ih.holds i) used) (fun eq => ne (ih.separate i k used eq))
    refine ⟨op.valid,⟨op.epoch.trans ih.old.epoch,fun u l => (saved u l).1,
      fun u l q hit => ((saved u l).2.2 q hit).trans (ih.old.frame u l q hit)⟩,?_,?_,?_⟩
    · intro i
      by_cases eq : i = k
      · subst i; exact head
      rw [rest i eq]
      exact keep ih.valid (ih.holds i) op.valid
        (fun used => ⟨(other i eq used).1,(other i eq used).2.2⟩)
    · intro u l i
      by_cases eq : i = k
      · subst i; exact (saved u l).2.1
      rw [rest i eq]; exact ih.outside u l i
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

#print axioms edit_ok
#print axioms inventory
end Pattern.CBind.Arena.Frames.Store
