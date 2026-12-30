/- Join the parser's two passes to the memory precondition of k_bind.
   The read primitives supply constructors, scalar sequences and target
   ordinals. Resolving an ordinal outside its own table fails. -/
import formal.CParseFix

namespace Pattern.CBind.Arena.Parse
open Loop Vec

variable {I L H : Type} {p : Input I L H} {m t : State} {b : Block}
  {done : List (I × Nat)} {groups : List H}

theorem Through.owner (s : Through p m t done) (h : First p m)
    {emit} (own : Owner m b emit) : Owner t b emit := by
  have frozen : Frozen p b := fun i _ => not_node (h.rows i).ok.2 (.inr rfl) own.size
  obtain ⟨liveB,z,w,g,same⟩ := own
  exact ⟨s.blocks.symm ▸ liveB,z,w,g,
    fun q hit => (s.frame b liveB frozen q hit).trans (same q hit)⟩

theorem Through.spells (s : Through p m t done) (h : First p m) (l : L) :
    Spells h.layout t Vec.empty (p.head l).ptr (p.name l) := by
  have head := s.owner h (h.label l)
  have text := (h.text l).ok.2
  have after := vector_kept (t := t) h.valid text (fun pos =>
    ⟨s.blocks.symm ▸ live text pos,s.frame _ (live text pos) (fun i => h.charsApart l i pos)⟩)
  obtain ⟨ptr,len⟩ := label_fields s.valid head after
  have size : (p.chars l).n = (p.name l).toList.length := by simpa using text.length
  refine ⟨p.head l,⟨⟨head.1,not_empty s.valid head.1⟩,h.distinct l⟩,rfl,head.size,len.trans size,?_⟩
  intro nonempty
  have cap := after.bound
  have pos : 0 < (p.chars l).cap := by
    have := List.length_pos_iff.mpr nonempty
    omega
  have liveC := live after pos
  refine ⟨(p.chars l).data,⟨⟨liveC,not_empty s.valid liveC⟩,fun i => h.charsNode l i pos⟩,ptr,?_,?_⟩
  · rw [after.size,← size]
    exact Nat.mul_le_mul_right 4 cap
  intro j c seen
  exact (single after (i := j) (by rw [List.getElem?_map,seen]; rfl)).2

theorem Through.vector (s : Through p m t done) (h : First p m)
    (full : ∀ i j, active p i j → (i,j) ∈ done) (i : I) :
    RowAt (context p m) t Vec.empty (p.node i) (p.rows i) := by
  have old := (h.rows i).ok.2
  have shape := s.owner h (h.node i)
  obtain ⟨_,_,descriptor⟩ := node_fields h.valid (h.node i) old
  have field : Fields t (p.node i) (p.row i) := by
    have keep := s.frame _ (h.node i).1
      (fun k _ => not_node (h.rows k).ok.2 (.inr rfl) shape.size)
    have size := shape.size
    exact ⟨(same_word keep (by omega)).trans descriptor.1,
      (same_word keep (by omega)).trans descriptor.2.1,
      (same_word keep (by omega)).trans descriptor.2.2⟩
  refine ⟨p.row i,field,⟨?_,old.bound,old.small,old.size,?_,?_⟩,
    fun pos => not_empty h.valid (live old pos)⟩
  · simp [Input.rows,h.count]
  · rw [s.blocks]; exact old.allocated
  intro j lt
  have seen := List.getElem?_eq_getElem (show j < (p.refs i).length by rw [← h.count]; exact lt)
  obtain ⟨label,_⟩ := s.edge h seen
  have toAddr := (s.filled i j _ (full i j lt) seen).2
  have lab (l : L) : (context p m).label (p.head l).ptr = some (p.name l) := by
    simp only [context,(h.labelAt _ l).mpr rfl]; rfl
  have nd (x : I) : (context p m).node (p.node x).ptr = some x := (h.nodeAt _ _).mpr rfl
  unfold slot at label toAddr
  simp only [Vec.read,edges,part (by decide : 16+8 ≤ 24),part (by decide : 0+8 ≤ 24),
    Nat.add_zero,label,toAddr,lab,nd,Input.rows,List.getElem?_map,seen]
  rfl

theorem decoded (s : Through p m t done) (h : First p m)
    (full : ∀ i j, active p i j → (i,j) ∈ done) :
    Decoded (context p m) t h.layout p.rows := by
  have fields (i : I) := node_fields h.valid (h.node i) (h.rows i).ok.2
  have keep (i : I) := s.frame _ (h.node i).1
    (fun k _ => not_node (h.rows k).ok.2 (.inr rfl) (h.node i).size)
  refine ⟨⟨s.valid,fun i => s.blocks.symm ▸ (h.node i).1⟩,rfl,fun i => (h.node i).size,
    ?_,?_,⟨s.epoch,h.nodeAt,?_⟩,s.vector h full,h.normal⟩
  · intro i
    exact (same_word (off := 24) (len := 8) (keep i) (by rw [(h.node i).size]; decide)).trans
      (fields i).2.1
  · intro i
    have w := same_word (off := 0) (len := 4) (keep i) (by rw [(h.node i).size]; decide)
    rw [Nat.add_zero] at w
    exact w.trans (fields i).1
  intro q name eq
  obtain ⟨l,hit,rfl⟩ := Option.map_eq_some.mp (show p.name <$> inverse p.head q = some name from eq)
  rw [(h.labelAt _ _).mp hit]
  exact s.spells h l

