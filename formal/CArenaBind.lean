/- The identity of a representative is private to the solver. Connect
   pointer updates in k_bind to CBind.link on the original indices I.
   Physical indices N may grow as new representatives are allocated. -/
import formal.CArenaFind
import formal.CBind

namespace Pattern.CBind.Arena
open ProductEnvelope

structure Reps (I N : Type) where
  mem : State
  nodes : Nodes N
  original : I → N
  parent : N → Option N
  root : N → N

variable {I N : Type} {a : Reps I N} {s : Store I} {x y : I} {row : Row I}

def Reps.lead (a : Reps I N) (i : I) := a.root (a.original i)
def Reps.kind (a : Reps I N) (j : N) := word a.mem.bytes (a.nodes.obj j).ptr 4

structure Good (a : Reps I N) : Prop where
  ready : Ready a.mem a.nodes
  encoded : Encodes a.mem a.nodes a.parent
  forest : ∃ rank, Forest a.parent a.root rank
  offset : a.nodes.off = 24

-- Every abstract class has a physical representative with the right
-- constructor. The edge vectors are a separate obligation.
structure Represents (a : Reps I N) (s : Store I) : Prop extends Good a where
  classes : ∀ i j, a.lead i = a.lead j ↔ s.rep i = s.rep j
  kinds : ∀ i, a.kind (a.lead i) = tag (s.atNode i).kind

theorem start_ok {m : State} {d : Nodes I} {rows : I → Row I}
    (r : Ready m d) (off : d.off = 24) (null : ∀ i, word m.bytes (d.slot i) 8 = 0)
    (kinds : ∀ i, word m.bytes (d.obj i).ptr 4 = tag (rows i).kind) :
    Represents ⟨m,d,id,fun _ => none,id⟩ (start rows) :=
  ⟨⟨r,null,⟨fun _ => 0,fun _ => rfl⟩,off⟩,fun _ _ => Iff.rfl,kinds⟩

-- The data copy in grow_request and intervening allocations satisfy
-- this condition. Writes to caller-owned vector fields need a frame
-- argument of their own.
theorem keep_reps (h : Represents a s) {t : State} (v : Valid t) (keep : Preserves a.mem t) :
    Represents { a with mem := t } s := by
  obtain ⟨r,enc⟩ := retained h.ready h.encoded v keep
  refine ⟨⟨r,enc,h.forest,h.offset⟩,h.classes,?_⟩
  intro i
  rw [← h.kinds i]
  have size := a.nodes.fits (a.lead i)
  change word t.bytes (a.nodes.obj (a.lead i)).ptr 4 = _
  apply word_eq
  intro j hj
  exact keep.frame _ (h.ready.live (a.lead i)) _ (by unfold Block.Has; omega)

theorem is_root (g : Good a) (i : I) : a.parent (a.lead i) = none := by
  obtain ⟨rank,forest⟩ := g.forest
  suffices ∀ n j, rank j < n → a.parent (a.root j) = none from
    this _ (a.original i) (Nat.lt_succ_self _)
  intro n
  induction n with
  | zero => intro j hj; omega
  | succ n ih =>
    intro j hj
    cases eq : a.parent j with
    | none =>
      have h : a.root j = j := by simpa [eq] using forest j
      rw [h,eq]
    | some k =>
      have h : a.root j = a.root k ∧ rank k < rank j := by simpa [eq] using forest j
      rw [h.1]; exact ih k (by omega)

-- Kind bytes are outside every parent slot, even on the same node.
theorem away_kind (g : Good a) (i j : N) {k : Nat} (lt : k < 4) :
    (a.nodes.obj i).ptr + k < a.nodes.slot j ∨
    a.nodes.slot j + 8 ≤ (a.nodes.obj i).ptr + k := by
  unfold Nodes.slot
  rw [g.offset]
  by_cases eq : i = j
  · subst i; omega
  have ap := separate g.ready.valid (g.ready.live i) (g.ready.live j)
    (fun h => eq (a.nodes.injective i j h))
  have h := a.nodes.fits i
  have l := a.nodes.fits j
  rw [g.offset] at h l
  unfold Block.Apart at ap
  omega

