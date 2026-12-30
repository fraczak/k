/- A complete allocation history from an empty arena. A single union
   has one edge with an empty label. Only ordinal zero is in range. -/
import formal.CParse

namespace Pattern.CBind.Arena.Parse.Check
open Vec

abbrev K := Key Unit Unit Unit
deriving instance DecidableEq for Key

def root := alloc (Arena.empty 0) 40 4096
def table := add pointers root.1 Vec.empty 0 (byte root.2.ptr)
def label := alloc table.1 40 0
def raw (_ : Nat) : UInt8 := 0
def named := commit label.1 label.1 label.2 (labelBytes raw Vec.empty)
def row (n : Nat) := add pending named Vec.empty 0 (edgeBytes label.2.ptr n)
def arena (n : Nat) :=
  commit (row n).1 root.1 root.2 (nodeBytes .closedUnion 0 (row n).2)

def input (n : Nat) : Input Unit Unit Unit :=
  ⟨fun _ => [()],id,fun _ => 0,fun _ => .closedUnion,fun _ => [((),n)],fun _ => "",
   fun _ => root.2,fun _ => label.2,fun _ => table.2,fun _ => (row n).2,
   fun _ => Vec.empty,fun _ => raw⟩

private theorem put {m t : State} {f : K → Piece} (key : K) {x y : Piece}
    (past : History K m f) (op : Edit m x t y) (eq : f key = x) :
    History K t (fun i => if i = key then y else f i) := by
  apply History.next key past
  · rw [eq,if_pos rfl]; exact op
  intro other ne; rw [if_neg ne]

private theorem room {s : State} {n : Nat} {p : Page} {tail : List Page}
    (head : s.pages = p::tail) (fits : round16 n ≤ p.left) : Supply s n 0 :=
  fun need => (Nat.not_lt.mpr fits (need p tail head)).elim

theorem events (n : Nat) (small : n < 256^4) : History K (arena n) (inventory (input n)) := by
  have page : Supply (Arena.empty 0) 40 4096 := by
    intro _
    exact ⟨by decide,by decide,by decide,by simp [Arena.empty]⟩
  have ptr : Room pointers root.1 Vec.empty 0 :=
    fun _ => ⟨by decide,room (p := ⟨4096,65536,65488⟩) (tail := []) rfl (by decide)⟩
  have next : Supply table.1 40 0 :=
    room (p := ⟨4096,65536,65456⟩) (tail := []) rfl (by decide)
  have edge : Room pending named Vec.empty 0 :=
    fun _ => ⟨by decide,room (p := ⟨4096,65536,65408⟩) (tail := []) rfl (by decide)⟩
  have h₀ := put (.index ()) (.begin (empty_valid 0)) (.start pointers) rfl
  have h₁ := put (.node ()) h₀ (.reserve page) rfl
  have h₂ := put (.index ()) h₁ (.append (xs := []) ptr (.pointer (ptr := root.2.ptr) (by decide))) rfl
  have h₃ := put (.row ()) h₂ (.start pending) rfl
  have h₄ := put (.label ()) h₃ (.reserve next) rfl
  have h₅ := put (.chars ()) h₄ (.start scalars) rfl
  have h₆ := put (.label ()) h₅ (.finalize (z := label.1) (b := label.2) (labelBytes raw Vec.empty)) rfl
  have h₇ := put (.row ()) h₆ (.append (xs := []) edge (.edge (ptr := label.2.ptr) (by decide) small)) rfl
  have h₈ := put (.node ()) h₇ (.finalize (z := root.1) (b := root.2)
    (nodeBytes .closedUnion 0 (row n).2)) rfl
  have finish {m f} (h : History K m f) (eq : f = inventory (input n)) :
      History K m (inventory (input n)) := eq ▸ h
  refine finish h₈ ?_
  funext k
  cases k <;> rfl

theorem reader (n : Nat) : ReadOK (input n) := by
  constructor <;> simp [input,ascending]

theorem self_loop : ∃ t, run (input 0) (order (input 0) [()]) (arena 0) = some t ∧
    Loop.Decoded (context (input 0) (arena 0)) t (first (reader 0) (events 0 (by decide))).layout
      (input 0).rows := by
  have h := first (reader 0) (events 0 (by decide))
  have all : ∀ x : Unit, x ∈ [()] := by simp
  obtain ⟨t,success⟩ := (resolves h all).mpr (by simp [InRange,input])
  have ok := parse h all
  rw [success] at ok
  exact ⟨t,success,ok.1⟩

theorem past_end : run (input 1) (order (input 1) [()]) (arena 1) = none := by
  have h := first (reader 1) (events 1 (by decide))
  have no : ¬ InRange (input 1) := by simp [InRange,input]
  cases result : run (input 1) (order (input 1) [()]) (arena 1) with
  | none => rfl
  | some t => exact (no ((resolves h (groups := [()]) (by simp)).mp ⟨t,result⟩)).elim

#print axioms self_loop
#print axioms past_end
end Pattern.CBind.Arena.Parse.Check
