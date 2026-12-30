/- Loop invariant for native unification. An edge and a pending pair
   name original nodes, not their current roots. Different KLabel
   objects can have the same spelling. Neither map changes on a link. -/
import formal.CBindFrame

namespace Pattern.CBind.Arena.Loop
open Vec Work ProductEnvelope

structure Context (I : Type) where
  node : Nat → Option I
  label : Nat → Option String
  epoch : Nat

variable {I N M : Type} {env : Context I} {a : Reps I N} {s : Store I}
  {m t : State} {v w : Desc} {b : Block} {jobs : Jobs I} {d : Nodes N}

def Fixed (d : Nodes N) (m : State) (v : Desc) (b : Block) :=
  Outside m v b ∧ ∀ j, b ≠ d.obj j

-- The raw wire slice is never compared by k_bind. Its decoded array
-- lies in a second block unless the label is empty.
def Spells (d : Nodes N) (m : State) (v : Desc) (q : Nat) (l : String) :=
  ∃ head : Block, Fixed d m v head ∧ head.ptr = q ∧ head.size = 40 ∧
    word m.bytes (q+32) 4 = l.toList.length ∧
    (l.toList ≠ [] → ∃ chars : Block, Fixed d m v chars ∧
      word m.bytes (q+24) 8 = chars.ptr ∧ l.toList.length * 4 ≤ chars.size ∧
      ∀ i c, l.toList[i]? = some c → word m.bytes (chars.ptr+i*4) 4 = c.toNat)

def Addressed (env : Context I) (a : Reps I N) (v : Desc) :=
  a.mem.epoch = env.epoch ∧
  (∀ q i, env.node q = some i ↔ q = (a.nodes.obj (a.original i)).ptr) ∧
  (∀ q l, env.label q = some l → Spells a.nodes a.mem v q l)

def RowAt (env : Context I) (m : State) (v : Desc) (owner : Block) (row : Row I) :=
  ∃ z, Fields m owner z ∧ Stores (edges env.node env.label) m z row.edges ∧
    (0 < z.cap → z.data ≠ v.data)

def Normal (r : Row I) := Ordered (labels r.edges) ∧ (r.kind = .any → r.edges = [])

structure Inv (env : Context I) (a : Reps I N) (v : Desc) (s : Store I) (jobs : Jobs I) : Prop where
  reps : Represents a s
  sizes : Nodes40 a
  addresses : Addressed env a v
  rows : ∀ i, RowAt env a.mem v (a.nodes.obj (a.lead i)) (s.atNode i)
  normal : ∀ i, Normal (s.atNode i)
  stack : Stack (pairs env.node) a.mem v jobs

-- A new node may reuse neither the address of a label nor that of
-- its scalar vector. Existing nodes occupy exactly their old blocks.
def Extension (d : Nodes N) (m : State) (v : Desc) (e : Nodes M) :=
  ∀ b, Fixed d m v b → ∀ j, b ≠ e.obj j

theorem fixed_word (r : Ready m d) (fr : Frame d m v t w) (old : Fixed d m v b)
    {q n : Nat} (lo : b.ptr ≤ q) (hi : q+n ≤ b.ptr+b.size) :
    word t.bytes q n = word m.bytes q n := by
  apply word_eq
  intro j lt
  have hit : b.Has (q+j) := by unfold Block.Has; omega
  exact fr.bytes _ old.1 _ hit (no_slot r old.1.1 old.2 hit)

theorem spells_kept {e : Nodes M} {q l} (r : Ready m d) (fr : Frame d m v t w)
    (ex : Extension d m v e) (old : Spells d m v q l) : Spells e t w q l := by
  obtain ⟨head,hd,ptr,size,n,raw⟩ := old
  refine ⟨head,⟨fr.outside _ hd.1,ex _ hd⟩,ptr,size,?_,?_⟩
  · rw [fixed_word r fr hd (by omega) (by omega),n]
  intro ne
  obtain ⟨cs,chars,data,room,values⟩ := raw ne
  refine ⟨cs,⟨fr.outside _ chars.1,ex _ chars⟩,?_,room,?_⟩
  · rw [fixed_word r fr hd (by omega) (by omega),data]
  intro i c found
  have lt := (List.getElem?_eq_some_iff.mp found).choose
  exact (fixed_word r fr chars (by omega) (by omega)).trans (values i c found)

variable {p : Reps I M} {i j : I}

theorem addresses_kept (h : Inv env a v s jobs) (fr : Frame a.nodes a.mem v p.mem w)
    (ex : Extension a.nodes a.mem v p.nodes)
    (orig : ∀ x, p.nodes.obj (p.original x) = a.nodes.obj (a.original x)) :
    Addressed env p w := by
  refine ⟨fr.epoch.trans h.addresses.1,?_,?_⟩
  · intro q x; rw [orig,h.addresses.2.1]
  exact fun q l ok => spells_kept h.reps.ready fr ex (h.addresses.2.2 q l ok)