variable [DecidableEq N]

-- Searching changes only the parent slots. The same invariant is
-- available for the second search, even if their paths overlap.
theorem search (h : Represents a s) (i : I) :
    ∃ fuel t p, Memory.run Memory.halving a.nodes.off fuel (slots a.mem a.nodes)
        (a.nodes.obj (a.original i)).ptr = some ((a.nodes.obj (a.lead i)).ptr,slots t a.nodes) ∧
      Represents { a with mem := t, parent := p } s := by
  obtain ⟨rank,f⟩ := h.forest
  obtain ⟨t,p,run,r,e,inv,frame,_⟩ :=
    find_bytes f h.ready h.encoded (a.original i) _ (Nat.lt_succ_self _)
  refine ⟨_,t,p,run,⟨⟨r,e,⟨rank,inv⟩,h.offset⟩,h.classes,?_⟩⟩
  intro j
  rw [← h.kinds j]
  exact word_eq (fun k lt => frame _ (fun z => away_kind h.toGood (a.lead j) z lt))

-- The two reads are sequential. Their pointer comparison implements
-- the skip condition in CBind.run for arbitrary initial path lengths.
theorem compare_roots (h : Represents a s) (x y : I) :
    ∃ n m t u p, Memory.run Memory.halving a.nodes.off n (slots a.mem a.nodes)
        (a.nodes.obj (a.original x)).ptr = some ((a.nodes.obj (a.lead x)).ptr,slots t a.nodes) ∧
      Memory.run Memory.halving a.nodes.off m (slots t a.nodes)
        (a.nodes.obj (a.original y)).ptr = some ((a.nodes.obj (a.lead y)).ptr,slots u a.nodes) ∧
      Represents { a with mem := u, parent := p } s ∧
      ((a.nodes.obj (a.lead x)).ptr = (a.nodes.obj (a.lead y)).ptr ↔ s.rep x = s.rep y) := by
  obtain ⟨n,t,_,first,h₁⟩ := search h x
  obtain ⟨m,u,p,second,h₂⟩ := search h₁ y
  refine ⟨n,m,t,u,p,first,second,h₂,?_⟩
  rw [← h.classes]
  exact ⟨fun eq => (layout h.ready).unique _ _ eq,fun eq => congrArg (fun i => (a.nodes.obj i).ptr) eq⟩

def attach (a : Reps I N) (src dst : N) : Reps I N :=
  { a with
    mem := redirectBytes a.mem a.nodes src dst
    parent := redirect a.parent src dst
    root := move a.root src dst }

theorem attach_ok (g : Good a) {src dst : N} (l : a.parent src = none)
    (r : a.parent dst = none) (diff : src ≠ dst) :
    Good (attach a src dst) ∧ ∀ j, (attach a src dst).kind j = a.kind j := by
  obtain ⟨_,f⟩ := g.forest
  obtain ⟨ready,enc⟩ := redirect_ok g.ready g.encoded src dst
  refine ⟨⟨ready,enc,link_root f l r diff,g.offset⟩,?_⟩
  intro j
  exact word_eq (fun k lt => redirectFrame src dst _ (away_kind g j src lt))

variable [DecidableEq I]

-- Both implementations coalesce exactly the two requested classes.
-- The physical destination can be either old root or a fresh node.
def member (s : Store I) (x y i : I) := s.rep i = s.rep x ∨ s.rep i = s.rep y
instance (s : Store I) (x y i : I) : Decidable (member s x y i) := by
  unfold member; infer_instance

