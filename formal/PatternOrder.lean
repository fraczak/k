/- First-visit depth-first order on finite graphs. The key lists give
   the common deterministic label order. They need not order node IDs. -/
import formal.PatternMinimization

namespace Pattern
open ProductEnvelope
open scoped Classical
noncomputable section

variable {N M : Type} {G : Graph N} {H : Graph M}

def children (d : Enumeration G) (i : N) :=
  (d.keys i).map (G.child i)

inductive Reach (g : Graph N) (root : N) : N → Prop where
  | root : Reach g root root
  | step {i a} : Reach g root i → g.lists i a → Reach g root (g.child i a)

def unseen (d : Enumeration G) (seen : List N) :=
  weight d.nodes fun i => i ∉ seen

theorem unseen_lt (d : Enumeration G) {xs : List N} {i : N} (h : i ∉ xs) :
    unseen d (xs ++ [i]) < unseen d xs :=
  shrinks (fun _ m l => m (List.mem_append_left _ l)) (d.allNodes i) (by simp) h

def dfs (d : Enumeration G) (seen todo : List N) : List N :=
  match todo with
  | [] => seen
  | i :: rest =>
    if i ∈ seen then dfs d seen rest
    else dfs d (seen ++ [i]) (children d i ++ rest)
termination_by (unseen d seen, todo.length)
decreasing_by
  · exact Prod.Lex.right _ (Nat.lt_succ_self _)
  · exact Prod.Lex.left _ _ (unseen_lt d ‹_›)

def order (d : Enumeration G) (root : N) := dfs d [] [root]

theorem dfs_extends (d : Enumeration G) (seen todo : List N) :
    ∃ more, dfs d seen todo = seen ++ more := by
  fun_induction dfs d seen todo with
  | case1 => rw [dfs]; exact ⟨[], by simp⟩
  | case2 _ _ _ h ih => rw [dfs, if_pos h]; exact ih
  | case3 _ i _ h ih =>
    obtain ⟨more, e⟩ := ih
    rw [dfs, if_neg h, e]
    exact ⟨i :: more, by simp⟩

theorem root_first (d : Enumeration G) (root : N) :
    (order d root)[0]? = some root := by
  unfold order
  rw [dfs, if_neg (by simp)]
  obtain ⟨more, e⟩ := dfs_extends d ([] ++ [root]) (children d root ++ [])
  rw [e]
  simp

structure Frontier (g : Graph N) (root : N) (seen todo : List N) : Prop where
  once : seen.Nodup
  sound : ∀ i, i ∈ seen ∨ i ∈ todo → Reach g root i
  start : root ∈ seen ∨ root ∈ todo
  next : ∀ i ∈ seen, ∀ a, g.lists i a → g.child i a ∈ seen ∨ g.child i a ∈ todo