theorem row_kept (h : Inv env a v s jobs) (fr : Frame a.nodes a.mem v t w) (i : I) :
    RowAt env t w (a.nodes.obj (a.lead i)) (s.atNode i) := by
  obtain ⟨z,fields,store,disjoint⟩ := h.rows i
  obtain ⟨kept,apart⟩ := fr.vector h.reps.ready h.sizes store (.inr rfl) disjoint
  let owner := a.nodes.obj (a.lead i)
  have size : owner.size = 40 := h.sizes _
  have outside : Outside a.mem v owner :=
    ⟨h.reps.ready.live _,not_node h.stack (.inl rfl) size⟩
  have part (off width : Nat) (lt : off + width ≤ 24) :
      word t.bytes (owner.ptr+off) width = word a.mem.bytes (owner.ptr+off) width := by
    apply word_eq
    intro k hk
    have hit : owner.Has (owner.ptr+off+k) := by unfold Block.Has; omega
    exact fr.bytes _ outside _ hit (prefix_safe h.reps.ready h.reps.offset (a.lead i)
      hit (by change owner.ptr+off+k < owner.ptr+24; omega))
  refine ⟨z,?_,kept,apart⟩
  exact ⟨(part 8 8 (by decide)).trans fields.1,(part 16 4 (by decide)).trans fields.2.1,
    (part 20 4 (by decide)).trans fields.2.2⟩

-- Searching leaves every descriptor, label and job unchanged.
theorem parents (h : Inv env a v s jobs) {par : N → Option N}
    (rep : Represents {a with mem := t, parent := par} s)
    (same : ByteFrame a.mem t a.nodes) (blocks : t.blocks = a.mem.blocks)
    (epoch : t.epoch = a.mem.epoch) : Inv env {a with mem := t, parent := par} v s jobs := by
  have fr := Frame.parent same blocks epoch v
  refine ⟨rep,h.sizes,?_,row_kept (a := a) h fr,h.normal,stack_parent h.reps h.sizes h.stack same blocks⟩
  exact addresses_kept (p := {a with mem := t, parent := par}) h fr (fun _ hb => hb.2) (fun _ => rfl)

variable [DecidableEq N]

def Lookup (a : Reps I N) (i : I) (t : State) :=
  ByteFrame a.mem t a.nodes ∧ t.pages = a.mem.pages ∧ t.blocks = a.mem.blocks ∧
  t.epoch = a.mem.epoch ∧ ∃ fuel, Memory.run Memory.halving a.nodes.off fuel (slots a.mem a.nodes)
    (a.nodes.obj (a.original i)).ptr = some ((a.nodes.obj (a.lead i)).ptr,slots t a.nodes)

theorem find_inv (h : Inv env a v s jobs) (i : I) :
    ∃ t par, Lookup a i t ∧ Inv env {a with mem := t, parent := par} v s jobs := by
  obtain ⟨rank,f⟩ := h.reps.forest
  obtain ⟨t,par,run,r,e,inv,frame,pages,blocks,epoch⟩ :=
    find_bytes f h.reps.ready h.reps.encoded (a.original i) _ (Nat.lt_succ_self _)
  refine ⟨t,par,⟨frame,pages,blocks,epoch,_,run⟩,parents h ⟨⟨r,e,⟨rank,inv⟩,h.reps.offset⟩,h.reps.classes,?_⟩
    frame blocks epoch⟩
  intro j
  rw [← h.reps.kinds j]
  exact word_eq (fun k lt => frame _ (fun z => away_kind h.reps.toGood (a.lead j) z lt))

variable [DecidableEq I]

-- Old classes outside this equation keep their entire row. For the
-- joined class it suffices to check the row of one of the two roots.
omit [DecidableEq N] in
theorem linked (h : Inv env a v s jobs) {row : Row I} {pending : Jobs I}
    (rep : Represents p (link s i j row)) (size : Nodes40 p)
    (fr : Frame a.nodes a.mem v p.mem w) (ex : Extension a.nodes a.mem v p.nodes)
    (orig : ∀ x, p.nodes.obj (p.original x) = a.nodes.obj (a.original x))
    (rest : ∀ x, ¬ member s i j x → p.nodes.obj (p.lead x) = a.nodes.obj (a.lead x))
    (updated : RowAt env p.mem w (p.nodes.obj (p.lead i)) row)
    (normal : Normal row) (stack : Stack (pairs env.node) p.mem w pending) :
    Inv env p w (link s i j row) pending := by
  refine ⟨rep,size,addresses_kept h fr ex orig,?_,?_,stack⟩
  · intro x
    rw [link_node]
    split
    · rename_i hit
      have eq : p.lead x = p.lead i := by
        rw [rep.classes]
        rcases hit with e|e <;> simp [link,e]
      rw [eq]; exact updated
    · rename_i miss
      rw [rest x miss]; exact row_kept h fr x
  · intro x; rw [link_node]; split
    · exact normal
    · exact h.normal x