omit [DecidableEq N] in
theorem reflect_link (h : Represents a s) {b : Reps I N} (g : Good b) {dst : N}
    (dest : ∀ i, a.lead i = dst → member s x y i)
    (leads : ∀ i, b.lead i = if member s x y i then dst else a.lead i)
    (newKind : b.kind dst = tag row.kind)
    (keeps : ∀ j, b.kind j = a.kind j) :
    Represents b (link s x y row) := by
  have logical (i : I) :
      (link s x y row).rep i = if member s x y i then s.rep y else s.rep i := by
    by_cases same : s.rep i = s.rep x <;> simp [link,member,same]
    split <;> simp_all only
  refine ⟨g,?_,?_⟩
  · intro i j
    rw [leads,leads,logical,logical]
    by_cases hi : member s x y i <;> by_cases hj : member s x y j <;>
      simp only [if_pos,if_neg,hi,hj,not_false_eq_true]
    · exact iff_of_false (fun e => hj (dest j e.symm)) (fun e => hj (.inr e.symm))
    · exact iff_of_false (fun e => hi (dest i e)) (fun e => hi (.inr e))
    · exact h.classes i j
  · intro i
    rw [leads,link_node]
    by_cases m : member s x y i
    · rw [if_pos m,if_pos (show _ ∨ _ from m)]; exact newKind
    · rw [if_neg m,if_neg (show ¬(_ ∨ _) from m),keeps,h.kinds]

theorem direct (h : Represents a s) (ne : s.rep x ≠ s.rep y) {src dst : I}
    (direction : (src = x ∧ dst = y) ∨ (src = y ∧ dst = x))
    (kind : row.kind = (s.atNode dst).kind) :
    Represents (attach a (a.lead src) (a.lead dst)) (link s x y row) := by
  have distinct : a.lead src ≠ a.lead dst := by
    rw [Ne,h.classes]
    rcases direction with ⟨rfl,rfl⟩ | ⟨rfl,rfl⟩
    · exact ne
    · exact Ne.symm ne
  obtain ⟨valid,keeps⟩ := attach_ok h.toGood (is_root h.toGood src) (is_root h.toGood dst) distinct
  have members (i : I) :
      member s x y i ↔ a.lead i = a.lead src ∨ a.lead i = a.lead dst := by
    rw [h.classes,h.classes]
    rcases direction with ⟨rfl,rfl⟩ | ⟨rfl,rfl⟩
    · rfl
    · exact or_comm
  refine reflect_link h valid (dst := a.lead dst) (fun i e => (members i).mpr (.inr e))
    ?_ (by rw [keeps,h.kinds,kind]) keeps
  intro i
  change (if a.lead i = a.lead src then a.lead dst else a.lead i) = _
  by_cases e : a.lead i = a.lead src
  · rw [if_pos e,if_pos ((members i).mpr (.inl e))]
  rw [if_neg e]
  split
  · rename_i m; exact ((members i).mp m).resolve_left e
  · rfl

-- Set the first four bytes (kind) in a zero-filled KNode allocation.
-- The parent and edge-vector fields are still zero.
def init (t : State) (b : Block) (k : Kind) :=
  write t b (fun i => if i < 4 then byte (tag k) i else t.bytes (b.ptr+i))

variable {t : State} {b : Block}

omit [DecidableEq N] [DecidableEq I] in
theorem initialized (h : Good a) (g : Grant a.mem t b 40) (k : Kind) :
    Valid (init t b k) ∧ Preserves a.mem (init t b k) ∧
    word (init t b k).bytes b.ptr 4 = tag k ∧
    word (init t b k).bytes (b.ptr + a.nodes.off) 8 = 0 := by
  have size := g.size
  refine ⟨write_valid g.valid g.live _,⟨g.keeps.epoch,g.keeps.live,?_⟩,?_,?_⟩
  · intro x hx q hit
    exact (write_frame (s := t) (Or.symm (g.apart x hx) : x.Apart b) _ hit).trans
      (g.keeps.frame x hx q hit)
  · apply word_load (by cases k <;> decide)
    intro i hi
    have room : b.ptr + i < b.ptr + b.size := by omega
    simp [init,write,room,Nat.add_sub_cancel_left,hi]
  · rw [h.offset,← null_rep (off := 24) g (by decide)]
    apply word_eq
    intro i hi
    rw [Nat.add_assoc]
    have room : b.ptr + (24+i) < b.ptr + b.size := by omega
    simp [init,write,room,Nat.add_sub_cancel_left,show ¬24 + i < 4 by omega]

