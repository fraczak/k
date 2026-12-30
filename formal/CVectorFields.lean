/- Connect the two vector buffers to the representative bytes. The
   worklist descriptor is local. KNode.edges occupies bytes [8,24).
   KEdge.target and any padding are outside the comparison semantics. -/
import formal.CWorklist
import formal.CArenaBind

namespace Pattern.CBind.Arena.Vec

variable {I N : Type} {a : Reps I N} {s : Store I}
  {v : Desc} {m : State} {node : Nat → Option I} {label : Nat → Option String}

-- Raw record selected from an input vector. Only an in-bounds index
-- can be used as the source of an append.
def record (m : State) (v : Desc) (i width : Nat) := fun j => m.bytes (v.data.ptr + i*width+j)

theorem source {A : Type} {c : Codec A} {xs : List A} {i : Nat} {x : A}
    (h : Stores c m v xs) (seen : xs[i]? = some x) :
    i < v.n ∧ c.decode (window (record m v i c.width) 0 c.width) = some x := by
  obtain ⟨lt,_⟩ := List.getElem?_eq_some_iff.mp seen
  have bound : i < v.n := h.length.symm ▸ lt
  refine ⟨bound,?_⟩
  rw [← seen,← h.cells i bound]
  apply congrArg c.decode
  funext j
  simp [window,record]

-- Construct the two fields of KPair from the 'to' pointers. Equal
-- labels may reside at different addresses in the two operands.
def targets (x y : Nat → UInt8) :=
  fun i => if i < 8 then x (16+i) else y (8+i)

private theorem same_word {f g : Nat → UInt8} {q r n : Nat}
    (same : ∀ i < n, f (q+i) = g (r+i)) : word f q n = word g r n := by
  induction n generalizing q r with
  | zero => rfl
  | succ n ih =>
    have eq : f q = g r := by simpa using same 0 (by omega)
    rw [word,word,eq,ih (q := q+1) (r := r+1)]
    intro i lt
    rw [show q+1+i = q+(i+1) by omega, show r+1+i = r+(i+1) by omega]
    exact same _ (by omega)

theorem shared_pair {x y : Nat → UInt8} {l : String} {i j : I}
    (lhs : (edges node label).decode (window x 0 24) = some (l,i))
    (rhs : (edges node label).decode (window y 0 24) = some (l,j)) :
    (pairs node).decode (window (targets x y) 0 16) = some (i,j) := by
  have left : word (window (targets x y) 0 16) 0 8 = word (window x 0 24) 16 8 := by
    apply same_word
    intro z lt
    simp [window,targets,lt,show z < 16 by omega,show 16+z < 24 by omega]
  have right : word (window (targets x y) 0 16) 8 8 = word (window y 0 24) 16 8 := by
    apply same_word
    intro z lt
    simp [window,targets,show 8+z < 16 by omega,show 16+z < 24 by omega,
      show ¬ 8+z < 8 by omega,← Nat.add_assoc]
  simp [edges,Option.bind_eq_some] at lhs rhs
  simp [pairs,left,right,Option.bind_eq_some,lhs.2,rhs.2]

-- Store the descriptor fields. Model their final bytes, without
-- requiring any specific order between independent stores.
def publish (m : State) (owner : Block) (v : Desc) :=
  write m owner (fun i =>
    if i < 8 then m.bytes (owner.ptr+i)
    else if i < 16 then byte v.data.ptr (i-8)
    else if i < 20 then byte v.n (i-16)
    else if i < 24 then byte v.cap (i-20)
    else m.bytes (owner.ptr+i))

def Fields (m : State) (owner : Block) (v : Desc) :=
  word m.bytes (owner.ptr+8) 8 = v.data.ptr ∧
  word m.bytes (owner.ptr+16) 4 = v.n ∧ word m.bytes (owner.ptr+20) 4 = v.cap