theorem root (h : First p m) (s : Through p m t done) (g : H) :
    ∃ i, (p.table g)[0]? = some i ∧
      word t.bytes (p.index g).data.ptr 8 = (p.node i).ptr ∧ p.group i = g := by
  have hit := List.getElem?_eq_getElem (List.length_pos_iff.mpr (h.present g))
  exact ⟨_,hit,by simpa using s.lookup h hit,h.localIds _ _ (List.mem_iff_getElem?.mpr ⟨0,hit⟩)⟩

-- The pass itself supplies a finite enumeration, including any
-- original nodes unreachable from the two selected roots.
def First.enumerate (h : First p m) (all : ∀ g, g ∈ groups) : Enumeration (graph p.rows) where
  nodes := groups.flatMap p.table
  allNodes i := List.mem_flatMap.mpr ⟨_,all _,List.mem_iff_getElem?.mpr ⟨_,h.number i⟩⟩
  keys i := labels (p.rows i).edges
  labels _ _ := Iff.rfl

theorem parse (h : First p m) (all : ∀ g, g ∈ groups) :
    match run p (order p groups) m with
    | none => Bad p (order p groups)
    | some last => Decoded (context p m) last h.layout p.rows ∧
        ∀ g, ∃ i, (p.table g)[0]? = some i ∧
          word last.bytes (p.index g).data.ptr 8 = (p.node i).ptr ∧ p.group i = g := by
  have ok := pass h (beginPass h) (order p groups) (by
    rintro ⟨i,j⟩ mem; exact (sites h all).mp mem)
  split at ok <;> rename_i result <;> rw [result]
  · exact ok
  exact ⟨decoded ok h (fun i j a => by simpa using (sites h all).mpr a),root h ok⟩

-- The fallback in Input.target is unreachable on a successful pass.
-- This also gives the converse to the Bad witness on failure.
def InRange (p : Input I L H) :=
  ∀ i e, e ∈ p.refs i → e.2 < (p.table (p.group i)).length

theorem resolves (h : First p m) (all : ∀ g, g ∈ groups) :
    (∃ t, run p (order p groups) m = some t) ↔ InRange p := by
  constructor
  · rintro ⟨last,result⟩ i e mem
    obtain ⟨j,seen⟩ := List.mem_iff_getElem?.mp mem
    have act : active p i j := by
      unfold active; rw [h.count]; exact (List.getElem?_eq_some_iff.mp seen).choose
    have ok := pass h (beginPass h) (order p groups) (by
      rintro ⟨x,y⟩ cell; exact (sites h all).mp cell)
    rw [result] at ok
    have filled := ok.filled i j e (by simpa using (sites h all).mpr act) seen
    rw [← h.length]; exact filled.1
  intro bounds
  cases result : run p (order p groups) m with
  | some last => exact ⟨last,rfl⟩
  | none =>
    have bad := parse h all
    rw [result] at bad
    obtain ⟨i,j,e,_,seen,ge⟩ := bad
    exact (Nat.not_lt.mpr ge (bounds i e (List.mem_iff_getElem?.mpr ⟨j,seen⟩))).elim

theorem local_target (h : First p m) (all : ∀ g, g ∈ groups)
    (success : run p (order p groups) m = some t)
    (i : I) (e : L × Nat) (mem : e ∈ p.refs i) :
    (p.table (p.group i))[e.2]? = some (p.target i e.2) ∧
    p.group (p.target i e.2) = p.group i := by
  have lt := (resolves h all).mp ⟨t,success⟩ i e mem
  refine ⟨by simp [Input.target,List.getElem?_eq_getElem lt],?_⟩
  exact (h.lookup (i := i) (n := e.2) (by rw [h.length]; exact lt)).2

theorem bind [DecidableEq I] (input : ReadOK p) (events : History _ m (inventory p))
    (all : ∀ g, g ∈ groups)
    (success : run p (order p groups) m = some t) (x y : I) :
    ∃ limit, ∀ n ≥ limit,
      let r := CBind.run n (CBind.start p.rows) [(x,y)]
      Answer (context p m) p.rows [(x,y)] r ∧
      ∀ base, Room (pairs (context p m).node) t Vec.empty base →
        let init := add (pairs (context p m).node) t Vec.empty base (arguments (first input events).layout x y)
        Checks (context p m) r n (Loop.initial init.1 (first input events).layout) init.2 (CBind.start p.rows) [(x,y)] := by
  have h := first input events
  have ok := parse h all
  rw [success] at ok
  exact Loop.bind ok.1 (h.enumerate all) x y

#print axioms resolves
#print axioms local_target
#print axioms decoded
#print axioms parse
#print axioms bind
end Pattern.CBind.Arena.Parse
