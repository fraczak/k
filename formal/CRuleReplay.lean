/- Executable checker for edits observed during k_build. The concrete
   fixtures fit the unused prefix of one native page. The general trace
   and store proofs also admit refills. -/
import formal.CRuleAssembly

namespace Pattern.CBind.Arena.Frames.Store.Replay
open Image Vec

-- The fixtures begin after parsing. Only the occupied extent matters
-- here. The general preservation theorem keeps arbitrary parser bytes.
def initial (base used : Nat) := (alloc (Arena.empty 0) used base).1

theorem initial_valid (base used : Nat) (bounds : 0 < used ∧ used ≤ 65536 ∧
    0 < base ∧ base % 16 = 0 ∧ base+16+65536 ≤ 2^64) :
    Valid (initial base used) := by
  obtain ⟨pos,small,addr,aligned,limit⟩ := bounds
  apply (alloc_ok (empty_valid 0) pos (base := base) _).valid
  intro _
  refine ⟨addr,aligned,?_,by simp [Arena.empty]⟩
  unfold Arena.fresh round16
  split <;> dsimp <;> omega

inductive Op where
  | buckets (mask addr : Nat)
  | head (mask slot j addr : Nat)
  | rule (j addr x next : Nat)
  | relink (j next : Nat)
  | order
  | append (addr data n cap : Nat)
  | count (j n : Nat)
  | array (j addr n : Nat)
  | arms (j addr : Nat)
  | code (j arm : Nat)
  | call (j arm target data n cap : Nat)

structure Machine (p : State) (ptr : Nat → Nat) where
  mem : State
  pieces : Key → Piece
  trace : Trace p ptr mem pieces

variable {p m : State} {ptr : Nat → Nat}

def install (s : Machine p ptr) (k : Key) {a b : Piece} {t : State}
    (atKey : s.pieces k = a) (op : Edit ptr s.mem a t b) : Machine p ptr :=
  ⟨t,fun i => if i = k then b else s.pieces i,
    Trace.next k s.trace (by rw [atKey,if_pos rfl]; exact op) (fun i ne => if_neg ne)⟩

def space (m : State) (n : Nat) :=
  match m.pages with
  | [] => false
  | page::_ => decide (round16 n ≤ page.left)

theorem supply {n : Nat} (h : space m n) : Supply m n 0 := by
  intro need
  unfold space at h
  split at h
  · contradiction
  next page tail eq => exact (Nat.not_lt.mpr (of_decide_eq_true h) (need page tail eq)).elim

def request (m : State) (addr n : Nat) :=
  decide (0 < n ∧ n ≤ 2147483647-16 ∧ (alloc m n 0).2.ptr = addr) && space m n

theorem reserve {a n : Nat} (valid : Valid m) (ok : request m a n) :
    New m (alloc m n 0).1 a n := by
  obtain ⟨⟨pos,small,addr⟩,fits⟩ := (show (0 < n ∧ n ≤ 2147483647-16 ∧
      (alloc m n 0).2.ptr = a) ∧ space m n by simpa [request] using ok)
  have sz := (alloc_ok valid pos (supply fits)).size
  refine ⟨pos,small,0,supply fits,?_⟩
  rw [← addr]
  exact Prod.ext rfl (congrArg (Block.mk (alloc m n 0).2.ptr) sz)

def room (m : State) (c : Codec Nat) (v : Desc) :=
  decide (v.n ≠ v.cap) || (decide (nextCap v.cap ≤ (2147483647-16)/c.width) &&
    space m (nextCap v.cap*c.width))

theorem admitted {c : Codec Nat} {v : Desc} (ok : room m c v) : Room c m v 0 := by
  intro full
  simp [room,full] at ok
  exact ⟨ok.1,supply ok.2⟩

-- Each observed K_ADD includes the descriptor immediately afterwards.
def same (v : Desc) (a n cap : Nat) := decide (v.data.ptr = a ∧ v.n = n ∧ v.cap = cap)

-- Check the old head before overwriting it. This detects a stale next
-- pointer even if a later rehash replaces both pointers. Rebasing keeps
-- the low twelve address bits, enough for masks below 256.
def prepend (pieces : Key → Piece) (mask slot j addr prev : Nat) :=
  match pieces (.rule j) with
  | .rule a x _ _ next => decide (a = addr ∧ next = prev ∧ mask < 256 ∧
      ((x / 16 * 2654435761) &&& mask) = slot)
  | _ => false

