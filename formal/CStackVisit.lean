/- Stack invariants for the visitor. Productions are stored before the
   first call. A suspended frame can point anywhere in its production,
   including one past the final step. -/
import formal.CStack
import formal.CVisitBind

namespace Pattern.CBind.Arena.Frames
open Vec Visit
open FactorHandles (Bits)

structure Layout (I : Type) where
  addr : I → Nat
  resolve : Nat → Option I
  arm : I → Bits → Desc
  endBit : Nat

def Layout.frame {I : Type} (g : Layout I) (i : I) (b : Bits) : Frame :=
  let a := g.arm i b
  ⟨g.addr i,a.data.ptr,a.n,a.cap,g.endBit - b.length,0⟩

-- A call must name its own live KRule. The resolver need only cover
-- nodes for which the builder actually interned a rule.
def Linked {I : Type} (g : Layout I) (m : State) (i : I) :=
  g.resolve (g.addr i) = some i ∧ (⟨g.addr i,56⟩ : Block) ∈ m.blocks

-- The decoded table supplies the actual selected KWord and rule
-- addresses. Neither the stack nor graph updates may change its bytes.
structure Table {I : Type} (g : Layout I) (m : State) (t : Program I) : Prop where
  limit : g.endBit + 1 < 256^4
  count : ∀ i, Linked g m i → word m.bytes (g.addr i+24) 4 = (t i).length
  arms : ∀ i b body c, select (t i) b = some (body,c) →
    Linked g m i ∧ (∀ j ∈ body, Linked g m j) ∧
    Stores calls m (g.arm i b) (body.map g.addr) ∧
    (g.arm i b).data.ptr + (g.arm i b).data.size < 256^8

variable {I : Type} {g : Layout I} {p m u z : State} {d : Nodes I} {v w : Desc}
  {env : Loop.Context I} {rows : I → Row I} {t : Program I}
  {log todo : List I} {i : I} {b c : Bits} {xs ys : List Frame}

-- p ends at parsing, m includes the visitor table. The cache words
-- occupy bytes [28,36) in each rule. The stack is allocated later.
def Stable (m u : State) :=
  ∀ a ∈ m.blocks, a.size ≠ 40 → ∀ q, a.Has q →
    (a.size = 56 → q < a.ptr + 28 ∨ a.ptr + 36 ≤ q) → u.bytes q = m.bytes q

structure Inv (p m : State) (d : Nodes I) (log : List I) (u : State) (v : Desc)
    (xs : List Frame) : Prop where
  built : Valid m
  old : Preserves p m
  trace : Visit.Trace p d log u
  stack : Stack frames u v xs
  outside : ∀ a ∈ m.blocks, Loop.Outside u v a
  stable : Stable m u

theorem beginStack (ok : Valid m) (old : Preserves p m) : Inv p m d [] m Vec.empty [] := by
  have tr : Visit.Trace p d [] m :=
    .work .begin ok old.epoch (fun a l => ⟨old.live _ l,old.frame a l⟩)
  refine ⟨ok,old,tr,Vec.start frames m,fun a live => ⟨live,?_⟩,fun _ _ _ _ _ _ => rfl⟩
  intro eq
  have pos := positive ok live
  rw [eq] at pos
  exact (Nat.lt_irrefl _) pos

theorem Inv.work (h : Inv p m d log u v xs) (ok : Valid z)
    (stack : Stack frames z w ys) (save : Saved u v z w) :
    Inv p m d log z w ys := by
  have safe a l := save.2 a (h.outside a l)
  exact ⟨h.built,h.old,.work h.trace ok save.1 (fun a l =>
    ⟨(safe a (h.old.live _ l)).1.1,(safe a (h.old.live _ l)).2⟩),
    stack,fun a l => (safe a l).1,fun a l ne q hit away =>
      ((safe a l).2 q hit).trans (h.stable a l ne q hit away)⟩

theorem Inv.enter_other (dec : Loop.Decoded env p d rows) (h : Inv p m d log u v xs)
    (i : I) {a : Block} (liveA : a ∈ u.blocks) (ne : a.size ≠ 40) :
    Loop.Same u (Visit.enter u d i) a := by
  have after := Visit.kept dec h.trace
  have diff : a ≠ d.obj i := by intro eq; exact ne (eq ▸ dec.size i)
  unfold Visit.enter
  split
  · exact fun _ hit => write_frame (separate after.valid liveA
      (after.live _ (dec.ready.live i)) diff) _ hit
  exact fun _ _ => rfl

theorem Inv.enter (dec : Loop.Decoded env p d rows) (h : Inv p m d log u v xs) (i : I) :
    Inv p m d (i::log) (Visit.enter u d i) v xs := by
  have after := Visit.kept dec h.trace
  refine ⟨h.built,h.old,.call _ h.trace,Loop.vector_kept after.valid h.stack ?_,?_,?_⟩
  · intro cap
    have here := live h.stack cap
    have sz : v.data.size = v.cap*32 := h.stack.size
    refine ⟨?_,h.enter_other dec i here (by omega)⟩
    unfold Visit.enter
    split <;> exact here
  · intro a l
    unfold Visit.enter
    split <;> exact h.outside a l
  · intro a l ne q hit away
    exact (h.enter_other dec i (h.outside a l).1 ne q hit).trans (h.stable a l ne q hit away)

