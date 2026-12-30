/- Validate a complete observation of k_bind, before minimization.
   The representative numbers are assigned by pointer identity in C.
   Validation is invariant under bijective renumbering of these pointers. -/
import formal.CBind
import formal.PatternMinimization

namespace Pattern.CBind
open ProductEnvelope
variable {N M T : Type}

def rename (p : N → M) (r : Row N) : Row M :=
  ⟨r.kind,r.edges.map fun e => (e.1,p e.2)⟩

theorem rename_iff (p : N → M) (r : Row N) (U : Graph T) (u : M → T) (z : T) :
    Allows U u z (rename p r) ↔ Allows U (u ∘ p) z r := by
  simp only [Allows,Requires,rename,labels,List.forall_mem_map,List.map_map,Function.comp_def]

-- p is the observed map on all original nodes, including unused ports.
-- pick gives one original node per observed representative.
structure Image (s : Store N) (h : M → Row M) (p : N → M) (pick : M → N) : Prop where
  onto : ∀ j, p (pick j) = j
  forward : ∀ i, p (s.rep i) = p i
  backward : ∀ i, s.rep (pick (p i)) = s.rep i
  rows : ∀ i, rename p (s.atNode i) = h (p i)

def Principal (G : Graph N) (jobs : Jobs N) (H : Graph M) (p : N → M) :=
  Solves G jobs H p ∧
  ∀ {T : Type} (U : Graph T) (f : N → T), Solves G jobs U f →
    ∃ u : M → T, Hom H U u ∧ (∀ i, u (p i) = f i) ∧
       ∀ v : M → T, (∀ i, v (p i) = f i) → v = u

variable {s : Store N} {p : N → M} {pick : M → N} {g : N → Row N}
  {h : M → Row M} {jobs : Jobs N}

theorem Image.lift (cert : Image s h p pick) (nodup : ∀ j, (labels (h j).edges).Nodup)
    (U : Graph T) (u : M → T) : Sat s [] U (u ∘ p) ↔ Hom (graph h) U u := by
  rw [hom_iff nodup]
  have one (i) : Allows U (u ∘ p) (u (p i)) (s.atNode i) ↔ Allows U u (u (p i)) (h (p i)) :=
    by rw [← cert.rows, rename_iff]
  constructor
  · intro a j
    simpa [cert.onto] using (one (pick j)).mp (a.2.1 _)
  · intro a
    refine ⟨?_, fun i => (one i).mpr (a _), by simp [Agrees]⟩
    intro i j eq
    exact congrArg u ((cert.forward i).symm.trans ((congrArg p eq).trans (cert.forward j)))

theorem Image.principal (cert : Image s h p pick) (nodup : ∀ j, (labels (h j).edges).Nodup)
    (equiv : ∀ {T : Type} (U : Graph T) (f : N → T),
      Solves (graph g) jobs U f ↔ Sat s [] U f) :
    Principal (graph g) jobs (graph h) p := by
  constructor
  · apply (equiv _ _).mpr
    exact (cert.lift nodup _ id).mpr
      ⟨fun _ a => a,fun _ a => a,fun _ a => a,fun _ _ _ a => a,fun _ _ a => a,fun _ _ _ => rfl⟩
  · intro T U f a
    have z := (equiv U f).mp a
    have via (i : N) : (f ∘ pick) (p i) = f i := z.1 _ _ (cert.backward i)
    refine ⟨f ∘ pick, (cert.lift nodup U _).mp ?_, via, ?_⟩
    · rwa [show (f ∘ pick) ∘ p = f from funext via]
    · intro v hv
      funext j
      simpa [cert.onto] using hv (pick j)

theorem Principal.classes {G : Graph N} {H : Graph M} (a : Principal G jobs H p) (i j : N) :
    p i = p j ↔ Forced G jobs i j := by
  refine ⟨?_, a.1.respects⟩
  intro eq
  obtain ⟨u,_,via,_⟩ := a.2 _ _ (Pattern.principal a.1.compatible)
  exact Quotient.exact ((via i).symm.trans ((congrArg u eq).trans (via j)))

theorem kind_eq {k l : Kind} (a : Shape k l) (b : Shape l k) : k = l := by
  cases k <;> cases l <;> simp_all [Shape,Kind.product,Kind.union,closed]

