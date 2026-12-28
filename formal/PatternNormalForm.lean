/- The normal form is a complete invariant of rooted structural equivalence,
   with a consistent one-to-one correspondence on open and variable nodes. -/
import formal.PatternOrder

namespace Pattern
open ProductEnvelope
open scoped Classical
noncomputable section

variable {N M : Type} {G : Graph N} {H : Graph M}

/-- One common list of edge labels supplies the order. Extra entries
    have no effect because every node restricts it to its own labels. -/
def Covers (g : Graph N) (alphabet : List String) :=
  ∀ i a, g.lists i a → a ∈ alphabet

theorem Enumeration.covers (d : Enumeration G) : Covers G (d.nodes.flatMap d.keys) :=
  fun i a l => List.mem_flatMap.mpr ⟨i, d.allNodes i, (d.labels i a).mpr l⟩

variable {alphabet : List String}

theorem Covers.merged {s : Setoid N} (a : Covers G alphabet) :
    Covers (Pattern.merged G s) alphabet := by
  rintro q l ⟨i, _, h⟩
  exact a i l h

def Enumeration.quotient (d : Enumeration G) (s : Setoid N) (a : Covers G alphabet) :
    Enumeration (merged G s) where
  nodes := d.nodes.map (Quotient.mk s)
  allNodes q := by
    obtain ⟨i, rfl⟩ := Quotient.exists_rep q
    exact List.mem_map.mpr ⟨i, d.allNodes i, rfl⟩
  keys q := alphabet.filter fun l => decide ((merged G s).lists q l)
  labels q l := by
    simp only [List.mem_filter, decide_eq_true_eq]
    exact ⟨And.right, fun h => ⟨a.merged q l h, h⟩⟩

/-- A bisimulation between graphs may identify several closed presentations.
    Its restriction to variables and open nodes must be a partial bijection. -/
structure Match (g : Graph N) (h : Graph M) (r : N → M → Prop) : Prop where
  kind : ∀ {i j}, r i j → g.kind i = h.kind j
  lists : ∀ {i j}, r i j → ∀ l, g.lists i l ↔ h.lists j l
  step : ∀ {i j}, r i j → ∀ l, g.lists i l → r (g.child i l) (h.child j l)
  left : ∀ {i j k}, r i k → r j k → ¬closed (g.kind i) → i = j
  right : ∀ {i j k}, r i j → r i k → ¬closed (h.kind j) → j = k

variable {r : N → M → Prop}

theorem Match.symm (h : Match G H r) : Match H G (fun j i => r i j) where
  kind p := (h.kind p).symm
  lists p l := (h.lists p l).symm
  step p l m := h.step p l ((h.lists p l).mpr m)
  left := h.right
  right := h.left

theorem Match.fiber (h : Match G H r) : Bisim G (fun i j => ∃ k, r i k ∧ r j k) where
  same i j eq := by
    obtain ⟨k, a, b⟩ := eq
    exact ⟨(h.kind a).trans (h.kind b).symm,
      fun l => (h.lists a l).trans (h.lists b l).symm, h.left a b⟩
  step i j eq l m := by
    obtain ⟨k, a, b⟩ := eq
    exact ⟨_, h.step a l m, h.step b l ((h.lists b l).mpr ((h.lists a l).mp m))⟩

abbrev reduced (d : Enumeration G) := merged G (minimal d)
abbrev π (d : Enumeration G) := Quotient.mk (minimal d)

theorem rigid_injective (d : Enumeration G) {i j : N} (eq : π d i = π d j)
    (nc : ¬closed (G.kind i)) : i = j :=
  ((coarsest d).same i j (Quotient.exact eq)).rigid nc

def image (d : Enumeration G) (e : Enumeration H) (r : N → M → Prop)
    (x : Quotient (minimal d)) (y : Quotient (minimal e)) :=
  ∃ i j, r i j ∧ π d i = x ∧ π e j = y

theorem Match.image (h : Match G H r) (d : Enumeration G) (e : Enumeration H) :
    Match (reduced d) (reduced e) (Pattern.image d e r) := by
  have u : Exact G (reduced d) (π d) := (coarsest d).exact
  have v : Exact H (reduced e) (π e) := (coarsest e).exact
  constructor
  · rintro _ _ ⟨i, j, p, rfl, rfl⟩
    exact (u.kind i).symm.trans ((h.kind p).trans (v.kind j))
  · rintro _ _ ⟨i, j, p, rfl, rfl⟩ l
    exact (u.lists i l).symm.trans ((h.lists p l).trans (v.lists j l))
  · rintro _ _ ⟨i, j, p, rfl, rfl⟩ l hl
    have m := (u.lists i l).mpr hl
    exact ⟨_, _, h.step p l m, u.child i l m, v.child j l ((h.lists p l).mp m)⟩
  · rintro _ _ _ ⟨i, k, p, rfl, rfl⟩ ⟨j, k', q, rfl, eq⟩ nc
    have ni : ¬closed (G.kind i) := fun c => nc ((u.kind i) ▸ c)
    have nk : ¬closed (H.kind k) := fun c => ni ((h.kind p).symm ▸ c)
    have a := rigid_injective e eq.symm nk
    subst k'
    exact congrArg (π d) (h.left p q ni)
  · rintro _ _ _ ⟨i, j, p, rfl, rfl⟩ ⟨i', k, q, eq, rfl⟩ nc
    have nj : ¬closed (H.kind j) := fun c => nc ((v.kind j) ▸ c)
    have ni : ¬closed (G.kind i) := fun c => nj ((h.kind p) ▸ c)
    have a := rigid_injective d eq.symm ni
    subst i'
    exact congrArg (π e) (h.right p q nj)

