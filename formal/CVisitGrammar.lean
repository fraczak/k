/- K_VISIT. The input is the encoding of a finite value in the original
   ordered rows. The derivation records all calls, before memoization. -/
import formal.CParseVisit
import formal.BoundaryGrammar

namespace Pattern.CBind.Arena.Visit
open ProductEnvelope (Kind Value Visits WireFits)
open FactorHandles (Bits)
open Boundary (levels ordinal)
open Boundary.C (number digits)

variable {I : Type}

abbrev Program (I : Type) := I → List (List I)

-- k_define with no second node. A zero-arm rule cannot accept a value.
def compile (rows : I → Row I) (i : I) : List (List I) :=
  match (rows i).kind with
  | .any => []
  | .openProduct | .closedProduct => [(rows i).edges.map Prod.snd]
  | .openUnion | .closedUnion => (rows i).edges.map (fun e => [e.2])

def select (arms : List (List I)) (b : Bits) : Option (List I × Bits) :=
  let w := levels arms.length arms.length
  if b.length < w then none
  else arms[number (b.take w)]?.map fun xs => (xs,b.drop w)

theorem number_digits {i w : Nat} (lt : i < 2^w) : number (digits i w) = i := by
  induction w generalizing i with
  | zero =>
    have : i = 0 := by simpa using lt
    subst i
    rfl
  | succ w ih =>
    have small := ih (i := i/2) (by rw [Nat.pow_succ] at lt; omega)
    unfold number digits at *
    rw [List.range_succ_eq_map,List.reverse_cons,← List.map_reverse,List.map_append,
      List.map_map,List.foldl_append]
    simp only [Function.comp_def,Nat.testBit_succ,small,List.map_cons,List.map_nil,
      List.foldl_cons,List.foldl_nil,Nat.testBit_zero]
    by_cases h : i % 2 = 1 <;> simp [h] <;> omega

theorem select_ordinal {arms : List (List I)} {i : Nat} {xs : List I}
    (hit : arms[i]? = some xs) (tail : Bits) :
    select arms (ordinal i arms.length ++ tail) = some (xs,tail) := by
  have lt := List.getElem?_eq_some_iff.mp hit |>.choose
  have bound := (Boundary.levels_le arms.length arms.length _ (Nat.le_refl _)).mp
    (Nat.le_refl _)
  have ok : number (ordinal i arms.length) = i := number_digits (Nat.lt_of_lt_of_le lt bound)
  have len : (ordinal i arms.length).length = levels arms.length arms.length :=
    by simp [ordinal]
  unfold select
  simp [← len,ok,hit]

-- The encoder uses row order even if the value enumerates fields differently.
-- Only its restriction to WireFits is used.
def payload (rows : I → Row I) (v : Value) (i : I) : Bits :=
  match v with
  | .product ls get => (rows i).edges.flatMap fun e =>
      if h : e.1 ∈ ls then payload rows (get e.1 h) e.2 else []
  | .variant l x => ordinal ((labels (rows i).edges).idxOf l) (rows i).edges.length ++
      payload rows x ((graph rows).child i l)
termination_by structural v

inductive Walk (t : Program I) : List I → Bits → Bits → List I → Prop where
  | nil {b} : Walk t [] b b []
  | call {i b body c mid inside rest tail after} :
      select (t i) b = some (body,c) → Walk t body c mid inside →
      Walk t rest mid tail after → Walk t (i::rest) b tail (i::(inside ++ after))

variable {t : Program I} {i : I} {xs ys path more : List I} {b c mid tail : Bits}

theorem Walk.one (read : select (t i) b = some (xs,c)) (sub : Walk t xs c mid path) :
    Walk t [i] b mid (i::path) := by
  simpa using Walk.call read sub .nil

theorem Walk.append (p : Walk t xs b mid path) (q : Walk t ys mid tail more) :
    Walk t (xs ++ ys) b tail (path ++ more) := by
  induction p with
  | nil => exact q
  | call read sub _ _ ih => simpa using Walk.call read sub (ih q)

theorem fields (es : Edges I) (bits : String × I → Bits) (P : String × I → I → Prop)
    (each : ∀ e ∈ es, ∀ suffix, ∃ log, Walk t [e.2] (bits e ++ suffix) suffix log ∧
      ∀ j, j ∈ log ↔ P e j) (tail : Bits) :
    ∃ log, Walk t (es.map Prod.snd) (es.flatMap bits ++ tail) tail log ∧
      ∀ j, j ∈ log ↔ ∃ e ∈ es, P e j := by
  induction es with
  | nil => exact ⟨[],.nil,by simp⟩
  | cons e es ih =>
    obtain ⟨ys,q,qmem⟩ := ih fun f h => each f (by simp [h])
    obtain ⟨xs,p,pmem⟩ := each e (by simp) (es.flatMap bits ++ tail)
    exact ⟨xs ++ ys,by simpa using p.append q,by simp [pmem,qmem]⟩