theorem direct_inv (h : Inv env a v s ((i,j)::jobs)) (ne : s.rep i ≠ s.rep j)
    {src dst : I} (dir : (src = i ∧ dst = j) ∨ (src = j ∧ dst = i)) :
    Inv env (attach a (a.lead src) (a.lead dst)) (pop v)
      (link s i j (s.atNode dst)) jobs := by
  let next := attach a (a.lead src) (a.lead dst)
  have frame : ByteFrame a.mem next.mem a.nodes :=
    fun q far => redirectFrame _ _ q (far (a.lead src))
  have fr : Frame a.nodes a.mem v next.mem (pop v) :=
    ⟨rfl,fun _ hz => hz,fun _ _ q _ => frame q⟩
  have stack := stack_parent h.reps h.sizes h.stack frame rfl
  refine linked (p := next) h (direct h.reps ne dir rfl) h.sizes fr
    (fun _ hb => hb.2) (fun _ => rfl) ?_ ?_ (h.normal dst) (pop_ok stack).2.2
  · intro x miss
    have diff : a.lead x ≠ a.lead src := by
      intro eq
      have e := (h.reps.classes x src).mp eq
      apply miss
      rcases dir with ⟨rfl,rfl⟩ | ⟨rfl,rfl⟩
      · exact .inl e
      · exact .inr e
    change a.nodes.obj (if a.lead x = a.lead src then a.lead dst else a.lead x) = _
    rw [if_neg diff]
  · have eq : next.lead i = a.lead dst := by
      change (if a.lead i = a.lead src then a.lead dst else a.lead i) = _
      rcases dir with ⟨rfl,rfl⟩ | ⟨rfl,rfl⟩ <;> simp
    rw [eq]; exact row_kept h fr dst

def posted (a : Reps I N) (t : Buffers) (b : Block) : Reps I N :=
  { a with mem := (finish t b).mem }

theorem fresh_inv {k : Kind} {last : Buffers} (h : Inv env a v s ((i,j)::jobs))
    (ne : s.rep i ≠ s.rep j)
    (kind : mix (s.atNode i).kind (s.atNode j).kind = some k) (nonvar : k ≠ .any)
    (grant : Grant a.mem t b 40)
    (steps : Run env.node env.label
      ⟨(joinFresh h.reps.toGood grant k i j).mem,Vec.empty,pop v⟩
      (done (s.atNode i) (s.atNode j)) last)
    (yes : success (s.atNode i) (s.atNode j) = true) :
    let writes := output (done (s.atNode i) (s.atNode j))
    Inv env (posted (joinFresh h.reps.toGood grant k i j) last b) last.work
      (link s i j ⟨k,writes.edges⟩) (writes.more.reverse ++ jobs) := by
  let next := posted (joinFresh h.reps.toGood grant k i j) last b
  obtain ⟨_,rep,fields,bufs,_⟩ := merge_bytes h.sizes h.reps ne kind
    (h.normal i).1 (h.normal j).1 grant h.stack steps
  have fr := merge_frame h.sizes h.reps grant h.stack steps
  have merged := result _ _ kind (h.normal i).1 (h.normal j).1
  rw [if_pos yes] at merged
  refine linked (p := next) h rep ?_ fr ?_ (fun _ => rfl) ?_ ?_
    ⟨merge_ordered (h.normal i).1 (h.normal j).1 merged,fun eq => (nonvar eq).elim⟩ bufs.work
  · rintro (_|x)
    · exact grant.size
    · exact h.sizes x
  · intro z frozen
    rintro (_|x)
    · change z ≠ b
      intro eq
      have ap := grant.apart _ frozen.1.1
      rw [eq] at ap
      have sz := grant.size
      unfold Block.Apart at ap; omega
    · exact frozen.2 x
  · intro x miss
    have l : a.lead x ≠ a.lead i := fun e => miss (.inl ((h.reps.classes _ _).mp e))
    have r : a.lead x ≠ a.lead j := fun e => miss (.inr ((h.reps.classes _ _).mp e))
    have eq : next.lead x = some (a.lead x) := by
      change (if (if some (a.lead x) = some (a.lead j) then none else some (a.lead x)) =
        some (a.lead i) then none else
        if some (a.lead x) = some (a.lead j) then none else some (a.lead x)) = _
      simp [l,r]
    rw [eq]; rfl
  · have eq : next.lead i = none := by
      change (if (if some (a.lead i) = some (a.lead j) then none else some (a.lead i)) =
        some (a.lead i) then none else
        if some (a.lead i) = some (a.lead j) then none else some (a.lead i)) = _
      by_cases e : a.lead i = a.lead j <;> simp [e]
    rw [eq]
    refine ⟨last.row,fields,bufs.row,?_⟩
    intro pos
    by_cases full : 0 < last.work.cap
    · exact bufs.apart pos full
    intro alias
    have sz := bufs.row.size
    have ws := bufs.work.size
    change last.row.data = last.work.data at alias
    change last.row.data.size = last.row.cap * 24 at sz
    change last.work.data.size = last.work.cap * 16 at ws
    rw [alias,ws] at sz; omega

#print axioms find_inv
#print axioms direct_inv
#print axioms fresh_inv
end Pattern.CBind.Arena.Loop
