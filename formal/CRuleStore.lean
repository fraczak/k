/- Scalar writes in the visitor builder. Each store has a live owner.
   Offsets are native offsets in that allocation. -/
import formal.CRuleLinks

namespace Pattern.CBind.Arena.Frames.Store
open Image Vec

variable {p m t z : State} {q n a x y b off j : Nat} {owner : Block}

def patch (m : State) (q n x : Nat) : State :=
  { m with bytes := fun r => if q ≤ r ∧ r < q+n then byte x (r-q) else m.bytes r }

theorem written : Bytes (patch m q n x) q n x := by
  intro k lt
  simp [patch,lt,Nat.add_sub_cancel_left]

theorem away {r : Nat} (diff : r < q ∨ q+n ≤ r) :
    (patch m q n x).bytes r = m.bytes r := if_neg (by omega)

theorem unchanged (old : Bytes m a b y) (diff : a+b ≤ q ∨ q+n ≤ a) :
    Bytes (patch m q n x) a b y :=
  fun k lt => (away (by omega)).trans (old k lt)

theorem transport (same : Loop.Same m t owner) (lo : owner.ptr ≤ q)
    (hi : q+n ≤ owner.ptr+owner.size) (old : Bytes m q n x) : Bytes t q n x :=
  fun k lt => (same _ (by unfold Block.Has; omega)).trans (old k lt)

theorem zero_bytes {size : Nat} (g : Grant m z ⟨a,size⟩ size) (fit : off+n ≤ size) :
    Bytes z (a+off) n 0 := by
  intro k lt
  have h : byte 0 k = 0 := by clear lt; induction k <;> simp_all [byte]
  rw [Nat.add_assoc,h]
  exact g.zero _ (by omega)

-- A field write preserves the page cursor, the live allocation list,
-- the zeroed part of every page and every other allocation.
structure Local (m t : State) (owner : Block) : Prop where
  valid : Valid t
  epoch : t.epoch = m.epoch
  live : t.blocks = m.blocks
  rest : ∀ u ∈ m.blocks, u ≠ owner → Loop.Same m t u

theorem Local.trans (s : Local m t owner) (r : Local t z owner) : Local m z owner :=
  ⟨r.valid,r.epoch.trans s.epoch,r.live.trans s.live,fun u h ne i hit =>
    (r.rest u (s.live.symm ▸ h) ne i hit).trans (s.rest u h ne i hit)⟩

theorem patch_ok (ok : Valid m) (live : owner ∈ m.blocks)
    (lo : owner.ptr ≤ q) (hi : q+n ≤ owner.ptr+owner.size) :
    Local m (patch m q n x) owner := by
  refine ⟨⟨ok.well,ok.pages,ok.owned,ok.blocks,?_⟩,rfl,rfl,?_⟩
  · intro page hp i le lt
    have no := outside ok hp live i le lt
    unfold Block.Has at no
    exact (away (by omega)).trans (ok.zero page hp i le lt)
  intro u hu ne i hit
  have sep := separate ok hu live ne
  unfold Block.Apart at sep
  unfold Block.Has at hit
  exact away (by omega)

structure Rule (p m : State) (a x count arms next : Nat) : Prop where
  grant : ∃ before z, Preserves p before ∧ Grant before z ⟨a,56⟩ 56 ∧
    ∀ k < 8, m.bytes (a+28+k) = z.bytes (a+28+k)
  live : (⟨a,56⟩ : Block) ∈ m.blocks
  mode : Bytes m a 4 0
  source : Bytes m (a+8) 8 x
  second : Bytes m (a+16) 8 0
  countAt : Bytes m (a+24) 4 count
  limit : count < 256^4
  armsAt : Bytes m (a+40) 8 arms
  link : Bytes m (a+48) 8 next

variable {count arms next : Nat}

theorem Rule.keep (h : Rule p m a x count arms next)
    (live : (⟨a,56⟩ : Block) ∈ t.blocks) (same : Loop.Same m t ⟨a,56⟩) :
    Rule p t a x count arms next := by
  obtain ⟨before,s,old,g,cold⟩ := h.grant
  refine ⟨⟨before,s,old,g,fun k lt =>
    (same _ (by unfold Block.Has; dsimp; omega)).trans (cold k lt)⟩,live,
    transport same ?_ ?_ h.mode,transport same ?_ ?_ h.source,
    transport same ?_ ?_ h.second,transport same ?_ ?_ h.countAt,h.limit,
    transport same ?_ ?_ h.armsAt,transport same ?_ ?_ h.link⟩ <;> dsimp <;> omega

-- K_VISIT is zero, y is null, and all unspecified members are zero.
-- Only x and next change the representation of the fresh block.
def startRule (z : State) (a x next : Nat) :=
  patch (patch z (a+8) 8 x) (a+48) 8 next