theorem dfs_complete (d : Enumeration G) (root : N) (seen todo : List N)
    (h : Frontier G root seen todo) : Frontier G root (dfs d seen todo) [] := by
  fun_induction dfs d seen todo with
  | case1 => rw [dfs]; exact h
  | case2 seen i rest old ih =>
    rw [dfs, if_pos old]
    have same (j) : (j ∈ seen ∨ j ∈ i :: rest) ↔ (j ∈ seen ∨ j ∈ rest) := by
      simp only [List.mem_cons]
      constructor
      · rintro (m|rfl|m)
        · exact .inl m
        · exact .inl old
        · exact .inr m
      · exact fun e => e.imp_right Or.inr
    exact ih ⟨h.once, fun j e => h.sound j ((same j).mpr e), (same _).mp h.start,
      fun j hj a l => (same _).mp (h.next j hj a l)⟩
  | case3 seen i rest fresh ih =>
    rw [dfs, if_neg fresh]
    have keep (j) : (j ∈ seen ∨ j ∈ i :: rest) →
        j ∈ seen ++ [i] ∨ j ∈ children d i ++ rest := by
      simp only [List.mem_append, List.mem_singleton, List.mem_cons, List.not_mem_nil, or_false]
      exact fun e => e.elim (fun m => .inl (.inl m))
        (fun m => m.elim (fun eq => .inl (.inr eq)) (fun r => .inr (.inr r)))
    refine ih ⟨?_, ?_, keep _ h.start, ?_⟩
    · rw [List.Nodup, List.pairwise_append]
      refine ⟨h.once, by simp, ?_⟩
      intro a ha b hb
      obtain rfl := List.mem_singleton.mp hb
      exact fun eq => fresh (eq ▸ ha)
    · intro j hj
      simp only [List.mem_append, List.mem_singleton] at hj
      rcases hj with (m|rfl)|(m|m)
      · exact h.sound j (.inl m)
      · exact h.sound _ (.inr (by simp))
      · obtain ⟨a, ha, rfl⟩ := List.mem_map.mp m
        exact .step (h.sound i (.inr (by simp))) ((d.labels i a).mp ha)
      · exact h.sound j (.inr (List.mem_cons_of_mem _ m))
    · intro j hj a l
      rcases List.mem_append.mp hj with m|m
      · exact keep _ (h.next j m a l)
      · obtain rfl := List.mem_singleton.mp m
        exact .inr (List.mem_append_left _ (List.mem_map.mpr ⟨a, (d.labels _ a).mpr l, rfl⟩))

theorem traversal (d : Enumeration G) (root : N) :
    (order d root).Nodup ∧ ∀ i, i ∈ order d root ↔ Reach G root i := by
  have h : Frontier G root (order d root) [] := dfs_complete d root [] [root] (by
    constructor
    · simp
    · intro i hi
      simp at hi
      exact hi.symm ▸ Reach.root
    · simp
    · simp)
  refine ⟨h.once, fun i => ⟨fun m => h.sound i (.inl m), ?_⟩⟩
  intro r
  induction r with
  | root => exact h.start.resolve_right (by simp)
  | step _ l ih => exact (h.next _ ih _ l).resolve_right (by simp)

/-- First index. Only called at members for a canonical result. -/
def idx (i : N) : List N → Nat
  | [] => 0
  | j :: xs => if i = j then 0 else idx i xs + 1

theorem idx_get {i : N} {xs : List N} (h : i ∈ xs) : xs[idx i xs]? = some i := by
  induction xs with
  | nil => contradiction
  | cons j xs ih =>
    rw [idx]
    split
    · subst i; rfl
    · rw [List.getElem?_cons_succ]
      exact ih ((List.mem_cons.mp h).resolve_left ‹_›)

theorem get_idx {i : N} {xs : List N} {n : Nat} (h : xs.Nodup) (e : xs[n]? = some i) :
    idx i xs = n := by
  induction xs generalizing n with
  | nil => simp at e
  | cons j xs ih =>
    obtain ⟨fresh, nd⟩ := List.nodup_cons.mp h
    cases n with
    | zero => simp at e; simp [idx, e]
    | succ n =>
      rw [List.getElem?_cons_succ] at e
      have ne : i ≠ j := by
        intro eq
        exact fresh (eq ▸ List.mem_iff_getElem?.mpr ⟨_, e⟩)
      rw [idx, if_neg ne, ih nd e]

abbrev Row := Kind × List (String × Nat)

def row (d : Enumeration G) (xs : List N) (i : N) : Row :=
  (G.kind i, (d.keys i).map fun a => (a, idx (G.child i a) xs))

def canonical (d : Enumeration G) (root : N) :=
  (order d root).map (row d (order d root))

/-- A partial bijection taking roots to roots and preserving outgoing
    edges covers the reachable subgraphs in both directions. -/