-- 'none' is the new physical index. 'some i' is the old index i.
-- A null pointer is still the absence of a parent at either index.
def extendNodes (h : Good a) (g : Grant a.mem t b 40) : Nodes (Option N) where
  obj j := j.elim b a.nodes.obj
  off := a.nodes.off
  injective := by
    have diff (i : N) : b ≠ a.nodes.obj i := by
      intro eq
      have sep := g.apart _ (h.ready.live i)
      rw [← eq] at sep
      have := g.size
      unfold Block.Apart at sep; omega
    intro i j eq
    cases i <;> cases j
    · rfl
    · exact False.elim (diff _ eq)
    · exact False.elim (diff _ eq.symm)
    · exact congrArg some (a.nodes.injective _ _ eq)
  fits := by
    intro i
    cases i with
    | none => change a.nodes.off + 8 ≤ b.size; rw [h.offset,g.size]; decide
    | some j => exact a.nodes.fits j

def extend (h : Good a) (g : Grant a.mem t b 40) (k : Kind) : Reps I (Option N) :=
  ⟨init t b k,extendNodes h g,fun i => some (a.original i),
   fun j => j.bind (fun i => (a.parent i).map some),Option.map a.root⟩

omit [DecidableEq N] [DecidableEq I] in
theorem extend_ok (h : Represents a s) (g : Grant a.mem t b 40) (k : Kind) :
    Represents (extend h.toGood g k) s ∧ (extend h.toGood g k).kind none = tag k := by
  obtain ⟨v,keep,kind,zero⟩ := initialized h.toGood g k
  have saved := keep_reps h v keep
  have old : Encodes (init t b k) a.nodes a.parent := saved.encoded
  refine ⟨⟨⟨⟨v,?_⟩,?_,?_,h.offset⟩,?_,?_⟩,kind⟩
  · rintro (_|i)
    · exact g.live
    · exact keep.live _ (h.ready.live i)
  · rintro (_|i)
    · exact zero
    · have eq := old i
      cases e : a.parent i <;> simp only [e] at eq <;>
        simp only [extend,extendNodes,Nodes.slot,Option.some_bind,e,Option.map_some,
          Option.elim_some,Option.map_none,Option.getD_some,Option.getD_none] <;> exact eq
  · obtain ⟨rank,f⟩ := h.forest
    refine ⟨fun i => i.elim 0 rank,?_⟩
    rintro (_|i)
    · rfl
    · have hi := f i
      cases e : a.parent i <;> simp [extend,e] at hi ⊢ <;> exact hi
  · intro i j
    exact Option.some.injEq (a.lead i) (a.lead j) ▸ h.classes i j
  · intro i
    exact saved.kinds i

-- b->rep = c followed by a->rep = c. The targets are distinct.
def joinFresh (h : Good a) (g : Grant a.mem t b 40) (k : Kind) (x y : I) :=
  let ext := extend h g k
  attach (attach ext (some (a.lead y)) none) (some (a.lead x)) none

