/- k_execute may run K_VISIT after parsing and before k_bind. The only
   write to the parsed graph is a change from K_OPEN_PRODUCT to K_PRODUCT.
   Calls may repeat a node, and scratch space may grow between calls. -/
import formal.CParse

namespace Pattern.CBind.Arena.Visit
open Loop Vec
open ProductEnvelope (Kind Value Visits effective WireFits Fits)

variable {I : Type} {env : Context I} {d : Nodes I} {rows : I → Row I}
  {m t u : State} {xs : List I} {b : Block}

def enter (t : State) (d : Nodes I) (i : I) :=
  if word t.bytes (d.obj i).ptr 4 = tag Kind.openProduct then init t (d.obj i) .closedProduct
  else t

-- Scratch operations preserve the blocks already present on entry.
-- The later grammar and stack blocks can still be changed.
inductive Trace (m : State) (d : Nodes I) : List I → State → Prop where
  | begin : Trace m d [] m
  | call {t xs} (i) : Trace m d xs t → Trace m d (i::xs) (enter t d i)
  | work {t u xs} : Trace m d xs t → Valid u → u.epoch = t.epoch →
      (∀ b ∈ m.blocks, b ∈ u.blocks ∧ Loop.Same t u b) → Trace m d xs u

structure Kept (d : Nodes I) (m t : State) : Prop where
  valid : Valid t
  age : t.epoch = m.epoch
  live : ∀ b ∈ m.blocks, b ∈ t.blocks
  other : ∀ b ∈ m.blocks, (∀ i, b ≠ d.obj i) → Loop.Same m t b
  suffix : ∀ i q, (d.obj i).Has q → (d.obj i).ptr+4 ≤ q → t.bytes q = m.bytes q

theorem kept (h : Decoded env m d rows) (tr : Trace m d xs t) : Kept d m t := by
  induction tr with
  | begin => exact ⟨h.ready.valid,rfl,fun _ l => l,fun _ _ _ _ _ => rfl,fun _ _ _ _ => rfl⟩
  | work _ valid epoch frame ih =>
    exact ⟨valid,epoch.trans ih.age,fun b l => (frame b l).1,
      fun b l ne q hit => ((frame b l).2 q hit).trans (ih.other b l ne q hit),
      fun i q hit ge => ((frame _ (h.ready.live i)).2 q hit).trans (ih.suffix i q hit ge)⟩
  | @call t xs i _ ih =>
    unfold enter
    split
    · refine ⟨write_valid ih.valid (ih.live _ (h.ready.live i)) _,ih.age,ih.live,?_,?_⟩
      · intro z liveZ ne q hit
        exact (write_frame (separate h.ready.valid liveZ (h.ready.live i) (ne i)) _ hit).trans
          (ih.other z liveZ ne q hit)
      intro j q hit ge
      rw [← ih.suffix j q hit ge]
      by_cases eq : i = j
      · subst j
        simp only [init,write,if_pos (show (d.obj i).ptr ≤ q ∧ q < _ from hit),
          if_neg (show ¬q-(d.obj i).ptr < 4 by omega),Nat.add_sub_of_le hit.1]
      exact write_frame (separate h.ready.valid (h.ready.live j) (h.ready.live i)
        (fun e => eq (d.injective _ _ e.symm))) _ hit
    exact ih

theorem enter_read (h : Decoded env m d rows) (i j : I) [DecidableEq I] :
    word (enter t d i).bytes (d.obj j).ptr 4 =
      if i = j ∧ word t.bytes (d.obj j).ptr 4 = 3 then 1
      else word t.bytes (d.obj j).ptr 4 := by
  unfold enter
  by_cases eq : i = j
  · subst j
    simp only [tag,true_and]
    split
    · have size := h.size i
      apply word_load (by decide)
      intro n lt
      simp [init,write,lt,Nat.add_sub_cancel_left,tag,
        show (d.obj i).ptr+n < (d.obj i).ptr+(d.obj i).size by omega]
    rfl
  simp only [eq,false_and,if_false]
  split
  · apply word_eq
    intro k lt
    exact write_frame (separate h.ready.valid (h.ready.live j) (h.ready.live i)
      (fun e => eq (d.injective _ _ e.symm))) _ (by have := h.size j; unfold Block.Has; omega)
  rfl

theorem kinds [DecidableEq I] (h : Decoded env m d rows) (tr : Trace m d xs t) (i : I) :
    word t.bytes (d.obj i).ptr 4 =
      if (rows i).kind = .openProduct ∧ i ∈ xs then 1 else tag (rows i).kind := by
  induction tr with
  | begin => simpa using h.kinds i
  | @work t u xs _ _ _ frame ih =>
    rw [← ih]
    apply word_eq
    exact fun j lt => (frame _ (h.ready.live i)).2 _ (by have := h.size i; unfold Block.Has; omega)
  | @call t xs j _ ih =>
    rw [enter_read h,ih]
    cases k : (rows i).kind <;> by_cases eq : i = j <;> by_cases mem : i ∈ xs <;>
      simp [tag,mem,eq,Ne.symm]