theorem publish_ok {owner : Block} {xs : Edges I} (valid : Valid m)
    (size : owner.size = 40) (h : Stores (edges node label) m v xs) :
    Fields (publish m owner v) owner v := by
  have small : v.data.ptr < 256^8 := by
    rcases h.allocated with e | live
    · rw [e.2]; decide
    · exact addressable valid live
  have n := h.bound
  have cap := h.small
  refine ⟨word_load small ?_,word_load (by omega) ?_,word_load (by omega) ?_⟩ <;>
    intro i hi <;>
    simp only [publish,write,Nat.add_assoc,Nat.add_sub_cancel_left] <;>
    repeat' first | rw [if_pos (by omega)] | rw [if_neg (by omega)] | congr 1 <;> omega

theorem publish_frame {owner : Block} {q : Nat} (away : q < owner.ptr+8 ∨ owner.ptr+24 ≤ q) :
    (publish m owner v).bytes q = m.bytes q := by
  simp only [publish,write]
  split
  · rw [show owner.ptr + (q-owner.ptr) = q by omega]
    split
    · rfl
    · repeat' rw [if_neg (by omega)]
  · rfl

def Roots (a : Reps I N) (s : Store I) (m : State) :=
  Represents { a with mem := m } s

def Nodes40 (a : Reps I N) := ∀ i, (a.nodes.obj i).size = 40

-- Updates in the two active buffers and in the vector descriptor
-- must preserve the constructor and parent fields of every node.
private theorem protect {t : State} (size : Nodes40 a) (h : Roots a s m)
    (ok : Valid t) (live : ∀ i, a.nodes.obj i ∈ t.blocks)
    (frame : ∀ i q, (a.nodes.obj i).Has q →
      (q < (a.nodes.obj i).ptr + 8 ∨ (a.nodes.obj i).ptr + 24 ≤ q) → t.bytes q = m.bytes q) :
    Roots a s t := by
  have off : a.nodes.off = 24 := h.offset
  refine ⟨⟨⟨ok,live⟩,?_,h.forest,h.offset⟩,h.classes,?_⟩
  · intro i
    refine Eq.trans ?_ (h.encoded i)
    apply word_eq
    intro j lt
    apply frame i _ (a.nodes.has i lt)
    unfold Nodes.slot; omega
  · intro i
    refine Eq.trans ?_ (h.kinds i)
    change word t.bytes (a.nodes.obj (a.lead i)).ptr 4 = _
    apply word_eq
    intro j lt
    have := size (a.lead i)
    apply frame (a.lead i)
    · unfold Block.Has; omega
    · omega

theorem publish_roots (size : Nodes40 a) (h : Roots a s m) (z : N) (v : Desc) :
    Roots a s (publish m (a.nodes.obj z) v) := by
  have valid : Valid m := h.ready.valid
  have live : ∀ i, a.nodes.obj i ∈ m.blocks := h.ready.live
  refine protect size h (write_valid valid (live z) _) live ?_
  intro i q hit away
  by_cases eq : i = z
  · subst i; exact publish_frame away
  · exact write_frame (separate valid (live i) (live z)
      (fun e => eq (a.nodes.injective i z e))) _ hit

theorem push_roots {A : Type} {c : Codec A} {xs : List A} {x : A} {t : State} {w : Desc}
    (size : Nodes40 a) (h : Roots a s m) (old : Stores c m v xs)
    (layout : c.width = 16 ∨ c.width = 24) (step : Push c m v x t w) : Roots a s t := by
  obtain ⟨base,raw,room,value,run⟩ := step.step
  generalize prep : prepare c m v base = result
  obtain ⟨u,z⟩ := result
  obtain ⟨ok,keep,store,sp,_⟩ := prepare_ok h.ready.valid old room prep
  have saved : Roots a s u := keep_reps h ok keep
  simp only [add,prep,Prod.mk.injEq] at run
  obtain ⟨rfl,rfl⟩ := run
  have allocated := live store (Nat.zero_lt_of_lt sp)
  refine protect size saved (put_ok ok store sp value).1 saved.ready.live ?_
  intro i q hit _
  have diff : a.nodes.obj i ≠ z.data := by
    intro eq
    have n := size i
    rw [eq,store.size] at n
    rcases layout with left | right
    · rw [left] at n; omega
    · rw [right] at n; omega
  unfold put
  exact write_frame (separate ok (saved.ready.live i) allocated diff) _ hit

open Work

