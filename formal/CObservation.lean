/- Replay a C observation. Compare the whole input state, including bit
   offsets, and force the pending output writes, including all row gaps. -/
import formal.CHandles
import formal.CRecode

namespace Boundary.C
open FactorHandles
deriving instance DecidableEq for Span
deriving instance DecidableEq for Entry
deriving instance DecidableEq for Saved
deriving instance DecidableEq for Mark
deriving instance DecidableEq for Alloc

def observePre (t : Code) (d fuel start : Nat) (bits : Bits) :=
  run t allocate fuel [.call (.input 0 d)] bits ⟨start, [], [], [], [], none⟩

def observePost (t : Code) (d fuel : Nat) (bits : Bits) (E : Table) (r : Recode) :
    Option (Bits × Bits) := do
  let (tail, x) ← run t (resolve E r) fuel [.call (.output d 0)] bits
    (ready blank [])
  if x.stack.isEmpty && x.request.isNone && x.code.isEmpty && x.frame.gaps == 0 then
    return (tail, ← x.frame.pending [])
  else none
end Boundary.C
