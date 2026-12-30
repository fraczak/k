/- The entry to k_bind. Its local work vector starts empty. The two
   arguments are original node pointers in an already decoded graph. -/
import formal.CBindLoop
import formal.CBindResult

namespace Pattern.CBind.Arena.Loop
open Vec ProductEnvelope

variable {I N : Type} {env : Context I} {a : Reps I N} {m t : State}
  {d : Nodes I} {rows : I → Row I} {s : Store I} {v : Desc} {jobs : Jobs I}

def initial (m : State) (d : Nodes I) : Reps I I :=
  ⟨m,d,id,fun _ => none,id⟩

-- Interface to the parser. In particular, every active target is an
-- original node, even if the value of the target index is now unused.
structure Decoded (env : Context I) (m : State) (d : Nodes I) (rows : I → Row I) : Prop where
  ready : Ready m d
  off : d.off = 24
  size : ∀ i, (d.obj i).size = 40
  null : ∀ i, word m.bytes (d.slot i) 8 = 0
  kinds : ∀ i, word m.bytes (d.obj i).ptr 4 = tag (rows i).kind
  addresses : Addressed env (initial m d) Vec.empty
  vectors : ∀ i, RowAt env m Vec.empty (d.obj i) (rows i)
  normal : ∀ i, Normal (rows i)

theorem decoded (h : Decoded env m d rows) :
    Inv env (initial m d) Vec.empty (CBind.start rows) [] :=
  ⟨start_ok h.ready h.off h.null h.kinds,h.size,h.addresses,h.vectors,h.normal,Vec.start _ _⟩

def arguments (d : Nodes I) (x y : I) (k : Nat) :=
  if k < 8 then byte (d.obj x).ptr k else byte (d.obj y).ptr (k-8)

theorem arguments_ok (h : Decoded env m d rows) (x y : I) :
    (pairs env.node).decode (window (arguments d x y) 0 16) = some (x,y) := by
  have left : word (window (arguments d x y) 0 16) 0 8 = (d.obj x).ptr := by
    apply word_load (addressable h.ready.valid (h.ready.live x))
    intro i hi
    simp [window,arguments,hi,show i < 16 by omega]
  have right : word (window (arguments d x y) 0 16) 8 8 = (d.obj y).ptr := by
    apply word_load (addressable h.ready.valid (h.ready.live y))
    intro i hi
    simp [window,arguments,show 8+i < 16 by omega,show ¬ 8+i < 8 by omega,show 8+i-8 = i by omega]
  have addr (i : I) : env.node (d.obj i).ptr = some i := (h.addresses.2.1 _ i).mpr rfl
  simp [pairs,left,right,addr]

theorem seed {x y : I} (h : Decoded env m d rows)
    (push : Push (pairs env.node) m Vec.empty (x,y) t v) :
    Inv env (initial t d) v (CBind.start rows) [(x,y)] := by
  have old := decoded h
  have saved (b : Block) (liveB : b ∈ m.blocks) : Outside t v b ∧ Same m t b ∧ t.epoch = m.epoch := by
    apply push_outside h.ready.valid old.stack push
    refine ⟨liveB,?_⟩
    intro e
    have pos := (h.ready.valid.owned b liveB).1
    rw [e] at pos
    exact Nat.lt_irrefl 0 pos
  obtain ⟨valid,stack,_,_⟩ := add_ok h.ready.valid old.stack (Vec.start (pairs env.node) m)
    (fun pos => (Nat.lt_irrefl 0 pos).elim) push
  have keep : Preserves m t :=
    ⟨(saved _ (h.ready.live x)).2.2,fun b l => (saved b l).1.1,fun b l => (saved b l).2.1⟩
  have fr : Frame d m Vec.empty t v :=
    ⟨keep.epoch,fun b l => (saved b l.1).1,fun b l q hit _ => keep.frame _ l.1 q hit⟩
  exact ⟨keep_reps old.reps valid keep,h.size,
    addresses_kept (p := initial t d) old fr (fun _ f => f.2) (fun _ => rfl),
    row_kept (a := initial m d) old fr,h.normal,stack⟩

