/- Validate the reachable output of k_header independently of its hash
   table. The input to this check is the complete k_bind pointer graph.
   Numbering is checked on the emitted rows, before any normalization. -/
import formal.CBindResult
import formal.CRefine
import formal.PatternBinding

namespace Pattern.CBind.Header
open ProductEnvelope

abbrev Table (n : Nat) := Fin n → CBind.Row (Fin n)
variable {n m k : Nat}

theorem fin_at (i : Fin n) : (List.finRange n)[i.val]? = some i := by
  rw [List.getElem?_eq_getElem (by simp), List.getElem_finRange]
  rfl

def enumerate (g : Table n) : Enumeration (graph g) where
  nodes := List.finRange n
  allNodes i := List.mem_iff_getElem?.mpr ⟨_,fin_at i⟩
  keys i := labels (g i).edges
  labels _ _ := Iff.rfl

-- Omitted nodes are permitted only outside the chosen root's reachable
-- subgraph. Among mapped nodes, only closed nodes may have shared images.
def links (g : Table m) (w : Table k) (f : Fin m → Option (Fin k)) (pick : Fin k → Fin m)
    (i : Fin m) : Bool :=
  match f i with
  | none => true
  | some j =>
    decide ((g i).kind = (w j).kind ∧
      ((g i).kind = .closedProduct ∨ (g i).kind = .closedUnion ∨ pick j = i) ∧
      labels (g i).edges = labels (w j).edges) &&
    (labels (g i).edges).all fun a => decide (f ((graph g).child i a) = some ((graph w).child j a))

theorem linked {g : Table m} {w : Table k} {f : Fin m → Option (Fin k)} {pick : Fin k → Fin m}
    (h : ∀ i, links g w f pick i = true) : Match (graph g) (graph w) (fun i j => f i = some j) := by
  -- Unpack the check at a node in the partial map.
  have row (i j) (p : f i = some j) :
      (graph g).kind i = (graph w).kind j ∧
      (¬closed ((graph g).kind i) → pick j = i) ∧
      labels (g i).edges = labels (w j).edges ∧
      ∀ a, (graph g).lists i a → f ((graph g).child i a) = some ((graph w).child j a) := by
    have u := h i
    simp only [links,p,Bool.and_eq_true,decide_eq_true_eq,List.all_eq_true] at u
    exact ⟨u.1.1, fun nc => (or_assoc.mpr u.1.2.1).resolve_left nc, u.1.2.2,u.2⟩
  refine ⟨fun p => (row _ _ p).1, ?_, fun p => (row _ _ p).2.2.2, ?_, ?_⟩
  · intro i j p l
    exact iff_of_eq (congrArg (l ∈ ·) (row i j p).2.2.1)
  · intro i j l p q nc
    have nj : ¬closed ((graph g).kind j) := ((row _ _ p).1.trans (row _ _ q).1.symm) ▸ nc
    exact ((row _ _ p).2.1 nc).symm.trans ((row _ _ q).2.1 nj)
  · exact fun p q _ => Option.some.inj (p.symm.trans q)

-- Finite-depth observations overapproximate every bisimulation. Depth
-- exhaustion can only leave a pair indistinguishable and fail the check.
def similar (w : Table k) : Nat → Fin k → Fin k → Bool
  | 0, _, _ => true
  | depth+1, i, j =>
    if i = j then true else
    decide ((w i).kind = (w j).kind ∧
      ((w i).kind = .closedProduct ∨ (w i).kind = .closedUnion)) &&
    (labels (w j).edges).all (fun a => decide (a ∈ labels (w i).edges)) &&
    (labels (w i).edges).all fun a =>
      decide (a ∈ labels (w j).edges) &&
      similar w depth ((graph w).child i a) ((graph w).child j a)