structure Iso (d : Enumeration G) (e : Enumeration H) (r : N → M → Prop) : Prop where
  kind : ∀ {i j}, r i j → G.kind i = H.kind j
  keys : ∀ {i j}, r i j → d.keys i = e.keys j
  step : ∀ {i j}, r i j → ∀ a, G.lists i a → r (G.child i a) (H.child j a)
  left : ∀ {i j k}, r i k → r j k → i = j
  right : ∀ {i j k}, r i j → r i k → j = k

inductive Aligned (r : N → M → Prop) : List N → List M → Prop where
  | nil : Aligned r [] []
  | cons {i j xs ys} : r i j → Aligned r xs ys → Aligned r (i :: xs) (j :: ys)

variable {r : N → M → Prop} {d : Enumeration G} {e : Enumeration H}

theorem Aligned.append {xs ys as bs} (a : Aligned r xs ys) (b : Aligned r as bs) :
    Aligned r (xs ++ as) (ys ++ bs) := by
  induction a with
  | nil => exact b
  | cons h _ ih => exact .cons h ih

theorem Aligned.mem (s : Iso d e r) {xs ys i j} (a : Aligned r xs ys) (h : r i j) :
    i ∈ xs ↔ j ∈ ys := by
  induction a with
  | nil => simp
  | cons b _ ih =>
    rw [List.mem_cons, List.mem_cons, ih]
    exact or_congr ⟨fun eq => s.right h (eq.symm ▸ b), fun eq => s.left h (eq.symm ▸ b)⟩ Iff.rfl

theorem Aligned.index (s : Iso d e r) {xs ys i j} (a : Aligned r xs ys) (h : r i j) :
    idx i xs = idx j ys := by
  induction a with
  | nil => rfl
  | @cons x y xs ys b _ ih =>
    have same : i = x ↔ j = y :=
      ⟨fun eq => s.right h (eq.symm ▸ b), fun eq => s.left h (eq.symm ▸ b)⟩
    simp only [idx, same, ih]

theorem Aligned.maps {A : Type} {f : A → N} {g : A → M} {xs : List A}
    (h : ∀ a ∈ xs, r (f a) (g a)) : Aligned r (xs.map f) (xs.map g) := by
  induction xs with
  | nil => exact .nil
  | cons a xs ih =>
    exact .cons (h a (by simp)) (ih (fun x hx => h x (List.mem_cons_of_mem _ hx)))

theorem Aligned.map_eq {A : Type} {xs ys} (a : Aligned r xs ys) (f : N → A) (g : M → A)
    (h : ∀ i j, r i j → f i = g j) : xs.map f = ys.map g := by
  induction a with
  | nil => rfl
  | cons b _ ih => rw [List.map_cons, List.map_cons, h _ _ b, ih]

theorem dfs_aligned (s : Iso d e r) (xs todo : List N) {ys rest}
    (seen : Aligned r xs ys) (work : Aligned r todo rest) :
    Aligned r (dfs d xs todo) (dfs e ys rest) := by
  fun_induction dfs d xs todo generalizing ys rest with
  | case1 => cases work; rw [dfs, dfs]; exact seen
  | case2 xs i todo h ih =>
    cases work with
    | cons p ps =>
      rw [dfs, if_pos h, dfs, if_pos ((seen.mem s p).mp h)]
      exact ih seen ps
  | case3 xs i todo fresh ih =>
    cases work with
    | @cons _ j _ _ p ps =>
      rw [dfs, if_neg fresh, dfs, if_neg (mt (seen.mem s p).mpr fresh)]
      have a : Aligned r (children d i) (children e j) := by
        unfold children
        rw [← s.keys p]
        exact Aligned.maps fun l hl => s.step p l ((d.labels i l).mp hl)
      exact ih (seen.append (.cons p .nil)) (a.append ps)

theorem canonical_of_iso (s : Iso d e r) {i j} (p : r i j) :
    canonical d i = canonical e j := by
  have a : Aligned r (order d i) (order e j) := dfs_aligned s [] [i] .nil (.cons p .nil)
  apply a.map_eq
  intro x y xy
  unfold row
  rw [s.kind xy, ← s.keys xy]
  exact congrArg _ (List.map_congr_left fun l hl =>
    congrArg (Prod.mk l) (a.index s (s.step xy l ((d.labels x l).mp hl))))

