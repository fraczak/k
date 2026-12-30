/- The two concrete cache fields encode the current visitor cache.
   C keeps a single cursor per rule. On recursive entry the new cursor
   replaces the old one. Returning clears it even with an older caller
   still suspended. -/
import formal.CRuleBytes

namespace Pattern.CBind.Arena.Frames
open Vec Visit
open FactorHandles (Bits)

variable {I : Type} {g : Layout I} {p m u z : State} {d : Nodes I} {v w : Desc}
  {env : Loop.Context I} {rows : I → Row I} {t : Program I}
  {log : List I} {i : I} {xs : List Frame} {b c mid : Bits} {s : Cache I}

attribute [local irreducible] word

-- All saved suffixes end at the same bit as the current one. This
-- makes the absolute cursor an unambiguous representation of a suffix.
structure Matches (g : Layout I) (m u : State) (s : Cache I) (b : Bits) : Prop where
  named : ∀ i ∈ s.empty, Linked g m i
  empty : ∀ i, Linked g m i →
    (field u (g.addr i) 32 = 1 ∧ i ∈ s.empty) ∨ (field u (g.addr i) 32 = 0 ∧ i ∉ s.empty)
  idle : ∀ i, Linked g m i →
    (field u (g.addr i) 28 = 0 ↔ ∀ x, (i,x) ∉ s.active)
  active : ∀ i x, (i,x) ∈ s.active →
    Linked g m i ∧ field u (g.addr i) 28 = g.endBit - x.length + 1 ∧
      x.length ≤ g.endBit ∧ ∃ pre, x = pre ++ b

theorem initial (built : Built p m g) (b : Bits) : Matches g m m {} b :=
  ⟨by simp,fun i h => .inr ⟨(built.cold i h).2,by simp⟩,
    fun i h => by simp [(built.cold i h).1],by simp⟩

theorem Matches.flag (ok : Matches g m u s b) (link : Linked g m i) :
    (field u (g.addr i) 32 = 1 ↔ i ∈ s.empty) ∧
    (field u (g.addr i) 32 = 0 ↔ i ∉ s.empty) := by
  rcases ok.empty i link with ⟨eq,h⟩|⟨eq,h⟩ <;> simp [eq,h]

theorem Matches.guard (ok : Matches g m u s b) (link : Linked g m i) :
    field u (g.addr i) 28 = g.endBit - b.length + 1 ↔ (i,b) ∈ s.active := by
  refine ⟨fun eq => ?_,fun h => (ok.active i b h).2.1⟩
  have existsActive : ∃ x, (i,x) ∈ s.active := by
    apply Classical.byContradiction
    intro no
    have clear := (ok.idle i link).mpr (fun x h => no ⟨x,h⟩)
    omega
  obtain ⟨x,mem⟩ := existsActive
  obtain ⟨_,addr,bound,pre,rfl⟩ := ok.active i x mem
  rw [List.length_append] at addr bound
  have nil : pre = [] := List.length_eq_zero_iff.mp (by omega)
  simpa [nil] using mem

-- Keep the cache across stack relocation, instruction fetch, and
-- changes to product nodes. Selection can consume an ordinal.
theorem Matches.keep (ok : Matches g m u s b)
    (same : ∀ i, Linked g m i → Loop.Same u z ⟨g.addr i,56⟩)
    (suffix : ∃ x, b = x ++ c) : Matches g m z s c := by
  have eq (i) (link : Linked g m i) (k : Nat) (small : k+4 ≤ 56) :
      field z (g.addr i) k = field u (g.addr i) k := field_same (same i link) small
  refine ⟨ok.named,fun i h => ?_,fun i h => ?_,?_⟩
  · rw [eq _ h 32 (by decide)]; exact ok.empty i h
  · rw [eq _ h 28 (by decide)]; exact ok.idle i h
  intro i x mem
  obtain ⟨link,data,bound,pre,hx⟩ := ok.active i x mem
  obtain ⟨more,hb⟩ := suffix
  exact ⟨link,(eq _ link 28 (by decide)).trans data,bound,pre ++ more,
    by rw [List.append_assoc,← hb,← hx]⟩

theorem Matches.stack (ok : Matches g m u s b) (h : Inv p m d log u v xs)
    (save : Saved u v z w) : Matches g m z s b :=
  ok.keep (fun _ link => (save.2 _ (h.outside _ link.2)).2) ⟨[],rfl⟩

theorem Matches.enter (ok : Matches g m u s b) (dec : Loop.Decoded env p d rows)
    (h : Inv p m d log u v xs) (i : I) : Matches g m (Visit.enter u d i) s b :=
  ok.keep (fun _ link => h.enter_other dec i (h.link link).2
    (by change (56 : Nat) ≠ 40; decide)) ⟨[],rfl⟩

variable [DecidableEq I]