-- This theorem talks about any interleaving of worklist and row
-- pushes, including the exact prefix retained on a failed merge.
theorem run_roots {b t : Buffers} {events : List (Event I)} {es : Edges I} {jobs : Jobs I}
    (size : Nodes40 a) (h : Roots a s b.mem)
    (valid : Holds node label b es jobs) (steps : Run node label b events t) :
    Roots a s t.mem := by
  induction steps generalizing es jobs with
  | nil => exact h
  | @cons b u v t e rest enq push workEq _ ih =>
    have mid := enqueue_ok valid enq
    have good : Roots a s u.mem := by
      cases eq : e.job with
      | none =>
        rw [eq] at enq
        rw [show u = b from enq]
        exact h
      | some pair =>
        rw [eq] at enq
        exact push_roots size h valid.work (.inl rfl) (show _ ∧ _ from enq).2
    obtain ⟨ok,row,stack,ap⟩ := add_ok mid.valid mid.row mid.work mid.apart push
    exact ih (push_roots size good mid.row (.inr rfl) push)
      (es := es ++ [e.edge]) (jobs := e.job.toList ++ jobs)
      ⟨ok,row,workEq.symm ▸ stack,workEq.symm ▸ ap⟩

theorem write_keeps {A : Type} {c : Codec A} {xs : List A} {raw : Nat → UInt8} {owner : Block}
    (valid : Valid m) (h : Stores c m v xs) (layout : c.width = 16 ∨ c.width = 24)
    (size : owner.size = 40) (used : owner ∈ m.blocks) :
    Stores c (write m owner raw) v xs := by
  refine ⟨h.length,h.bound,h.small,h.size,h.allocated,?_⟩
  intro i hi
  have allocated := live h (by have := h.bound; omega)
  have diff : v.data ≠ owner := by
    intro eq
    rw [← eq,h.size] at size
    rcases layout with left | right
    · rw [left] at size; omega
    · rw [right] at size; omega
  rw [← h.cells i hi]
  apply transfer h i hi
  intro j lt
  exact write_frame (separate valid allocated used diff) _ (by unfold Block.Has; omega)

def finish (t : Buffers) (owner : Block) : Buffers :=
  { t with mem := publish t.mem owner t.row }

-- Model descriptor writes by their final fields. Neither active
-- buffer aliases a node. The worklist descriptor is local.
theorem scan_bytes {b t : Buffers} {events : List (Event I)} {jobs : Jobs I}
    (size : Nodes40 a) (h : Roots a s b.mem) (z : N)
    (valid : Holds node label b [] jobs) (steps : Run node label b events t) :
    let out := finish t (a.nodes.obj z)
    Roots a s out.mem ∧ Fields out.mem (a.nodes.obj z) out.row ∧
    Holds node label out (output events).edges ((output events).more.reverse ++ jobs) := by
  have before := run_roots size h valid steps
  have bufs := Work.run_ok valid steps
  have after := publish_roots size before z t.row
  have owner : a.nodes.obj z ∈ t.mem.blocks := before.ready.live z
  refine ⟨after,publish_ok bufs.valid (size z) bufs.row,
    ⟨after.ready.valid,?_,?_,bufs.apart⟩⟩
  · simp only [finish,publish]
    exact write_keeps bufs.valid bufs.row (.inr rfl) (size z) owner
  · simp only [finish,publish,Stack]
    exact write_keeps bufs.valid bufs.work (.inl rfl) (size z) owner

variable [DecidableEq N] [DecidableEq I]
open ProductEnvelope