theorem Inv.words {a : Desc} {word : List Nat}
    (h : Inv p m d log u v xs) (s : Stores calls m a word) : Stores calls u a word := by
  apply Loop.vector_kept h.built s
  intro cap
  have sz : a.data.size = a.cap*48 := s.size
  have liveA := live s cap
  exact ⟨(h.outside _ liveA).1,fun q hit => h.stable _ liveA (by omega) q hit (by omega)⟩

-- The suffix to execute belongs to the same vector as the consumed
-- prefix. The end frame is fixed throughout execution of this word.
def finish (f : Frame) : Frame := {f with data := f.data + f.n*48, n := 0}

structure Pending (g : Layout I) (m : State) (f : Frame) (todo : List I) : Prop where
  fit : f.Fits
  targets : ∀ j ∈ todo, Linked g m j
  code : ∃ (a : Desc) (pre : List Nat),
    Stores calls m a (pre ++ todo.map g.addr) ∧ Cursor f a pre.length ∧
    a.data.ptr + a.data.size < 256^8

variable {f : Frame}

theorem Pending.count (p : Pending g m f todo) : f.n = todo.length := by
  obtain ⟨a,pre,store,cur,_⟩ := p.code
  simpa using cur.left.trans store.length

theorem pending (valid : Valid m) (table : Table g m t) (step : select (t i) b = some (todo,c)) :
    Pending g m (g.frame i b) todo := by
  obtain ⟨link,targets,store,limit⟩ := table.arms i b _ _ step
  have size := store.small
  have bound := store.bound
  have last := table.limit
  refine ⟨?_,targets,g.arm i b,[],store,⟨?_,?_,rfl⟩,limit⟩
  · simp only [Frame.Fits,Layout.frame]
    exact ⟨addressable valid link.2,by omega,by omega,by omega,by omega,by decide⟩
  · simp [Layout.frame]
  · simp [Layout.frame]

def liveTop (u : State) (v : Desc) :=
  0 < v.n ∧ v.data ∈ u.blocks ∧ ∀ j < 32, v.data.Has (v.data.ptr + (v.n-1)*32+j)

theorem liveTop_of_stack (s : Stack frames u v (f::xs)) : liveTop u v := by
  have pos := (peek s).1
  have bound := s.bound
  refine ⟨pos,live s (by omega),?_⟩
  intro j lt
  have span : (v.n-1)*32+j < v.data.size :=
    within s (i := v.n-1) (j := j) (by omega) lt
  unfold Block.Has; omega

def readsCall (g : Layout I) (u : State) (v : Desc) (i : I) : Prop :=
  let raw := window u.bytes (top u v).data 48
  liveTop u v ∧ 0 < (top u v).n ∧ word raw 0 4 = 0 ∧ word raw 8 8 = g.addr i ∧
  g.resolve (word raw 8 8) = some i ∧ (⟨word raw 8 8,56⟩ : Block) ∈ u.blocks ∧
  ∃ a, Loop.Outside u v a ∧ ∀ j < 48, a.Has ((top u v).data+j)

theorem takeStep (dec : Loop.Decoded env p d rows) (h : Inv p m d log u v (f::xs))
    (pendingWord : Pending g m f (i::todo)) :
    readsCall g u v i ∧ Saved u v (advance u v) v ∧ Inv p m d log (advance u v) v (f.advance::xs) ∧
    Pending g m f.advance todo ∧ finish f.advance = finish f := by
  obtain ⟨a,pre,store,cur,lim⟩ := pendingWord.code
  have n : 0 < f.n := by rw [pendingWord.count]; simp
  have ptr : (pre ++ (i::todo).map g.addr)[pre.length]? = some (g.addr i) := by simp
  have after := Visit.kept dec h.trace
  have old := h.words store
  have away := h.outside _ (live store (by have := cur.left; have := store.bound; omega))
  obtain ⟨op,addr,ok,stack,_,next⟩ := dispatch after.valid h.stack pendingWord.fit old away.2 cur n lim ptr
  have save := (advance_ok after.valid h.stack (advance_fits pendingWord.fit store cur n lim)).2.2
  have eq := (peek h.stack).2.1
  have link := pendingWord.targets i (by simp)
  refine ⟨⟨liveTop_of_stack h.stack,eq.symm ▸ n,op,addr,?_,?_,a.data,away,?_⟩,
    save,h.work ok stack save,
    ⟨advance_fits pendingWord.fit store cur n lim,fun j mem => pendingWord.targets j (by simp [mem]),
      a,pre ++ [g.addr i],?_,?_,lim⟩,?_⟩
  · rw [addr]; exact link.1
  · rw [addr]; exact (h.outside _ link.2).1
  · rw [eq]; exact (fetch store cur n).1
  · simpa using store
  · simpa using next
  · simp [finish,Frame.advance]; omega

#print axioms takeStep
end Pattern.CBind.Arena.Frames