theorem indexed {es : Edges I} {l : String} (mem : l ∈ labels es) :
    ∃ j, es[(labels es).idxOf l]? = some (l,j) := by
  induction es with
  | nil => contradiction
  | cons e es ih =>
    by_cases eq : e.1 = l
    · exact ⟨e.2,by simp [labels,← eq]⟩
    obtain ⟨j,h⟩ := ih (by simpa [labels,Ne.symm eq] using mem)
    have different : (e.1 == l) = false := beq_eq_false_iff_ne.mpr eq
    exact ⟨j,by simpa [labels,List.idxOf_cons,different] using h⟩

theorem traversal {rows : I → Row I} (unique : ∀ i, (labels (rows i).edges).Nodup)
    {root : I} {v : Value} (wire : WireFits (graph rows) root v) (tail : Bits) :
    ∃ log, Walk (compile rows) [root] (payload rows v root ++ tail) tail log ∧
      ∀ j, j ∈ log ↔ Visits (graph rows) root v j := by
  induction wire generalizing tail with
  | @variant i l x kind edge _ ih =>
    obtain ⟨k,hit⟩ := indexed (es := (rows i).edges) edge
    have child : (graph rows).child i l = k := by
      simp [graph,lookup_mem (unique i) (List.mem_of_getElem? hit)]
    have arm : (compile rows i)[(labels (rows i).edges).idxOf l]? =
        some [(graph rows).child i l] := by
      change (rows i).kind = .openUnion ∨ (rows i).kind = .closedUnion at kind
      rcases kind with h|h <;> simp [compile,h,List.getElem?_map,hit,child]
    obtain ⟨log,p,seen⟩ := ih tail
    have arity : (compile rows i).length = (rows i).edges.length := by
      change (rows i).kind = .openUnion ∨ (rows i).kind = .closedUnion at kind
      rcases kind with h|h <;> simp [compile,h]
    have step := select_ordinal arm (payload rows x ((graph rows).child i l) ++ tail)
    rw [arity,← List.append_assoc] at step
    refine ⟨i::log,.one step p,?_⟩
    intro j
    rw [List.mem_cons,seen]
    constructor
    · rintro (rfl|h)
      · exact .root
      exact .tag h
    intro v
    cases v with
    | root => exact .inl rfl
    | tag h => exact .inr h
  | @product i ls get kind exactFields _ ih =>
    let bits (e : String × I) :=
      if h : e.1 ∈ ls then payload rows (get e.1 h) e.2 else []
    let P (e : String × I) (j : I) :=
      ∃ h : e.1 ∈ ls, Visits (graph rows) ((graph rows).child i e.1) (get e.1 h) j
    have each : ∀ e ∈ (rows i).edges, ∀ suffix, ∃ log,
        Walk (compile rows) [e.2] (bits e ++ suffix) suffix log ∧
        ∀ j, j ∈ log ↔ P e j := by
      rintro ⟨l,k⟩ mem suffix
      have hl := (exactFields l).mpr (List.mem_map_of_mem (f := Prod.fst) mem)
      have child : (graph rows).child i l = k := by simp [graph,lookup_mem (unique i) mem]
      obtain ⟨log,p,seen⟩ := ih l hl suffix
      exact ⟨log,by simpa [bits,hl,child] using p,by simp [P,hl,seen]⟩
    obtain ⟨log,p,seen⟩ := fields (rows i).edges bits P each tail
    have arm : compile rows i = [(rows i).edges.map Prod.snd] := by
      change (rows i).kind = .openProduct ∨ (rows i).kind = .closedProduct at kind
      rcases kind with h|h <;> simp [compile,h]
    refine ⟨i::log,.one (by rw [arm]; rfl) p,?_⟩
    intro j
    rw [List.mem_cons,seen]
    constructor
    · rintro (rfl|⟨e,_,h,v⟩)
      · exact .root
      exact .field h v
    intro v
    cases v with
    | root => exact .inl rfl
    | @field _ _ _ l _ h v =>
      obtain ⟨e,mem,eq⟩ := List.mem_map.mp ((exactFields l).mp h)
      subst l
      exact .inr ⟨e,mem,h,v⟩

#print axioms number_digits
#print axioms traversal
end Pattern.CBind.Arena.Visit
