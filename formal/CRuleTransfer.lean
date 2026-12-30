/- A concrete replay need only record the allocator's initial page list.
   The occupied suffix can contain arbitrary parser objects. Each edit
   transports to the other heap with the same owner and logical result. -/
import formal.CRuleReplay

namespace Pattern.CBind.Arena.Frames.Store
open Image Vec Intern Visit
open ProductEnvelope (WireFits)
open FactorHandles (Bits)

variable {p q m u t : State} {ptr : Nat → Nat}
  {n base : Nat} {c : Codec Nat} {v : Desc} {a b : Piece}

theorem alloc_pages (same : m.pages = u.pages) (n base : Nat) :
    (alloc m n base).1.pages = (alloc u n base).1.pages ∧
    (alloc m n base).2 = (alloc u n base).2 := by
  unfold alloc
  rw [same]
  cases u.pages with
  | nil => simp [refill,carve,same]
  | cons page tail => dsimp only; split <;> simp [refill,carve,same]

theorem supply_pages (same : m.pages = u.pages) (av : Supply m n base) : Supply u n base := by
  intro need
  have ok := av (fun page tail eq => need page tail (same.symm.trans eq))
  exact ⟨ok.nonzero,ok.aligned,ok.addressable,fun r hr => ok.separate r (same.symm ▸ hr)⟩

theorem New.transfer {addr : Nat} (s : New m t addr n) (same : m.pages = u.pages) :
    ∃ z, New u z addr n ∧ t.pages = z.pages := by
  obtain ⟨pos,small,b,av,step⟩ := s
  obtain ⟨pages,block⟩ := alloc_pages same n b
  rw [step] at pages block
  exact ⟨_,⟨pos,small,b,supply_pages same av,Prod.ext rfl block.symm⟩,pages⟩

theorem add_pages (same : m.pages = u.pages) (room : Room c m v base) (raw : Nat → UInt8) :
    Room c u v base ∧ (add c m v base raw).1.pages = (add c u v base raw).1.pages ∧
    (add c m v base raw).2 = (add c u v base raw).2 := by
  refine ⟨fun eq => ⟨(room eq).1,supply_pages same (room eq).2⟩,?_⟩
  obtain ⟨pages,block⟩ := alloc_pages same (nextCap v.cap*c.width) base
  by_cases full : v.n = v.cap
  · by_cases zero : v.cap = 0
    · simp only [add,Vec.prepare,if_pos full,put,write,bump,if_pos zero,block,pages,and_self]
    · simp only [add,Vec.prepare,if_pos full,put,copy,write,bump,if_neg zero,block,pages,and_self]
  · simp [add,Vec.prepare,full,put,write,same]

theorem Edit.transfer (edit : Edit ptr m a t b) (same : m.pages = u.pages) :
    ∃ z, Edit ptr u a z b ∧ t.pages = z.pages := by
  cases edit with
  | rule s =>
    obtain ⟨_,g,pages⟩ := s.transfer same
    exact ⟨_,.rule g,pages⟩
  | relink => exact ⟨_,.relink,same⟩
  | count small => exact ⟨_,.count small,same⟩
  | arms => exact ⟨_,.arms,same⟩
  | buckets s =>
    obtain ⟨_,g,pages⟩ := s.transfer same
    exact ⟨_,.buckets g,pages⟩
  | head lt => exact ⟨_,.head lt,same⟩
  | array s =>
    obtain ⟨_,g,pages⟩ := s.transfer same
    exact ⟨_,.array g,pages⟩
  | descriptor lt => exact ⟨_,.descriptor lt,same⟩
  | startCode => exact ⟨_,.startCode,same⟩
  | @call _ _ _ j room small =>
    obtain ⟨av,pages,desc⟩ := add_pages same room (callBytes (ptr j))
    rw [desc]
    exact ⟨_,.call av small,pages⟩
  | startOrder => exact ⟨_,.startOrder,same⟩
  | @append _ _ _ x room small =>
    obtain ⟨av,pages,desc⟩ := add_pages same room (byte x)
    rw [desc]
    exact ⟨_,.append av small,pages⟩

theorem Trace.transfer {K : Type} {f : K → Piece}
    (events : Trace p ptr m f) (valid : Valid q) (same : p.pages = q.pages) :
    ∃ z, Trace q ptr z f ∧ m.pages = z.pages := by
  induction events with
  | begin => exact ⟨_,.begin valid,same⟩
  | next k _ edit rest ih =>
    obtain ⟨_,history,layout⟩ := ih
    obtain ⟨_,step,pages⟩ := edit.transfer layout
    exact ⟨_,.next k history step rest,pages⟩

variable {I : Type} {d : Nodes I} {env : Loop.Context I} {rows : I → Row I}
  {s : Output I} {heads : Nat} {ok : Valid p} {ops : List Replay.Op}

theorem Replay.transfer (pass : Replay.accepts ok ptr ops s d heads v)
    (valid : Valid q) (same : p.pages = q.pages) :
    ∃ z f, Trace q ptr z f ∧ MatchesBuild d s ptr heads v f := by
  obtain ⟨machine,_,agree,_⟩ := Replay.sound pass
  obtain ⟨_,events,_⟩ := machine.trace.transfer valid same
  exact ⟨_,_,events,agree⟩

-- A matching decoded parser state can replace the fixture's one-block
-- prefix. The visitor then runs on the actual parsed nodes.
theorem Replay.visitor [DecidableEq I] {root : I} {value : ProductEnvelope.Value}
    (dec : Loop.Decoded env q d rows) (finite : Enumeration (graph rows))
    (wire : WireFits (graph rows) root value) (tail : Bits) (left : I)
    (hash : I → Nat) (limit : Nat)
    (pass : Replay.accepts ok ptr ops (build hash (compile rows) root finite.nodes.length) d heads v)
    (same : p.pages = q.pages) (small : limit+1 < 256^4)
    (size : (payload rows value root ++ tail).length ≤ limit) :
    ∃ z, Preserves q z ∧ Success env d rows root value tail left
      (build hash (compile rows) root finite.nodes.length) ptr z limit := by
  obtain ⟨z,_,events,agree⟩ := Replay.transfer pass dec.ready.valid same
  exact ⟨z,(inventory events).old,
    (checked dec finite wire tail left hash limit events agree small size).1⟩

#print axioms Trace.transfer
#print axioms Replay.visitor
end Pattern.CBind.Arena.Frames.Store