theorem Kept.field (f : Kept d m t) (h : Decoded env m d rows) (i : I)
    {off width : Nat} (lo : 4 ≤ off) (hi : off+width ≤ 40) :
    word t.bytes ((d.obj i).ptr+off) width = word m.bytes ((d.obj i).ptr+off) width := by
  have size := h.size i
  apply word_eq
  exact fun _ lt => f.suffix i _ (by unfold Block.Has; omega) (by omega)

theorem Kept.spelling (f : Kept d m t) {q l} (old : Spells d m Vec.empty q l) :
    Spells d t Vec.empty q l := by
  have keep {b : Block} (hb : Fixed d m Vec.empty b) : Fixed d t Vec.empty b :=
    ⟨⟨f.live _ hb.1.1,hb.1.2⟩,hb.2⟩
  obtain ⟨head,hd,rfl,size,len,more⟩ := old
  have frame := f.other _ hd.1.1 hd.2
  refine ⟨head,keep hd,rfl,size,(Parse.same_word frame (by omega)).trans len,?_⟩
  intro ne
  obtain ⟨cs,chars,data,room,values⟩ := more ne
  refine ⟨cs,keep chars,(Parse.same_word frame (by omega)).trans data,room,?_⟩
  intro i c seen
  have := (List.getElem?_eq_some_iff.mp seen).choose
  exact (Parse.same_word (f.other _ chars.1.1 chars.2) (by omega)).trans (values i c seen)

variable [DecidableEq I]

def adjusted (rows : I → Row I) (xs : List I) (i : I) : Row I :=
  {rows i with kind := if (rows i).kind = .openProduct ∧ i ∈ xs then .closedProduct
                        else (rows i).kind}

theorem decoded (h : Decoded env m d rows) (tr : Trace m d xs t) :
    Decoded env t d (adjusted rows xs) := by
  have f := kept h tr
  refine ⟨⟨f.valid,fun i => f.live _ (h.ready.live i)⟩,h.off,h.size,?_,?_,
    ⟨f.age.trans h.addresses.1,h.addresses.2.1,fun q l hit =>
      f.spelling (h.addresses.2.2 q l hit)⟩,?_,?_⟩
  · intro i
    rw [← h.null i,Nodes.slot,h.off,f.field h i (by decide) (by decide)]
  · intro i
    rw [kinds h tr]
    unfold adjusted
    split <;> rfl
  · intro i
    obtain ⟨v,fields,store,apart⟩ := h.vectors i
    refine ⟨v,⟨?_,?_,?_⟩,?_,apart⟩
    · exact (f.field h i (by decide) (by decide)).trans fields.1
    · exact (f.field h i (by decide) (by decide)).trans fields.2.1
    · exact (f.field h i (by decide) (by decide)).trans fields.2.2
    apply vector_kept h.ready.valid store
    intro pos
    have active := live store pos
    exact ⟨f.live _ active,f.other _ active
      (fun j => Ne.symm (not_node store (.inr rfl) (h.size j)))⟩
  intro i
  refine ⟨(h.normal i).1,?_⟩
  simp only [adjusted]
  split
  · simp
  exact (h.normal i).2

-- Only opens matter for this correspondence. The list may repeat
-- shared nodes, and entering a closed node has no effect on its kind.
def Covers (rows : I → Row I) (xs : List I) (root : I) (v : Value) :=
  ∀ i, (rows i).kind = .openProduct → (i ∈ xs ↔ Visits (graph rows) root v i)

theorem effective_graph {root : I} {v : Value} (seen : Covers rows xs root v) :
    graph (adjusted rows xs) = effective (graph rows) root v := by
  have k : (graph (adjusted rows xs)).kind = (effective (graph rows) root v).kind := by
    funext i
    by_cases op : (rows i).kind = .openProduct
    · have eq := seen i op
      unfold graph at eq
      by_cases mem : i ∈ xs
      · simp [effective,graph,adjusted,op,mem,eq.mp mem]
      simp [effective,graph,adjusted,mem,mt eq.mpr mem]
    simp [graph,effective,adjusted,op]
  exact congrArg (fun kind => {graph rows with kind := kind}) k

theorem fitted {root : I} {v : Value} (seen : Covers rows xs root v)
    (wire : WireFits (graph rows) root v) :
    Fits (graph (adjusted rows xs)) root v := by
  rw [effective_graph seen]
  exact ProductEnvelope.fits_effective wire

-- The visit changes no edge or label, so the parser's enumeration
-- applies unchanged. No traversal correctness is assumed for memory
-- safety. Coverage is needed only to identify the effective graph.
theorem bind (h : Decoded env m d rows) (finite : Enumeration (graph rows))
    (tr : Trace m d xs t) (x y : I) :
    ∃ limit, ∀ n ≥ limit,
      let r := CBind.run n (CBind.start (adjusted rows xs)) [(x,y)]
      Answer env (adjusted rows xs) [(x,y)] r ∧
      ∀ base, Room (pairs env.node) t Vec.empty base →
        let init := add (pairs env.node) t Vec.empty base (arguments d x y)
        Checks env r n (Loop.initial init.1 d) init.2
          (CBind.start (adjusted rows xs)) [(x,y)] := by
  exact Loop.bind (decoded h tr) ⟨finite.nodes,finite.allNodes,finite.keys,finite.labels⟩ x y

#print axioms decoded
#print axioms effective_graph
#print axioms fitted
#print axioms bind
end Pattern.CBind.Arena.Visit