def targetAt (pieces : Key → Piece) (j addr : Nat) :=
  match pieces (.rule j) with
  | .rule a .. => decide (a = addr)
  | _ => false

def perform (s : Machine p ptr) : Op → Option (Machine p ptr)
  | .buckets mask a =>
    match e : s.pieces (.buckets mask) with
    | .unused =>
      if h : request s.mem a ((mask+1)*8) then
        some (install s _ e (.buckets (reserve (inventory s.trace).valid h)))
      else none
    | _ => none
  | .head mask i j x =>
    match e : s.pieces (.buckets mask) with
    | .buckets _ n f =>
      if h : i < n ∧ prepend s.pieces mask i j x (f i) then
        some (install s _ e (.head (x := x) h.1))
      else none
    | _ => none
  | .rule j a x next =>
    match e : s.pieces (.rule j) with
    | .unused =>
      if h : request s.mem a 56 then
        some (install s _ e (.rule (x := x) (next := next) (reserve (inventory s.trace).valid h)))
      else none
    | _ => none
  | .relink j next =>
    match e : s.pieces (.rule j) with
    | .rule .. => some (install s _ e (.relink (next := next)))
    | _ => none
  | .order =>
    match e : s.pieces .order with
    | .unused => some (install s _ e .startOrder)
    | _ => none
  | .append x a n cap =>
    match e : s.pieces .order with
    | .order v _ =>
      if h : room s.mem Parse.pointers v ∧ x < 256^8 then
        if same (add Parse.pointers s.mem v 0 (byte x)).2 a n cap
          then some (install s _ e (.append (admitted h.1) h.2))
          else none
      else none
    | _ => none
  | .count j n =>
    match e : s.pieces (.rule j) with
    | .rule _ _ 0 0 _ =>
      if h : n < 256^4 then some (install s _ e (.count h)) else none
    | _ => none
  | .array j a n =>
    match e : s.pieces (.array j) with
    | .unused =>
      if h : request s.mem a (n*16) then
        some (install s _ e (.array (reserve (inventory s.trace).valid h)))
      else none
    | _ => none
  | .arms j a =>
    match e : s.pieces (.rule j) with
    | .rule _ _ _ 0 _ => some (install s _ e (.arms (w := a)))
    | _ => none
  | .code j arm =>
    match e : s.pieces (.code j arm) with
    | .unused => some (install s _ e .startCode)
    | _ => none
  | .call j arm target a n cap =>
    match e : s.pieces (.code j arm) with
    | .code v _ =>
      if h : room s.mem calls v ∧ ptr target < 256^8 then
        let out := add calls s.mem v 0 (callBytes (ptr target))
        if targetAt s.pieces target (ptr target) && same out.2 a n cap then
          let t := install s _ e (.call (j := target) (admitted h.1) h.2)
          match g : t.pieces (.array j) with
          | .array _ len desc =>
            if lt : arm < len ∧ same (desc arm) v.data.ptr v.n v.cap then
              some (install t _ g (.descriptor (v := out.2) lt.1))
            else none
          | _ => none
        else none
      else none
    | _ => none

def run (ok : Valid p) (ptr : Nat → Nat) (ops : List Op) : Option (Machine p ptr) :=
  ops.foldlM perform ⟨p,fun _ => .unused,.begin ok⟩

deriving instance DecidableEq for Block
deriving instance DecidableEq for Desc

variable {I : Type} {f : Key → Piece} {v : Desc} {s : Intern.Output I}
  {d : Nodes I} {heads : Nat}

def checkOrder (f : Key → Piece) (v : Desc) (xs : List Nat) :=
  match f .order with
  | .order w ys => decide (w = v ∧ ys = xs)
  | _ => false

def checkHeads (f : Key → Piece) (ptr : Nat → Nat) (heads : Nat) (s : Intern.Output I) :=
  match f (.buckets s.pool.mask) with
  | .buckets a n h => decide (a = heads ∧ n = s.pool.mask+1) &&
      (List.range n).all fun i => decide (h i = pointer ptr (s.pool.table.head i))
  | _ => false

def checkWord (f : Key → Piece) (j k : Nat) (v : Desc) (js : List Nat) :=
  match f (.code j k) with
  | .code w ks => decide (w = v ∧ ks = js ∧ v.data.ptr + v.data.size < 256^8)
  | _ => false

