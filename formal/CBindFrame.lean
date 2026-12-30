/- The old work buffer can be reused. The new row starts empty.
   Every other old block survives the scan, at the same address,
   disjoint from both growing vectors. -/
import formal.CVectorFields

namespace Pattern.CBind.Arena.Loop
open Vec Work

variable {I N A : Type} {m t : State} {v w : Desc} {b : Block} {d : Nodes N}

def Outside (m : State) (v : Desc) (b : Block) :=
  b ∈ m.blocks ∧ b ≠ v.data

def Same (m t : State) (b : Block) :=
  ∀ q, b.Has q → t.bytes q = m.bytes q

theorem push_outside {c : Codec A} {x : A} {xs : List A}
    (ok : Valid m) (h : Stores c m v xs) (op : Push c m v x t w)
    (old : Outside m v b) : Outside t w b ∧ Same m t b ∧ t.epoch = m.epoch := by
  obtain ⟨base,raw,room,decode,step⟩ := op.step
  generalize prep : prepare c m v base = result
  obtain ⟨s,z⟩ := result
  obtain ⟨valid,keep,slots,space,choice⟩ := prepare_ok ok h room prep
  simp only [add,prep,Prod.mk.injEq] at step
  obtain ⟨rfl,rfl⟩ := step
  have ne : b ≠ z.data := by
    rcases choice with eq | fresh
    · rw [eq]; exact old.2
    intro eq
    have dis := fresh _ old.1
    have pos := (ok.owned _ old.1).1
    rw [← eq] at dis
    unfold Block.Apart at dis
    omega
  have liveB := keep.live _ old.1
  have ap := separate valid liveB (live slots (Nat.zero_lt_of_lt space)) ne
  refine ⟨⟨liveB,ne⟩,?_,keep.epoch⟩
  intro q hit
  unfold put
  exact (write_frame ap _ hit).trans (keep.frame _ old.1 q hit)

variable {node : Nat → Option I} {label : Nat → Option String}

theorem scan_outside {p r : Buffers} {events : List (Event I)}
    {es : Edges I} {jobs : Jobs I}
    (ok : Holds node label p es jobs) (steps : Run node label p events r)
    (left : Outside p.mem p.row b) (right : Outside p.mem p.work b) :
    Outside r.mem r.row b ∧ Outside r.mem r.work b ∧ Same p.mem r.mem b ∧
    r.mem.epoch = p.mem.epoch := by
  induction steps generalizing es jobs with
  | nil => exact ⟨left,right,fun _ _ => rfl,rfl⟩
  | @cons p mid next r e rest queue push workEq _ ih =>
    have h := enqueue_ok ok queue
    have q : Outside mid.mem mid.row b ∧ Outside mid.mem mid.work b ∧
        Same p.mem mid.mem b ∧ mid.mem.epoch = p.mem.epoch := by
      cases eq : e.job with
      | none =>
        rw [eq] at queue
        rw [show mid = p from queue]
        exact ⟨left,right,fun _ _ => rfl,rfl⟩
      | some pair =>
        rw [eq] at queue
        obtain ⟨rowEq,step⟩ := (show _ ∧ _ from queue)
        obtain ⟨safe,frame,epoch⟩ := push_outside ok.valid ok.work step right
        exact ⟨⟨safe.1,by rw [rowEq]; exact left.2⟩,safe,frame,epoch⟩
    obtain ⟨safe,frame,epoch⟩ := push_outside h.valid h.row push q.1
    obtain ⟨valid,row,stack,ap⟩ := add_ok h.valid h.row h.work h.apart push
    have nextOk : Holds node label next (es ++ [e.edge]) (e.job.toList ++ jobs) :=
      ⟨valid,row,workEq.symm ▸ stack,workEq.symm ▸ ap⟩
    obtain ⟨l,r',last,age⟩ := ih nextOk safe ⟨safe.1,by rw [workEq]; exact q.2.1.2⟩
    exact ⟨l,r',fun i hi => (last i hi).trans ((frame i hi).trans (q.2.2.1 i hi)),
      age.trans (epoch.trans q.2.2.2)⟩

-- Parent stores are permitted only at the old node slots. A freshly
-- allocated node is disjoint from *every* old object, including labels.
def Away (d : Nodes N) (q : Nat) :=
  ∀ i, q < d.slot i ∨ d.slot i + 8 ≤ q

structure Frame (d : Nodes N) (m : State) (v : Desc) (t : State) (w : Desc) : Prop where
  epoch : t.epoch = m.epoch
  outside : ∀ b, Outside m v b → Outside t w b
  bytes : ∀ b, Outside m v b → ∀ q, b.Has q → Away d q → t.bytes q = m.bytes q

theorem Frame.parent (same : ByteFrame m t d) (blocks : t.blocks = m.blocks)
    (epoch : t.epoch = m.epoch) (v : Desc) : Frame d m v t v :=
  ⟨epoch,fun _ h => ⟨blocks.symm ▸ h.1,h.2⟩,fun _ _ q _ => same q⟩

theorem no_slot (r : Ready m d) (liveB : b ∈ m.blocks)
    (ne : ∀ i, b ≠ d.obj i) {q : Nat} (hit : b.Has q) : Away d q := by
  intro i
  have sep := separate r.valid liveB (r.live i) (ne i)
  have fit := d.fits i
  unfold Block.Apart at sep
  unfold Block.Has at hit
  unfold Nodes.slot
  omega

theorem prefix_safe (r : Ready m d) (off : d.off = 24)
    (i : N) {q : Nat} (hit : (d.obj i).Has q) (early : q < (d.obj i).ptr + 24) :
    Away d q := by
  intro j
  by_cases eq : i = j
  · subst j; unfold Nodes.slot; omega
  have sep := separate r.valid (r.live i) (r.live j) (fun e => eq (d.injective i j e))
  have fit := d.fits j
  unfold Block.Apart at sep
  unfold Block.Has at hit
  unfold Nodes.slot
  omega

