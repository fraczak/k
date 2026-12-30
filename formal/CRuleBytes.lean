/- KRule.active and KRule.empty occupy two adjacent 32-bit fields in a
   56-byte arena allocation. Each update is a single field store. -/
import formal.CStackVisit

namespace Pattern.CBind.Arena.Frames
open Vec Visit
open FactorHandles (Bits)

def field (u : State) (addr off : Nat) := word u.bytes (addr+off) 4

def store (u : State) (addr off value : Nat) :=
  write u ⟨addr,56⟩ fun k =>
    if off ≤ k ∧ k < off+4 then byte value (k-off) else u.bytes (addr+k)

def activate (u : State) (addr start : Nat) := store u addr 28 (start+1)
def complete (u : State) (f : Frame) (pos events : Nat) :=
  store (store u f.rule 28 0) f.rule 32 (if f.start = pos ∧ f.events = events then 1 else 0)

variable {I : Type} {g : Layout I} {p m u z : State} {d : Nodes I} {v w : Desc}
  {env : Loop.Context I} {rows : I → Row I} {t : Program I}
  {log : List I} {i j : I} {xs : List Frame} {addr off value : Nat}

attribute [local irreducible] word

theorem load_store (atField : off+4 ≤ 56) (small : value < 256^4) :
    field (store u addr off value) addr off = value := by
  apply word_load small
  intro k lt
  simp only [store,write,Nat.add_assoc,Nat.add_sub_cancel_left]
  rw [if_pos (by omega),if_pos (by omega)]

theorem store_away {q : Nat} (away : q < addr + off ∨ addr + off + 4 ≤ q) :
    (store u addr off value).bytes q = u.bytes q := by
  simp only [store,write]
  split
  · rename_i hit
    rw [if_neg (by omega),Nat.add_sub_of_le hit.1]
  rfl

theorem field_same {a : Block} (same : Loop.Same u z a)
    (fits : off+4 ≤ a.size) : field z a.ptr off = field u a.ptr off := by
  apply word_eq
  intro k lt
  exact same _ (by unfold Block.Has; omega)

theorem other_field {k : Nat} (ne : off+4 ≤ k ∨ k+4 ≤ off) :
    field (store u addr off value) addr k = field u addr k := by
  apply word_eq
  intro j lt
  exact store_away (by omega)

-- Rule addresses are injective on the interned nodes, even if two
-- different rules have the same word or point to a shared child.
theorem other_rule (valid : Valid u) (one : Linked g u i) (two : Linked g u j)
    (ne : j ≠ i) : Loop.Same u (store u (g.addr i) off value) ⟨g.addr j,56⟩ := by
  have apart := separate valid two.2 one.2 (by
    intro eq
    have e : g.addr j = g.addr i := congrArg Block.ptr eq
    exact ne (Option.some.inj (two.1.symm.trans ((congrArg g.resolve e).trans one.1))))
  exact fun _ hit => write_frame apart _ hit

-- The table is constructed after parsing and before the first visit.
-- Only the initially linked rules need a zero cache.
structure Built (p m : State) (g : Layout I) : Prop where
  valid : Valid m
  old : Preserves p m
  fresh : ∀ i, Linked g m i → (⟨g.addr i,56⟩ : Block) ∉ p.blocks
  cold : ∀ i, Linked g m i → field m (g.addr i) 28 = 0 ∧ field m (g.addr i) 32 = 0

theorem Inv.link (h : Inv p m d log u v xs) (link : Linked g m i) : Linked g u i :=
  ⟨link.1,(h.outside _ link.2).1⟩

theorem Inv.count (h : Inv p m d log u v xs) (table : Table g m t) (link : Linked g m i) :
    field u (g.addr i) 24 = (t i).length := by
  refine Eq.trans ?_ (table.count _ link)
  apply word_eq
  intro j lt
  exact h.stable _ link.2 (by change (56 : Nat) ≠ 40; decide) _ (by unfold Block.Has; dsimp; omega)
    (by dsimp; omega)

-- Update the rule in the same heap that holds the suspended frames.
-- The parser history is preserved, as are all constant rule fields.
theorem Inv.store (dec : Loop.Decoded env p d rows) (built : Built p m g)
    (h : Inv p m d log u v xs) (link : Linked g m i) (slot : off = 28 ∨ off = 32)
    (value : Nat) : Inv p m d log (Frames.store u (g.addr i) off value) v xs := by
  have ok := (Visit.kept dec h.trace).valid
  have liveR := h.outside _ link.2
  have unchanged (a : Block) (l : a ∈ u.blocks) (diff : a ≠ ⟨g.addr i,56⟩) :
      Loop.Same u (Frames.store u (g.addr i) off value) a :=
    fun _ hit => write_frame (separate ok l liveR.1 diff) _ hit
  refine ⟨h.built,h.old,.work h.trace (write_valid ok liveR.1 _) rfl ?_,
    Loop.vector_kept ok h.stack ?_,h.outside,?_⟩
  · intro a old
    have l := (h.outside _ (h.old.live a old)).1
    exact ⟨l,unchanged a l (fun e => built.fresh i link (e ▸ old))⟩
  · intro cap
    have l := live h.stack cap
    exact ⟨l,unchanged _ l (Ne.symm liveR.2)⟩
  · intro a l size q hit away
    refine Eq.trans ?_ (h.stable _ l size q hit away)
    by_cases e : a = ⟨g.addr i,56⟩
    · subst a
      have range := away rfl
      dsimp at range
      apply store_away
      omega
    exact unchanged a (h.outside _ l).1 e q hit

#print axioms load_store
#print axioms Inv.store
end Pattern.CBind.Arena.Frames