theorem fresh_ok (h : Represents a s) (ne : s.rep x ≠ s.rep y) (g : Grant a.mem t b 40) :
    Represents (joinFresh h.toGood g row.kind x y) (link s x y row) := by
  let ext := extend h.toGood g row.kind
  let first := attach ext (some (a.lead y)) none
  have diff : a.lead x ≠ a.lead y := fun e => ne ((h.classes x y).mp e)
  obtain ⟨r,k⟩ := extend_ok h g row.kind
  have yRoot : ext.parent (some (a.lead y)) = none := is_root r.toGood y
  have xRoot : ext.parent (some (a.lead x)) = none := is_root r.toGood x
  have newRoot : ext.parent none = none := rfl
  obtain ⟨v1,keep1⟩ := attach_ok r.toGood yRoot newRoot (by simp)
  have x1 : first.parent (some (a.lead x)) = none := by
    simp only [first,attach,redirect,Option.some.injEq,if_neg diff,xRoot]
  have z1 : first.parent none = none := by simp [first,attach,redirect,newRoot]
  obtain ⟨v2,keep2⟩ := attach_ok v1 x1 z1 (by simp)
  have keep (j) := (keep2 j).trans (keep1 j)
  refine reflect_link r v2 (dst := none) ?_ ?_ ((keep none).trans k) keep
  · intro i e
    contradiction
  · intro i
    change (if (if some (a.lead i) = some (a.lead y) then none else some (a.lead i)) =
              some (a.lead x) then none else
            if some (a.lead i) = some (a.lead y) then none else some (a.lead i)) =
            if member s x y i then none else some (a.lead i)
    by_cases yj : s.rep i = s.rep y <;>
      simp [h.classes,member,yj]

omit [DecidableEq I] in
theorem merged_kind {l r : Row I} {more : Jobs I} (ok : merge l r = some (row,more)) :
    mix l.kind r.kind = some row.kind := by
  unfold merge at ok
  cases h : mix l.kind r.kind with
  | none => simp [h] at ok
  | some k =>
    simp [h] at ok
    exact congrArg some (congrArg Row.kind ok.2.1)

-- State of the representatives after a successful merge. Input rows
-- and pending jobs still have their abstract meaning from CBind.
def Installed (a : Reps I N) (s : Store I) (x y : I) (row : Row I) (base : Nat) :=
  let l := a.lead x
  let r := a.lead y
  let next := link s x y row
  if a.kind l = 0 then Represents (attach a l r) next
  else if a.kind r = 0 then Represents (attach a r l) next
  else ∃ t b, kAlloc a.mem 1 40 base = some (t,some b) ∧
    ∃ (h : Good a) (g : Grant a.mem t b 40),
      Represents (joinFresh h g (if a.kind l < a.kind r then (s.atNode x).kind
        else (s.atNode y).kind) x y) next

theorem install (h : Represents a s) (ne : s.rep x ≠ s.rep y)
    {more : Jobs I} (ok : merge (s.atNode x) (s.atNode y) = some (row,more))
    {base : Nat} (supply : a.kind (a.lead x) ≠ 0 → a.kind (a.lead y) ≠ 0 →
      Supply a.mem 40 base) : Installed a s x y row base := by
  have kind := merged_kind ok
  unfold mix at kind
  rw [← h.kinds,← h.kinds] at kind
  unfold Installed
  dsimp only
  split
  · rename_i hx
    rw [if_pos hx] at kind
    exact direct h ne (.inl ⟨rfl,rfl⟩) (Option.some.inj kind).symm
  rename_i hx
  rw [if_neg hx] at kind
  split
  · rename_i hy
    rw [if_pos hy] at kind
    exact direct h ne (.inr ⟨rfl,rfl⟩) (Option.some.inj kind).symm
  rename_i hy
  rw [if_neg hy] at kind
  split at kind
  · contradiction
  rw [Option.some.inj kind]
  have g := alloc_ok h.ready.valid (show 0 < 40 by decide) (supply hx hy)
  exact ⟨_,_,rfl,h.toGood,g,fresh_ok h ne g⟩

#print axioms start_ok
#print axioms keep_reps
#print axioms search
#print axioms compare_roots
#print axioms direct
#print axioms fresh_ok
#print axioms install
end Pattern.CBind.Arena