theorem Matches.push (ok : Matches g m u s b) (h : Inv p m d log u v xs)
    (valid : Valid u) (table : Table g m t) (link : Linked g m i)
    (size : b.length ≤ g.endBit) :
    Matches g m (activate u (g.addr i) (g.endBit - b.length)) (s.push i b) b := by
  let start := g.endBit - b.length
  let next := activate u (g.addr i) start
  have set : field next (g.addr i) 28 = start+1 :=
    load_store (by decide) (by have := table.limit; unfold start; omega)
  have other (j : I) (l : Linked g m j) (ne : j ≠ i) (k : Nat) (small : k+4 ≤ 56) :
      field next (g.addr j) k = field u (g.addr j) k :=
    field_same (other_rule valid (h.link link) (h.link l) ne) small
  refine ⟨ok.named,?_,?_,?_⟩
  · intro j lj
    have flag : field next (g.addr j) 32 = field u (g.addr j) 32 := by
      by_cases ne : j = i
      · subst j; exact other_field (by decide)
      exact other j lj ne 32 (by decide)
    rw [flag]
    exact ok.empty j lj
  · intro j lj
    by_cases ne : j = i
    · subst j
      constructor
      · intro zero; exact (Nat.succ_ne_zero _ (set.symm.trans zero)).elim
      intro none; exact (none b (by simp [Cache.push])).elim
    rw [other j lj ne 28 (by decide),ok.idle j lj]
    simp [Cache.push,ne]
  intro j x mem
  simp only [Cache.push,List.mem_cons,List.mem_filter,Prod.mk.injEq,bne_iff_ne] at mem
  rcases mem with ⟨rfl,rfl⟩|⟨old,ne⟩
  · exact ⟨link,set,size,[],rfl⟩
  obtain ⟨lj,data,rest⟩ := ok.active _ _ old
  exact ⟨lj,(other j lj ne 28 (by decide)).trans data,rest⟩

-- The two stores use the pointer from the *returned* frame. They do
-- not restore an older active position of a recursive rule.
theorem Matches.pop (ok : Matches g m u s mid) (h : Inv p m d log u v xs)
    (valid : Valid u) (link : Linked g m i) {f : Frame} (rule : f.rule = g.addr i)
    (empty : (f.start = g.endBit - mid.length ∧ f.events = 0) ↔ mid = b) :
    Matches g m (complete u f (g.endBit - mid.length) 0) (s.pop i b mid) mid := by
  unfold complete
  simp only [rule,empty]
  let cleared := store u (g.addr i) 28 0
  let result := store cleared (g.addr i) 32 (if mid = b then 1 else 0)
  have clear : field cleared (g.addr i) 28 = 0 := load_store (by decide) (by decide)
  have set : field result (g.addr i) 32 = (if mid = b then 1 else 0) :=
    load_store (by decide) (by split <;> decide)
  have zero : field result (g.addr i) 28 = 0 :=
    (other_field (by decide : 32+4 ≤ 28 ∨ 28+4 ≤ 32)).trans clear
  have cv : Valid cleared := write_valid valid (h.link link).2 _
  have other (j : I) (l : Linked g m j) (ne : j ≠ i) (k : Nat) (small : k+4 ≤ 56) :
      field result (g.addr j) k = field u (g.addr j) k := by
    have a : Loop.Same u cleared ⟨g.addr j,56⟩ := other_rule valid (h.link link) (h.link l) ne
    have z : Loop.Same cleared result ⟨g.addr j,56⟩ :=
      other_rule cv (h.link link) (h.link l) ne
    exact (field_same z small).trans (field_same a small)
  refine ⟨?_,?_,?_,?_⟩
  · intro j mem
    by_cases eq : j = i
    · exact eq.symm ▸ link
    apply ok.named j
    by_cases same : mid = b <;> simpa [Cache.pop,same,eq] using mem
  · intro j lj
    by_cases eq : j = i
    · subst j
      rw [set]
      by_cases same : mid = b <;> simp [Cache.pop,same]
    rw [other j lj eq 32 (by decide)]
    by_cases same : mid = b <;> simpa [Cache.pop,same,eq] using ok.empty j lj
  · intro j lj
    by_cases eq : j = i
    · subst j; rw [zero]; simp [Cache.pop]
    rw [other j lj eq 28 (by decide),ok.idle j lj]
    simp [Cache.pop,eq]
  intro j x mem
  obtain ⟨old,ne⟩ := List.mem_filter.mp mem
  obtain ⟨lj,data,rest⟩ := ok.active j x old
  exact ⟨lj,(other j lj (bne_iff_ne.mp ne) 28 (by decide)).trans data,rest⟩

-- Pop changes the two cache words and the local stack length.
omit [DecidableEq I] in
theorem Inv.ret (dec : Loop.Decoded env p d rows) (built : Built p m g)
    {f : Frame} (h : Inv p m d log u v (f::xs)) (link : Linked g m i)
    (rule : f.rule = g.addr i) (pos events : Nat) :
    Inv p m d log (complete u f pos events) (Vec.pop v) xs := by
  unfold complete
  rw [rule]
  have clear := h.store dec built link (Or.inl rfl : 28 = 28 ∨ 28 = 32) 0
  have set := clear.store dec built link (Or.inr rfl : 32 = 28 ∨ 32 = 32)
    (if f.start = pos ∧ f.events = events then 1 else 0)
  exact ⟨set.built,set.old,set.trace,(peek set.stack).2.2,set.outside,set.stable⟩

#print axioms Matches.guard
#print axioms Matches.push
#print axioms Matches.pop
#print axioms Inv.ret
end Pattern.CBind.Arena.Frames