-- The pop precedes linking. Existing jobs survive allocation,
-- constructor initialization and both parent writes.
omit [DecidableEq I] in
theorem after_link {t : State} {b : Block} {i j : I} {jobs : Jobs I} (k : Kind)
    (size : Nodes40 a) (h : Represents a s) (grant : Grant a.mem t b 40)
    (work : Stack (pairs node) a.mem v ((i,j)::jobs)) :
    let linked := joinFresh h.toGood grant k i j
    read (pairs node) a.mem v (v.n-1) = some (i,j) ∧
    Holds node label ⟨linked.mem,empty,pop v⟩ [] jobs := by
  obtain ⟨_,top,rest⟩ := pop_ok work
  obtain ⟨initOK,keep,_,_⟩ := initialized h.toGood grant k
  have old := kept rest keep
  let ext := extend h.toGood grant k
  let first := attach ext (some (a.lead j)) none
  have hj : ext.parent (some (a.lead j)) = none := is_root (extend_ok h grant k).1.toGood j
  have v1 := (attach_ok (extend_ok h grant k).1.toGood hj (dst := none) rfl (by simp)).1
  have w1 : Stack (pairs node) first.mem (pop v) jobs := by
    simp only [Stack,first,attach,redirectBytes]
    exact write_keeps initOK old (.inl rfl) (size (a.lead j)) (keep.live _ (h.ready.live _))
  have vx := v1.ready.live (some (a.lead i))
  have w2 : Stack (pairs node) (joinFresh h.toGood grant k i j).mem (pop v) jobs := by
    simp only [Stack,joinFresh,attach,redirectBytes]
    exact write_keeps v1.ready.valid w1 (.inl rfl) (size (a.lead i)) vx
  refine ⟨top,⟨?_,Vec.start _ _,w2,?_⟩⟩
  · simp only [joinFresh,attach,redirectBytes]
    exact write_valid v1.ready.valid vx _
  · intro pos; exact (Nat.lt_irrefl 0 pos).elim

-- The conditional result distinguishes the *original* equation from
-- the tentative store. Even on failure every completed write leaves
-- usable buffers and a valid page chain to discard.
theorem merge_bytes {t : State} {b : Block} {i j : I} {jobs : Jobs I} {k : Kind}
    (size : Nodes40 a) (h : Represents a s) (ne : s.rep i ≠ s.rep j)
    (kind : mix (s.atNode i).kind (s.atNode j).kind = some k)
    (hx : Ordered (labels (s.atNode i).edges)) (hy : Ordered (labels (s.atNode j).edges))
    (grant : Grant a.mem t b 40) (work : Stack (pairs node) a.mem v ((i,j)::jobs))
    {endState : Buffers}
    (steps : Run node label ⟨(joinFresh h.toGood grant k i j).mem,empty,pop v⟩
      (done (s.atNode i) (s.atNode j)) endState) :
    let result := output (done (s.atNode i) (s.atNode j))
    let row : Row I := ⟨k,result.edges⟩
    let pending := result.more.reverse ++ jobs
    let out := finish endState b
    let next := link s i j row
    read (pairs node) a.mem v (v.n-1) = some (i,j) ∧
    Roots (joinFresh h.toGood grant k i j) next out.mem ∧
    Fields out.mem b out.row ∧ Holds node label out row.edges pending ∧
    if success (s.atNode i) (s.atNode j) then
      ∀ {T : Type} (U : Graph T) (f : I → T), Sat s ((i,j)::jobs) U f ↔ Sat next pending U f
    else (reset out.mem).1.Nodup ∧
      ∀ {T : Type} (U : Graph T) (f : I → T), ¬Sat s ((i,j)::jobs) U f := by
  let writes := output (done (s.atNode i) (s.atNode j))
  let row : Row I := ⟨k,writes.edges⟩
  have roots := fresh_ok (row := row) h ne grant
  have fits : Nodes40 (joinFresh h.toGood grant k i j) := by
    rintro (_|z)
    · exact grant.size
    · exact size z
  obtain ⟨top,initial⟩ := after_link (label := label) k size h grant work
  obtain ⟨state,fields,buffers⟩ := scan_bytes (s := link s i j row) (b := ⟨(joinFresh h.toGood grant k i j).mem,empty,pop v⟩) fits roots none initial steps
  have merged := result _ _ kind hx hy
  refine ⟨top,state,fields,buffers,?_⟩
  split
  · rename_i ok
    rw [if_pos ok] at merged
    exact fun _ _ => advance merged
  · rename_i no
    rw [if_neg no] at merged
    exact ⟨(reset_ok buffers.valid).2.1,fun _ _ => conflict merged⟩

#print axioms after_link
#print axioms merge_bytes
#print axioms source
#print axioms shared_pair
#print axioms publish_ok
#print axioms run_roots
#print axioms scan_bytes
end Pattern.CBind.Arena.Vec
