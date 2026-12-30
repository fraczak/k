/- Physical lookup in a published K_VISIT index. Bucket heads and next
   use native pointers. Zero terminates a chain, including at fuel zero.
   Running out of fuel with a nonnull cursor is a distinct outcome. -/
import formal.CRuleImage

namespace Pattern.CBind.Arena.Frames.Image
open Intern

def pointer (ptr : Nat → Nat) : Nat → Nat
  | 0 => 0
  | j+1 => ptr j

def probe (m : State) (x : Nat) : Nat → Nat → Option Nat
  | 0, q => if q = 0 then some 0 else none
  | fuel+1, q =>
    if q = 0 then some 0
    else if word m.bytes q 4 = 0 ∧ word m.bytes (q+8) 8 = x ∧ word m.bytes (q+16) 8 = 0
      then some q
    else probe m x fuel (word m.bytes (q+48) 8)

variable {I : Type} {s : Output I} {ptr : Nat → Nat} {p m : State}
  {d : Nodes I} {env : Loop.Context I} {rows : I → Row I} {heads : Nat}

-- Last pointer writes of the final rehash and subsequent insertions.
-- The source pointer and the grant come from the rule's build history.
structure Links (m : State) (s : Output I) (ptr : Nat → Nat) (heads : Nat) : Prop where
  buckets : (⟨heads,(s.pool.mask+1)*8⟩ : Block) ∈ m.blocks
  head : ∀ h ≤ s.pool.mask, Bytes m (heads+h*8) 8 (pointer ptr (s.pool.table.head h))
  record : ∀ j < s.pool.table.count, Bytes m (ptr j) 4 0 ∧ Bytes m (ptr j+16) 8 0 ∧
    Bytes m (ptr j+48) 8 (pointer ptr (s.pool.table.link j))

variable [DecidableEq I] {hash : I → Nat}

attribute [local irreducible] word

theorem resident (ok : Ok hash s.pool) (mem : History p m d s ptr)
    {j : Nat} (lt : j < s.pool.table.count) :
    Record p m ptr (ptr j) (d.obj (s.pool.table.rep j)).ptr (s.calls (s.pool.table.rep j)) := by
  have hit := ok.entry j lt
  have r := mem.rule _ (List.mem_of_getElem? hit)
  rwa [address,get_idx ok.unique hit] at r

theorem fits_pointer (ok : Ok hash s.pool) (mem : History p m d s ptr)
    {k : Nat} (le : k ≤ s.pool.table.count) : pointer ptr k < 256^8 := by
  cases k with
  | zero => rw [pointer]; decide
  | succ j => exact addressable mem.valid (resident ok mem le).live

theorem probe_chain (dec : Loop.Decoded env p d rows) (ok : Ok hash s.pool)
    (mem : History p m d s ptr) (links : Links m s ptr heads)
    (i : I) (fuel k : Nat) (le : k ≤ s.pool.table.count) (room : k ≤ fuel) :
    probe m (d.obj i).ptr fuel (pointer ptr k) =
      some (((Bucket.scan s.pool.table (fun a => decide (a = i)) fuel k).map ptr).getD 0) := by
  induction fuel generalizing k with
  | zero => obtain rfl := Nat.eq_zero_of_le_zero room; rfl
  | succ n ih =>
    cases k with
    | zero => rfl
    | succ j =>
      have r := resident ok mem le
      have pos : 0 < ptr j := positive mem.valid r.live
      obtain ⟨mode,y,next⟩ := links.record j le
      have x := word_load (addressable dec.ready.valid (dec.ready.live _)) r.source
      have back := ok.bounded.links j le
      have prior : s.pool.table.link j ≤ s.pool.table.count := Nat.le_trans back (by omega)
      have eq (a : I) : (d.obj a).ptr = (d.obj i).ptr ↔ a = i := by
        refine ⟨fun e => ?_,fun h => h ▸ rfl⟩
        have node (b : I) : env.node (d.obj b).ptr = some b := (dec.addresses.2.1 _ b).mpr rfl
        exact Option.some.inj ((node a).symm.trans ((congrArg env.node e).trans (node i)))
      rw [pointer,probe,if_neg (Nat.ne_of_gt pos),word_load (by decide) mode,x,
          word_load (by decide) y,word_load (fits_pointer ok mem prior) next,Bucket.scan]
      by_cases same : s.pool.table.rep j = i
      · simp [eq,same]
      · simpa only [eq,true_and,and_true,decide_eq_true_eq,if_neg same] using
          ih _ prior (by omega)

-- Lookup returns the original pointer or NULL, never a timeout. All
-- inspected records lie in live blocks, including on an unsuccessful scan.
theorem lookup (dec : Loop.Decoded env p d rows) (ok : Ok hash s.pool)
    (mem : History p m d s ptr) (links : Links m s ptr heads) (i : I) :
    let h := slot hash s.pool.mask i
    probe m (d.obj i).ptr s.pool.keys.length (word m.bytes (heads+h*8) 8) =
      some (if i ∈ s.pool.keys then address s ptr i else 0) := by
  let h := slot hash s.pool.mask i
  have head := links.head h (Nat.le_of_lt_succ (slot_bound hash _ i))
  have le := ok.bounded.heads h
  dsimp only
  rw [← ok.count,word_load (fits_pointer ok mem le) head,probe_chain dec ok mem links i _ _ le le]
  change some (((Intern.find hash s.pool i).map ptr).getD 0) = _
  by_cases memI : i ∈ s.pool.keys
  · rw [(ok.index i _).mpr (idx_get memI),if_pos memI]; rfl
  · rw [if_neg memI]
    cases e : Intern.find hash s.pool i with
    | none => rfl
    | some j => exact False.elim (memI (List.mem_of_getElem? ((ok.index i j).mp e)))

#print axioms lookup
end Pattern.CBind.Arena.Frames.Image
