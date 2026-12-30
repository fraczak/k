/- Turn one interleaved sequence of stores into the visitor and index
   projections. Matching compares logical entries, never memory bytes. -/
import formal.CRuleEdits

namespace Pattern.CBind.Arena.Frames.Store
open Image Vec Intern Visit
open FactorHandles (Bits)
open ProductEnvelope (WireFits)

inductive Key where
  | rule (j : Nat)
  | buckets (mask : Nat)
  | array (j : Nat)
  | code (j arm : Nat)
  | order
  deriving DecidableEq

-- Slots of the insertion vector name rules throughout construction.
-- A zero-length KWord has a zero descriptor and an empty call history.
structure MatchesBuild {I : Type} (d : Nodes I) (s : Output I) (ptr : Nat → Nat)
    (heads : Nat) (v : Desc) (f : Key → Piece) : Prop where
  order : f .order = .order v ((List.range s.pool.keys.length).map ptr)
  headsAt : ∃ h, f (.buckets s.pool.mask) = .buckets heads (s.pool.mask+1) h ∧
    ∀ i ≤ s.pool.mask, h i = pointer ptr (s.pool.table.head i)
  rule : ∀ j < s.pool.table.count,
    let i := s.pool.table.rep j
    let words := s.calls i
    ∃ a, f (.rule j) = .rule (ptr j) (d.obj i).ptr words.length a
        (pointer ptr (s.pool.table.link j)) ∧
      ∀ (k : Nat) js, words[k]? = some js →
        ∃ desc, f (.array j) = .array a words.length desc ∧
          f (.code j k) = .code (desc k) js ∧
          (desc k).data.ptr + (desc k).data.size < 256^8

variable {I : Type} {p m : State} {ptr : Nat → Nat} {d : Nodes I}
  {s : Output I} {heads : Nat} {v : Desc} {f : Key → Piece}

theorem projection (events : Trace p ptr m f) (agree : MatchesBuild d s ptr heads v f) :
    Stores Parse.pointers m v ((List.range s.pool.keys.length).map ptr) ∧
    Links m s ptr heads ∧
    ∀ j < s.pool.table.count,
      let i := s.pool.table.rep j
      Record p m ptr (ptr j) (d.obj i).ptr (s.calls i) := by
  have inv := inventory events
  have data (k piece) (eq : f k = piece) : Holds p ptr m piece := eq ▸ inv.holds k
  obtain ⟨h,eq,heq⟩ := agree.headsAt
  have buckets := data _ _ eq
  refine ⟨(data _ _ agree.order).ok.2,⟨buckets.1,?_,?_⟩,?_⟩
  · intro i le; rw [← heq i le]; exact buckets.2 i (Nat.lt_succ_of_le le)
  · intro j lt
    obtain ⟨a,rule,_⟩ := agree.rule j lt
    have r := data _ _ rule
    exact ⟨r.mode,r.second,r.link⟩
  intro j lt
  obtain ⟨a,rule,wordAt⟩ := agree.rule j lt
  have r := data _ _ rule
  refine ⟨r.grant,r.live,r.source,r.countAt,r.limit,?_⟩
  intro k js hit
  obtain ⟨desc,arr,w,limit⟩ := wordAt k js hit
  have table := data _ _ arr
  have found := table.2 k (List.getElem?_eq_some_iff.mp hit).choose
  exact ⟨a,addressable inv.valid table.1,r.armsAt,table.1,
    ⟨desc k,data _ _ w,found.1,found.2.1,found.2.2,limit⟩⟩

variable [DecidableEq I] {hash : I → Nat} {root : I}
  {env : Loop.Context I} {rows : I → Row I}

theorem histories (ok : Ok hash s.pool) (events : Trace p ptr m f)
    (agree : MatchesBuild d s ptr heads v f) :
    History p m d s ptr ∧ Links m s ptr heads ∧
    ∀ j < s.pool.keys.length, j < v.n ∧ word m.bytes (v.data.ptr+j*8) 8 = ptr j := by
  obtain ⟨order,links,records⟩ := projection events agree
  have inv := inventory events
  refine ⟨⟨inv.valid,inv.old,?_⟩,links,?_⟩
  · intro i hi
    have hit := idx_get hi
    have lt := (List.getElem?_eq_some_iff.mp hit).choose
    rw [← ok.count] at lt
    have same := Option.some.inj ((ok.entry _ lt).symm.trans hit)
    have r := records _ lt
    dsimp only at r
    rw [same] at r
    exact r
  intro j lt
  apply Parse.single order
  simp [List.getElem?_map,lt]

-- Derive both the physical lookup result and the execution theorem
-- from one trace. There is no independent last-writer or frame premise.
theorem checked {value : ProductEnvelope.Value}
    (dec : Loop.Decoded env p d rows) (finite : Enumeration (graph rows))
    (wire : WireFits (graph rows) root value) (tail : Bits) (left : I)
    (hash : I → Nat) (limit : Nat)
    (events : Trace p ptr m f)
    (agree : MatchesBuild d (build hash (compile rows) root finite.nodes.length) ptr heads v f)
    (small : limit+1 < 256^4) (size : (payload rows value root ++ tail).length ≤ limit) :
    let out := build hash (compile rows) root finite.nodes.length
    Success env d rows root value tail left out ptr m limit ∧
    (∀ j < out.pool.keys.length, j < v.n ∧ word m.bytes (v.data.ptr+j*8) 8 = ptr j) ∧
    ∀ i, let h := slot hash out.pool.mask i
         probe m (d.obj i).ptr out.pool.keys.length (word m.bytes (heads+h*8) 8) =
           some (if i ∈ out.pool.keys then address out ptr i else 0) := by
  obtain ⟨inv,_⟩ := Intern.complete hash (compile rows) root finite.nodes finite.allNodes
  obtain ⟨mem,links,order⟩ := histories inv.ok events agree
  exact ⟨generated dec finite wire tail left hash ptr limit mem small size,order,
    Image.lookup dec inv.ok mem links⟩

#print axioms projection
#print axioms checked
end Pattern.CBind.Arena.Frames.Store