def checkArray (f : Key → Piece) (j a : Nat) (xs : Intern.Arms Nat) :=
  match f (.array j) with
  | .unused => decide (xs = [] ∧ a = 0)
  | .array base n desc => decide (base = a ∧ n = xs.length) && (List.range n).all fun k =>
      checkWord f j k (desc k) (xs[k]?.getD [])
  | _ => false

def checkRule (f : Key → Piece) (ptr : Nat → Nat) (s : Intern.Output I) (d : Nodes I) (j : Nat) :=
  let i := s.pool.table.rep j
  let words := s.calls i
  match f (.rule j) with
  | .rule r x n a next => decide (r = ptr j ∧ x = (d.obj i).ptr ∧ n = words.length ∧
      next = pointer ptr (s.pool.table.link j)) && checkArray f j a words
  | _ => false

def check (f : Key → Piece) (ptr : Nat → Nat) (s : Intern.Output I) (d : Nodes I)
    (heads : Nat) (v : Desc) :=
  checkOrder f v ((List.range s.pool.keys.length).map ptr) &&
  checkHeads f ptr heads s && (List.range s.pool.table.count).all (checkRule f ptr s d)

theorem agreement (ok : check f ptr s d heads v) : MatchesBuild d s ptr heads v f := by
  obtain ⟨⟨order,buckets⟩,rules⟩ := (show (checkOrder f v ((List.range s.pool.keys.length).map ptr) ∧
    checkHeads f ptr heads s) ∧ (List.range s.pool.table.count).all (checkRule f ptr s d)
    by simpa only [check,Bool.and_eq_true] using ok)
  constructor
  · unfold checkOrder at order
    split at order <;> try contradiction
    obtain ⟨rfl,rfl⟩ := of_decide_eq_true order
    assumption
  · unfold checkHeads at buckets
    split at buckets <;> try contradiction
    rename_i a n h eq
    simp only [Bool.and_eq_true,decide_eq_true_eq,List.all_eq_true,List.mem_range] at buckets
    obtain ⟨⟨rfl,rfl⟩,all⟩ := buckets
    exact ⟨h,eq,fun i le => all i (Nat.lt_succ_of_le le)⟩
  intro j lt
  have valid := List.all_eq_true.mp rules j (List.mem_range.mpr lt)
  unfold checkRule at valid
  dsimp only at valid ⊢
  split at valid <;> try contradiction
  rename_i r x n a next eq
  simp only [Bool.and_eq_true,decide_eq_true_eq] at valid
  obtain ⟨⟨rfl,rfl,rfl,rfl⟩,arr⟩ := valid
  refine ⟨a,eq,?_⟩
  intro k js hit
  unfold checkArray at arr
  split at arr <;> try contradiction
  · obtain ⟨nil,_⟩ := of_decide_eq_true arr
    simp [nil] at hit
  rename_i base n desc found
  simp only [Bool.and_eq_true,decide_eq_true_eq,List.all_eq_true,List.mem_range] at arr
  obtain ⟨⟨rfl,rfl⟩,all⟩ := arr
  have valid := all k (List.getElem?_eq_some_iff.mp hit).choose
  rw [hit] at valid
  unfold checkWord at valid
  split at valid <;> try contradiction
  rename_i w ks ew
  obtain ⟨rfl,rfl,bound⟩ := of_decide_eq_true valid
  exact ⟨desc,found,ew,bound⟩

def accepts (ok : Valid p) (ptr : Nat → Nat) (ops : List Op)
    (s : Intern.Output I) (d : Nodes I) (heads : Nat) (v : Desc) :=
  match run ok ptr ops with
  | none => false
  | some u => check u.pieces ptr s d heads v

theorem sound {ok : Valid p} {ops : List Op} (pass : accepts ok ptr ops s d heads v) :
    ∃ u : Machine p ptr, run ok ptr ops = some u ∧
      MatchesBuild d s ptr heads v u.pieces ∧
      Stores Parse.pointers u.mem v ((List.range s.pool.keys.length).map ptr) ∧
      Links u.mem s ptr heads ∧
      ∀ j < s.pool.table.count, let i := s.pool.table.rep j
                                Record p u.mem ptr (ptr j) (d.obj i).ptr (s.calls i) := by
  unfold accepts at pass
  split at pass <;> try contradiction
  rename_i u eq
  exact ⟨u,eq,agreement pass,projection u.trace (agreement pass)⟩

#print axioms sound
end Pattern.CBind.Arena.Frames.Store.Replay