theorem child_mem {i root : N} {a} (h : i ∈ order d root) (l : G.lists i a) :
    G.child i a ∈ order d root :=
  ((traversal d root).2 _).mpr (.step (((traversal d root).2 _).mp h) l)

/-- Reading a numbered row and following any listed edge recovers the
    corresponding original node, including for back edges. -/
theorem numbering (d : Enumeration G) (root : N) :
    idx root (order d root) = 0 ∧ ∀ i, Reach G root i →
      (canonical d root)[idx i (order d root)]? = some (row d (order d root) i) ∧
      ∀ a, G.lists i a →
        (order d root)[idx (G.child i a) (order d root)]? = some (G.child i a) := by
  refine ⟨get_idx (traversal d root).1 (root_first d root), ?_⟩
  intro i r
  have mem := ((traversal d root).2 i).mpr r
  refine ⟨?_, fun _ l => idx_get (child_mem mem l)⟩
  rw [canonical, List.getElem?_map, idx_get mem]
  rfl

theorem canonical_iff_iso (d : Enumeration G) (e : Enumeration H) (i : N) (j : M) :
    canonical d i = canonical e j ↔ ∃ r, Iso d e r ∧ r i j := by
  constructor
  · intro eq
    let xs := order d i
    let ys := order e j
    let t (x : N) (y : M) := ∃ n : Nat, xs[n]? = some x ∧ ys[n]? = some y
    have rows {x y} (h : t x y) : row d xs x = row e ys y := by
      obtain ⟨n, hx, hy⟩ := h
      have z := congrArg (fun a => a[n]?) eq
      change (xs.map (row d xs))[n]? = (ys.map (row e ys))[n]? at z
      rw [List.getElem?_map, List.getElem?_map, hx, hy] at z
      exact Option.some.inj z
    have keys {x y} (h : t x y) : d.keys x = e.keys y := by
      have z := congrArg (fun a : Row => a.2.map Prod.fst) (rows h)
      simpa [row, List.map_map, Function.comp_def] using z
    refine ⟨t, ⟨fun h => congrArg Prod.fst (rows h), keys, ?_, ?_, ?_⟩,
      0, root_first d i, root_first e j⟩
    · intro x y h a l
      have k := keys h
      have z := congrArg Prod.snd (rows h)
      simp only [row, ← k] at z
      have u : idx (G.child x a) xs = idx (H.child y a) ys :=
        congrArg Prod.snd (List.map_inj_left.mp z a ((d.labels x a).mpr l))
      obtain ⟨n, hx, hy⟩ := h
      have l' : H.lists y a := (e.labels y a).mp (k ▸ (d.labels x a).mpr l)
      refine ⟨idx (G.child x a) xs, idx_get (child_mem (List.mem_iff_getElem?.mpr ⟨n, hx⟩) l), ?_⟩
      rw [u]
      exact idx_get (child_mem (List.mem_iff_getElem?.mpr ⟨n, hy⟩) l')
    · rintro x y z ⟨m, hx, hm⟩ ⟨n, hy, hn⟩
      have mn := (get_idx (traversal e j).1 hm).symm.trans (get_idx (traversal e j).1 hn)
      subst n
      exact Option.some.inj (hx.symm.trans hy)
    · rintro x y z ⟨m, hm, hy⟩ ⟨n, hn, hz⟩
      have mn := (get_idx (traversal d i).1 hm).symm.trans (get_idx (traversal d i).1 hn)
      subst n
      exact Option.some.inj (hy.symm.trans hz)
  · rintro ⟨_, s, p⟩
    exact canonical_of_iso s p

#print axioms traversal
#print axioms numbering
#print axioms canonical_iff_iso
end
end Pattern