theorem vector_kept {c : Codec A} {xs : List A} (valid : Valid m) (h : Stores c m v xs)
    (same : 0 < v.cap → v.data ∈ t.blocks ∧ Same m t v.data) :
    Stores c t v xs := by
  refine ⟨h.length,h.bound,h.small,h.size,?_,?_⟩
  · rcases h.allocated with zero | liveV
    · exact .inl zero
    by_cases pos : 0 < v.cap
    · exact .inr (same pos).1
    · have sz := (valid.owned _ liveV).1
      rw [h.size,show v.cap = 0 by omega,Nat.zero_mul] at sz; omega
  · intro i hi
    rw [← h.cells i hi]
    apply Vec.transfer h i hi
    intro j lt
    exact (same (by have := h.bound; omega)).2 _ (by unfold Block.Has; omega)

theorem not_node {c : Codec A} {xs : List A} (h : Stores c m v xs)
    (width : c.width = 16 ∨ c.width = 24) (size : b.size = 40) : b ≠ v.data := by
  intro eq
  rw [eq,h.size] at size
  rcases width with w | w <;> rw [w] at size <;> omega

theorem not_empty (valid : Valid m) (h : b ∈ m.blocks) : b ≠ Vec.empty.data := by
  intro eq
  have pos := (valid.owned _ h).1
  rw [eq] at pos
  exact Nat.lt_irrefl _ pos

theorem Frame.vector {c : Codec A} {xs : List A} {z : Desc} (f : Frame d m v t w)
    (r : Ready m d) (sz : ∀ i, (d.obj i).size = 40)
    (h : Stores c m z xs) (width : c.width = 16 ∨ c.width = 24)
    (diff : 0 < z.cap → z.data ≠ v.data) :
    Stores c t z xs ∧ (0 < z.cap → z.data ≠ w.data) := by
  have safe (pos : 0 < z.cap) : Outside m v z.data := ⟨live h pos,diff pos⟩
  have store : Stores c t z xs := by
    apply vector_kept r.valid h
    intro pos
    refine ⟨(f.outside _ (safe pos)).1,?_⟩
    intro q hit
    exact f.bytes _ (safe pos) q hit
      (no_slot r (live h pos) (fun i => Ne.symm (not_node h width (sz i))) hit)
  exact ⟨store,fun pos => (f.outside _ (safe pos)).2⟩

variable {a : Reps I N} {s : Store I} {jobs : Jobs I}

theorem stack_parent (h : Represents a s) (size : Nodes40 a)
    (stack : Stack (pairs node) a.mem v jobs)
    (same : ByteFrame a.mem t a.nodes) (blocks : t.blocks = a.mem.blocks) :
    Stack (pairs node) t v jobs := by
  apply vector_kept h.ready.valid stack
  intro pos
  have l := live stack pos
  refine ⟨blocks.symm ▸ l,?_⟩
  intro q hit
  exact same q (no_slot h.ready l (fun i => Ne.symm (not_node stack (.inl rfl) (size i))) hit)

variable [DecidableEq N]

-- Two redirects touch only the original roots. The constructor write
-- to the new node is covered by the allocation's disjointness.
theorem join_frame {k : ProductEnvelope.Kind} {i j : I} (h : Represents a s)
    (g : Grant a.mem t b 40) (v : Desc) :
    Frame a.nodes a.mem v (joinFresh h.toGood g k i j).mem (pop v) := by
  obtain ⟨_,keep,_⟩ := initialized h.toGood g k
  refine ⟨keep.epoch,fun _ old => ⟨keep.live _ old.1,old.2⟩,?_⟩
  intro z hz q hit away
  let ext := extend h.toGood g k
  let first := attach ext (some (a.lead j)) none
  exact (redirectFrame (s := first.mem) (d := first.nodes) (some (a.lead i)) none q
    (away (a.lead i))).trans ((redirectFrame (s := ext.mem) (d := ext.nodes)
    (some (a.lead j)) none q (away (a.lead j))).trans (keep.frame _ hz.1 q hit))

theorem merge_frame {k : ProductEnvelope.Kind} {i j : I} {last : Buffers}
    (size : Nodes40 a) (h : Represents a s) (g : Grant a.mem t b 40)
    (stack : Stack (pairs node) a.mem v ((i,j)::jobs))
    {events : List (Event I)}
    (steps : Run node label ⟨(joinFresh h.toGood g k i j).mem,Vec.empty,pop v⟩ events last) :
    Frame a.nodes a.mem v (finish last b).mem last.work := by
  have before := join_frame (k := k) (i := i) (j := j) h g v
  have initial := (after_link (label := label) k size h g stack).2
  have keep {z} (old : Outside a.mem v z) :=
    scan_outside initial steps
      ⟨(before.outside _ old).1,not_empty initial.valid (before.outside _ old).1⟩
      (before.outside _ old)
  have age := (keep (z := a.nodes.obj (a.original i))
    ⟨h.ready.live _,not_node stack (.inl rfl) (size _)⟩).2.2.2
  refine ⟨age.trans before.epoch,fun _ old => (keep old).2.1,?_⟩
  intro z old q hit away
  have ap : z.Apart b := Or.symm (g.apart _ old.1)
  have saved := (keep old).2.2.1 q hit
  simp only [finish,publish]
  exact Eq.trans (write_frame ap _ hit) (saved.trans (before.bytes z old q hit away))

#print axioms scan_outside
#print axioms merge_frame
end Pattern.CBind.Arena.Loop