def normal (d : Enumeration G) (a : Covers G alphabet) (root : N) :=
  canonical (d.quotient (minimal d) a) (π d root)

theorem normal_of_match (d : Enumeration G) (e : Enumeration H)
    (a : Covers G alphabet) (b : Covers H alphabet)
    (h : Match G H r) {i j} (p : r i j) :
    normal d a i = normal e b j := by
  have m := h.image d e
  refine canonical_of_iso (r := image d e r) ⟨m.kind, ?_, m.step, ?_, ?_⟩ ⟨i, j, p, rfl, rfl⟩
  · intro x y xy
    exact List.filter_congr fun l _ => decide_eq_decide.mpr (m.lists xy l)
  · exact fun u v => irreducible d m.fiber ⟨_, u, v⟩
  · exact fun u v => irreducible e m.symm.fiber ⟨_, u, v⟩

theorem Iso.lists {d : Enumeration G} {e : Enumeration H} (h : Iso d e r)
    {i j} (p : r i j) (l) : G.lists i l ↔ H.lists j l := by
  rw [← d.labels, ← e.labels, h.keys p]

theorem normal_iff (d : Enumeration G) (e : Enumeration H)
    (a : Covers G alphabet) (b : Covers H alphabet) (i : N) (j : M) :
    normal d a i = normal e b j ↔ ∃ r, Match G H r ∧ r i j := by
  constructor
  · intro eq
    obtain ⟨r, iso, related⟩ := (canonical_iff_iso _ _ _ _).mp eq
    have u : Exact G (reduced d) (π d) := (coarsest d).exact
    have v : Exact H (reduced e) (π e) := (coarsest e).exact
    let t (x : N) (y : M) := r (π d x) (π e y)
    have labels {x y} (xy : t x y) (l) : G.lists x l ↔ H.lists y l :=
      (u.lists x l).trans ((iso.lists xy l).trans (v.lists y l).symm)
    refine ⟨t, ⟨?_, labels, ?_, ?_, ?_⟩, related⟩
    · intro x y xy
      exact (u.kind x).trans ((iso.kind xy).trans (v.kind y).symm)
    · intro x y xy l m
      unfold t
      rw [u.child x l m, v.child y l ((labels xy l).mp m)]
      exact iso.step xy l ((u.lists x l).mp m)
    · exact fun p q => rigid_injective d (iso.left p q)
    · exact fun p q => rigid_injective e (iso.right p q)
  · rintro ⟨_, h, p⟩
    exact normal_of_match d e a b h p

/-- Compose the reference algorithms, with a contradiction distinct from
    every result, including a graph with an uninhabited root. -/
def bind (d : Enumeration G) (a : Covers G alphabet) (eqs : List (N × N)) (root : N) :
    Option (List Row) :=
  let s := drain d (discrete N) eqs
  if Compatible G s then
    some (normal (d.quotient s a) a.merged (Quotient.mk s root))
  else none

theorem reject_iff (d : Enumeration G) (a : Covers G alphabet) (eqs : List (N × N))
    (i : N) (w : WellFormed G) :
    bind d a eqs i = none ↔
      ¬∃ (T : Type) (U : Graph T) (f : N → T), WellFormed U ∧ Solves G eqs U f := by
  simp only [bind, worklist, solvable_iff w]
  split <;> simp_all

theorem bind_eq_iff (d : Enumeration G) (e : Enumeration H)
    (a : Covers G alphabet) (b : Covers H alphabet) (xs : List (N × N)) (ys : List (M × M))
    (i : N) (j : M) (ok : Compatible G (least G xs)) (ok' : Compatible H (least H ys)) :
    bind d a xs i = bind e b ys j ↔
      ∃ r, Match (merged G (least G xs)) (merged H (least H ys)) r ∧
           r (Quotient.mk (least G xs) i) (Quotient.mk (least H ys) j) := by
  unfold bind
  rw [worklist, worklist]
  simp only [if_pos ok, if_pos ok', Option.some.injEq]
  exact normal_iff _ _ _ _ _ _

#print axioms normal_iff
#print axioms reject_iff
#print axioms bind_eq_iff
end
end Pattern