theorem observes {w : Table k} (depth : Nat) :
    ∀ i j, Refine.round (graph w) depth i j → similar w depth i j = true := by
  induction depth with
  | zero => exact fun _ _ _ => rfl
  | succ depth ih =>
    intro i j p
    obtain ⟨s,step⟩ := p
    by_cases eq : i = j
    · simp [similar,eq]
    have c : closed ((graph w).kind i) := Classical.byContradiction (fun nc => eq (s.rigid nc))
    simp only [similar,if_neg eq,Bool.and_eq_true,decide_eq_true_eq,List.all_eq_true]
    exact ⟨⟨⟨s.kind,c⟩,fun a => (s.lists a).mpr⟩,
      fun a l => ⟨(s.lists a).mp l,ih _ _ (step a l)⟩⟩

def separated (w : Table k) :=
  decide (∀ i j, similar w k i j = true → i = j)

theorem minimal_rows {w : Table k} (h : separated w) : Reduced (graph w) :=
  fun _ b i j p => of_decide_eq_true h i j (observes k _ _ (Refine.retains b k _ _ p))

-- Replay DFS with a bound on stack pops, including repeated references.
def visit (w : Table k) : Nat → List (Fin k) → List (Fin k) → Option (List (Fin k))
  | _, seen, [] => some seen
  | 0, _, _::_ => none
  | fuel+1, seen, i::rest =>
    if i ∈ seen then visit w fuel seen rest
    else visit w fuel (seen ++ [i]) ((labels (w i).edges).map ((graph w).child i) ++ rest)

theorem visit_ok {w : Table k} {fuel : Nat} {seen todo xs}
    (h : visit w fuel seen todo = some xs) : dfs (enumerate w) seen todo = xs := by
  induction fuel generalizing seen todo with
  | zero =>
    cases todo with
    | nil => rw [dfs]; exact Option.some.inj h
    | cons => contradiction
  | succ fuel ih =>
    cases todo with
    | nil => rw [dfs]; exact Option.some.inj h
    | cons i rest =>
      rw [dfs]
      rw [visit] at h
      by_cases mem : i ∈ seen
      · rw [if_pos mem] at h ⊢
        exact ih h
      · rw [if_neg mem] at h ⊢
        exact ih h

def rows (w : Table k) : List Pattern.Row :=
  (List.finRange k).map fun i => ((w i).kind, (w i).edges.map fun e => (e.1,e.2.val))

theorem numbered {w : Table k} {root : Fin k} {fuel : Nat}
    (unique : ∀ i, (labels (w i).edges).Nodup)
    (ok : visit w fuel [] [root] = some (List.finRange k)) :
    canonical (enumerate w) root = rows w := by
  have ord : order (enumerate w) root = List.finRange k := visit_ok ok
  have ix (i : Fin k) : idx i (List.finRange k) = i.val :=
    get_idx (ord ▸ (traversal (enumerate w) root).1) (fin_at i)
  rw [canonical,ord,rows]
  apply List.map_congr_left
  intro i _
  apply congrArg (Prod.mk (w i).kind)
  change (labels (w i).edges).map _ = _
  rw [labels,List.map_map]
  apply List.map_congr_left
  rintro ⟨a,j⟩ mem
  simp [Function.comp_def,ix,graph,lookup_mem (unique i) mem]

variable {src : Table n} {g : Table m} {w : Table k} {alphabet : List String}
  {p : Fin n → Fin m} {jobs : Jobs (Fin n)} {root : Fin n} {start : Fin k}
  {f : Fin m → Option (Fin k)} {pick : Fin k → Fin m} {fuel : Nat}

-- The order is common to the original operands and every quotient.
def alphabetOK (src : Table n) (alphabet : List String) :=
  decide (alphabet.Pairwise (· < ·) ∧ ∀ i, ∀ a ∈ labels (src i).edges, a ∈ alphabet)

theorem covers (ok : alphabetOK src alphabet) : Covers (graph src) alphabet :=
  (of_decide_eq_true ok).2

def sortedRows (w : Table k) (alphabet : List String) :=
  decide (∀ j, alphabet.filter (fun a => decide (a ∈ labels (w j).edges)) = labels (w j).edges)