theorem startRule_ok (old : Preserves p m) (g : Grant m z ⟨a,56⟩ 56) :
    Local z (startRule z a x next) ⟨a,56⟩ ∧ Rule p (startRule z a x next) a x 0 0 next := by
  have fst : Local z (patch z (a+8) 8 x) ⟨a,56⟩ :=
    patch_ok g.valid g.live (by dsimp; omega) (by dsimp; omega)
  have snd : Local (patch z (a+8) 8 x) (startRule z a x next) ⟨a,56⟩ :=
    patch_ok fst.valid g.live (by dsimp; omega) (by dsimp; omega)
  have mode : Bytes z a 4 0 := zero_bytes (off := 0) g (by decide)
  refine ⟨fst.trans snd,⟨⟨m,z,old,g,fun k lt =>
    (away (by omega)).trans (away (by omega))⟩,g.live,
    unchanged (unchanged mode ?_) ?_,unchanged written ?_,
    unchanged (unchanged (zero_bytes g ?_) ?_) ?_,
    unchanged (unchanged (zero_bytes g ?_) ?_) ?_,by decide,
    unchanged (unchanged (zero_bytes g ?_) ?_) ?_,written⟩⟩ <;> omega

theorem Rule.relink (r : Rule p m a x count arms next) :
    Rule p (patch m (a+48) 8 y) a x count arms y := by
  obtain ⟨before,s,old,g,cold⟩ := r.grant
  exact ⟨⟨before,s,old,g,fun k lt => (away (by omega)).trans (cold k lt)⟩,r.live,
    unchanged r.mode (by omega),unchanged r.source (by omega),unchanged r.second (by omega),
    unchanged r.countAt (by omega),r.limit,unchanged r.armsAt (by omega),written⟩

theorem Rule.setCount (r : Rule p m a x count arms next) (small : n < 256^4) :
    Rule p (patch m (a+24) 4 n) a x n arms next := by
  obtain ⟨before,s,old,g,cold⟩ := r.grant
  exact ⟨⟨before,s,old,g,fun k lt => (away (by omega)).trans (cold k lt)⟩,r.live,
    unchanged r.mode (by omega),unchanged r.source (by omega),unchanged r.second (by omega),
    written,small,unchanged r.armsAt (by omega),unchanged r.link (by omega)⟩

theorem Rule.setArms (r : Rule p m a x count arms next) :
    Rule p (patch m (a+40) 8 y) a x count y next := by
  obtain ⟨before,s,old,g,cold⟩ := r.grant
  exact ⟨⟨before,s,old,g,fun k lt => (away (by omega)).trans (cold k lt)⟩,r.live,
    unchanged r.mode (by omega),unchanged r.source (by omega),unchanged r.second (by omega),
    unchanged r.countAt (by omega),r.limit,written,unchanged r.link (by omega)⟩

-- The descriptor stores are grouped between observations of KWord.
def publish (m : State) (q : Nat) (v : Desc) :=
  patch (patch (patch m (q+12) 4 v.cap) q 8 v.data.ptr) (q+8) 4 v.n

def Fields (m : State) (q : Nat) (v : Desc) :=
  Bytes m q 8 v.data.ptr ∧ Bytes m (q+8) 4 v.n ∧ Bytes m (q+12) 4 v.cap

theorem publish_ok {v : Desc} (ok : Valid m) (live : owner ∈ m.blocks)
    (lo : owner.ptr ≤ q) (hi : q+16 ≤ owner.ptr+owner.size) :
    Local m (publish m q v) owner ∧ Fields (publish m q v) q v := by
  have c : Local m (patch m (q+12) 4 v.cap) owner := patch_ok ok live (by omega) (by omega)
  have d : Local _ (patch (patch m (q+12) 4 v.cap) q 8 v.data.ptr) owner :=
    patch_ok c.valid live lo (by omega)
  exact ⟨(c.trans d).trans (patch_ok d.valid live (by omega) (by omega)),
    unchanged written (by omega),written,unchanged (unchanged written (by omega)) (by omega)⟩

theorem Fields.other {v w : Desc} (h : Fields m q v) (ne : q+16 ≤ a ∨ a+16 ≤ q) :
    Fields (publish m a w) q v :=
  ⟨unchanged (unchanged (unchanged h.1 (by omega)) (by omega)) (by omega),
   unchanged (unchanged (unchanged h.2.1 (by omega)) (by omega)) (by omega),
   unchanged (unchanged (unchanged h.2.2 (by omega)) (by omega)) (by omega)⟩

#print axioms startRule_ok
#print axioms publish_ok
end Pattern.CBind.Arena.Frames.Store