-- Compare the observed graph directly with the existing least quotient.
-- Each map is the unique factorization supplied by the other solution.
theorem Principal.iso {G : Graph N} {H : Graph M} (a : Principal G jobs H p) :
    let s := least G jobs
    ∃ (u : M → Quotient s) (v : Quotient s → M),
      Exact H (merged G s) u ∧ (∀ i, u (p i) = Quotient.mk s i) ∧
      (∀ j, v (u j) = j) ∧ (∀ q, u (v q) = q) := by
  obtain ⟨u,hu,via,_⟩ := a.2 _ _ (Pattern.principal a.1.compatible)
  obtain ⟨v,hv,back,_⟩ := universal a.1
  obtain ⟨w,_,_,uniq⟩ := a.2 _ _ a.1
  have left : v ∘ u = id :=
    (uniq (v ∘ u) (fun i => by simp [via,back])).trans (uniq id (fun _ => rfl)).symm
  have inv (j : M) : v (u j) = j := congrFun left j
  refine ⟨u,v,⟨?_,?_,hu.child⟩,via,inv,?_⟩
  · intro j
    apply kind_eq ⟨hu.prod j,hu.sum j,hu.exactKind j⟩
    simpa only [inv] using (show Shape _ _ from
      ⟨hv.prod (u j),hv.sum (u j),hv.exactKind (u j)⟩)
  · intro j l
    exact ⟨hu.listed j l, fun h => inv j ▸ hv.listed _ l h⟩
  · intro q
    obtain ⟨i,rfl⟩ := Quotient.exists_rep q
    rw [back,via]

theorem Principal.fits {G : Graph N} {H : Graph M} (a : Principal G jobs H p) (i : N) (v : Value) :
    Fits H (p i) v ↔ Fits (merged G (least G jobs)) (Quotient.mk (least G jobs) i) v := by
  obtain ⟨_,_,e,via,_⟩ := a.iso
  rw [← via]
  exact e.fits_iff

def distinct {n : Nat} (g : Fin n → Row (Fin n)) :=
  decide (∀ i, (labels (g i).edges).Nodup)

variable {n m : Nat}

def accept (fuel : Nat) (src : Fin n → Row (Fin n)) (eqs : Jobs (Fin n))
    (out : Fin m → Row (Fin m)) (proj : Fin n → Fin m) (sectionOf : Fin m → Fin n) :=
  distinct src && distinct out &&
  match run fuel (start src) eqs with
  | .solved t =>
    decide (∀ j, proj (sectionOf j) = j) &&
    decide (∀ i, proj (t.rep i) = proj i ∧ t.rep (sectionOf (proj i)) = t.rep i ∧
      rename proj (t.atNode i) = out (proj i))
  | _ => false

def reject (fuel : Nat) (src : Fin n → Row (Fin n)) (eqs : Jobs (Fin n)) :=
  distinct src && match run fuel (start src) eqs with
  | .rejected => true
  | _ => false

variable {fuel : Nat} {src : Fin n → Row (Fin n)} {eqs : Jobs (Fin n)}
  {out : Fin m → Row (Fin m)} {proj : Fin n → Fin m} {sectionOf : Fin m → Fin n}

theorem accepted (ok : accept fuel src eqs out proj sectionOf) :
    Principal (graph src) eqs (graph out) proj := by
  have corr := run_ok fuel (start src) eqs
  cases e : run fuel (start src) eqs <;> rw [e] at corr <;>
    simp only [accept, e, Bool.and_eq_true, decide_eq_true_eq, distinct] at ok
  case solved t =>
    obtain ⟨⟨sg,sh⟩,onto,all⟩ := ok
    have cert : Image t out proj sectionOf :=
      ⟨onto, fun i => (all i).1, fun i => (all i).2.1, fun i => (all i).2.2⟩
    exact cert.principal sh fun U f => (initial_iff sg eqs U f).trans (corr U f)
  all_goals simp at ok

theorem rejected (ok : reject fuel src eqs) (U : Graph T) (f : Fin n → T) :
    ¬Solves (graph src) eqs U f := by
  have corr := run_ok fuel (start src) eqs
  cases e : run fuel (start src) eqs <;> rw [e] at corr <;>
    simp [reject,e,distinct] at ok
  exact fun a => corr U f ((initial_iff ok eqs U f).mp a)

#print axioms accepted
#print axioms Principal.classes
#print axioms Principal.fits
#print axioms rejected
end Pattern.CBind