theorem normal_numbered (sorted : sortedRows w alphabet) (red : Reduced (graph w)) (j : Fin k) :
    ∃ a : Covers (graph w) alphabet, normal (enumerate w) a j = canonical (enumerate w) j := by
  have key := of_decide_eq_true sorted
  have a : Covers (graph w) alphabet := by
    intro i l h
    change l ∈ labels (w i).edges at h
    rw [← key i] at h
    exact (List.mem_filter.mp h).1
  let d := enumerate w
  have e : Exact (graph w) (reduced d) (π d) := (coarsest d).exact
  refine ⟨a, Eq.symm (canonical_of_iso (d := d) (e := d.quotient (minimal d) a)
    (r := fun i q => π d i = q) ?_ (show π d j = π d j from rfl))⟩
  constructor
  · rintro i _ rfl
    exact e.kind i
  · rintro i _ rfl
    refine (key i).symm.trans (List.filter_congr ?_)
    intro l _
    exact decide_eq_decide.mpr (e.lists i l)
  · rintro i _ rfl l h
    exact e.child i l h
  · intro i j q hi hj
    exact red _ (coarsest d) i j (Quotient.exact (hi.trans hj.symm))
  · exact fun h t => h.symm.trans t

-- Transport the partial match from the observed representatives back
-- to the mathematical solution before applying the normal-form theorem.
theorem solution_match (sol : Principal (graph src) jobs (graph g) p)
    (h : Match (graph g) (graph w) (fun i j => f i = some j)) (atRoot : f (p root) = some start) :
    ∃ r, Match (SolutionGraph (graph src) jobs) (graph w) r ∧
      r (Quotient.mk (least (graph src) jobs) root) start := by
  obtain ⟨u,v,e,via,inv,_⟩ := sol.iso
  refine ⟨fun q j => ∃ i, u i = q ∧ f i = some j, ?_, _, via root, atRoot⟩
  constructor
  · rintro _ _ ⟨i,rfl,ij⟩
    exact (e.kind i).symm.trans (h.kind ij)
  · rintro _ _ ⟨i,rfl,ij⟩ l
    exact (e.lists i l).symm.trans (h.lists ij l)
  · rintro _ _ ⟨i,rfl,ij⟩ l a
    have b := (e.lists i l).mpr a
    exact ⟨_,e.child i l b,h.step ij l b⟩
  · rintro _ _ _ ⟨i,rfl,hi⟩ ⟨j,rfl,hj⟩ nc
    exact congrArg u (h.left hi hj (fun c => nc ((e.kind i) ▸ c)))
  · rintro _ _ _ ⟨i,rfl,hi⟩ ⟨j,eq,hj⟩ nc
    have same : j = i := (inv j).symm.trans ((congrArg v eq).trans (inv i))
    subst j
    exact h.right hi hj nc

def valid (g : Table m) (w : Table k) (alphabet : List String) (r : Fin m) (start : Fin k)
    (f : Fin m → Option (Fin k)) (pick : Fin k → Fin m) (fuel : Nat) :=
  decide (f r = some start ∧ ∀ i, links g w f pick i = true) &&
    sortedRows w alphabet && distinct w && separated w &&
    decide (visit w fuel [] [start] = some (List.finRange k))

theorem header_eq (sol : Principal (graph src) jobs (graph g) p)
    (a : alphabetOK src alphabet) (ok : valid g w alphabet (p root) start f pick fuel) :
    Pattern.bind (enumerate src) (covers a) jobs root = some (rows w) := by
  simp only [valid,Bool.and_eq_true,distinct,decide_eq_true_eq] at ok
  obtain ⟨⟨⟨⟨⟨atRoot,all⟩,sorted⟩,unique⟩,sep⟩,dfsOK⟩ := ok
  obtain ⟨r,h,pair⟩ := solution_match sol (linked all) atRoot
  obtain ⟨b,eq⟩ := normal_numbered sorted (minimal_rows sep) start
  rw [Pattern.bind,worklist,if_pos sol.1.compatible]
  exact congrArg some ((normal_of_match _ _ _ b h pair).trans (eq.trans (numbered unique dfsOK)))

#print axioms header_eq
end Pattern.CBind.Header