-- Name each surviving class by the address returned by k_find.
def ptr (a : Reps I N) (i : I) := (a.nodes.obj (a.lead i)).ptr
def RootsAt (a : Reps I N) := {q : Nat // ∃ i, ptr a i = q}
def project (a : Reps I N) (i : I) : RootsAt a := ⟨ptr a i,i,rfl⟩
noncomputable def pick (a : Reps I N) (q : RootsAt a) := Classical.choose q.property
noncomputable def atRoot (a : Reps I N) (s : Store I) (q : RootsAt a) :=
  rename (project a) (s.atNode (pick a q))

theorem classes (h : Represents a s) (i j : I) :
    project a i = project a j ↔ s.rep i = s.rep j := by
  rw [← h.classes]
  exact ⟨fun e => (layout h.ready).unique _ _ (congrArg Subtype.val e),
    fun e => Subtype.ext (congrArg (fun x => (a.nodes.obj x).ptr) e)⟩

def Stable (s : Store I) := ∀ i, s.rep (s.rep i) = s.rep i

theorem roots (h : Represents a s) (stable : Stable s) :
    Image s (atRoot a s) (project a) (pick a) := by
  have onto (q : RootsAt a) : project a (pick a q) = q :=
    Subtype.ext (Classical.choose_spec q.property)
  have back (i) := (classes h _ _).mp (onto (project a i))
  exact ⟨onto,fun i => (classes h _ _).mpr (stable i),back,
    fun i => by simp only [atRoot,Store.atNode,back]⟩

theorem unique {r : Row I} (ok : Normal r) : (labels r.edges).Nodup :=
  ok.1.imp (S := (· ≠ ·)) (by intro a b lt e; subst b; exact String.lt_irrefl a lt)

theorem principal {eqs : Jobs I} (h : Inv env a v s []) (stable : Stable s)
    (normal : ∀ i, Normal (rows i))
    (ok : Correct (CBind.start rows) eqs (.solved s)) :
    Principal (graph rows) eqs (graph (atRoot a s)) (project a) := by
  apply (roots h.reps stable).principal
  · intro j
    simpa [atRoot,labels,rename,Function.comp_def] using unique (h.normal (pick a j))
  · intro T U f
    exact (initial_iff (fun i => unique (normal i)) eqs U f).trans (ok U f)

variable [DecidableEq I]

theorem stable_link (h : Stable s) (i j : I) (r : Row I) : Stable (link s i j r) := by
  intro z
  by_cases eq : s.rep z = s.rep i
  · by_cases same : s.rep j = s.rep i <;> simp [link,h _,eq,same]
  · simp [link,h _,eq]

theorem stable_run {out : Store I} {n : Nat} (h : Stable s)
    (solved : run n s jobs = .solved out) : Stable out := by
  induction n generalizing s jobs with
  | zero =>
    cases jobs <;> simp [run] at solved
    exact solved ▸ h
  | succ n ih =>
    cases jobs with
    | nil => simp [run] at solved; exact solved ▸ h
    | cons pair tail =>
      obtain ⟨x,y⟩ := pair
      rw [run] at solved
      split at solved
      · exact ih h solved
      split at solved
      · contradiction
      · exact ih (stable_link h _ _ _) solved

def Answer (env : Context I) (rows : I → Row I) (jobs : Jobs I) : Result I → Prop
  | .timeout => False
  | .rejected => ∀ {T : Type} (U : Graph T) (f : I → T), ¬ Solves (graph rows) jobs U f
  | .solved out => ∀ {M : Type} {p : Reps I M} {w}, Inv env p w out [] →
      Principal (graph rows) jobs (graph (atRoot p out)) (project p)

-- Independent of the choice of base for the first K_ADD and all later
-- page refills. Checks provides the terminal invariant used by Answer.
theorem bind (h : Decoded env m d rows) (finite : Enumeration (graph rows)) (x y : I) :
    ∃ limit, ∀ n ≥ limit,
      let r := run n (CBind.start rows) [(x,y)]
      Answer env rows [(x,y)] r ∧
      ∀ base, Room (pairs env.node) m Vec.empty base →
        let init := add (pairs env.node) m Vec.empty base (arguments d x y)
        Checks env r n (initial init.1 d) init.2 (CBind.start rows) [(x,y)] := by
  obtain ⟨limit,stop⟩ := terminates finite (CBind.start rows) [(x,y)]
  refine ⟨limit,?_⟩
  intro n enough
  have ends := stop n enough
  have ok := run_ok n (CBind.start rows) [(x,y)]
  constructor
  · cases e : run n (CBind.start rows) [(x,y)] with
    | timeout => exact (ends e).elim
    | rejected =>
      rw [e] at ok
      exact fun U f sol => ok U f ((initial_iff (fun i => unique (h.normal i)) _ U f).mp sol)
    | solved out =>
      rw [e] at ok
      exact fun terminal => principal terminal (stable_run (fun _ => rfl) e) h.normal ok
  · intro base room
    apply loop env n _ ends
    exact seed h ⟨⟨base,arguments d x y,room,arguments_ok h x y,rfl⟩⟩

#print axioms seed
#print axioms principal
#print axioms bind
end Pattern.CBind.Arena.Loop
