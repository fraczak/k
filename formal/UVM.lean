import Std.Tactic.BVDecide

namespace UVM

/- The value-level model abstracts schemas, allocation, and execution of a
   named callee. A caller receives success, ordinary failure, or a stop.
   A stop propagates through ordered choice. -/

inductive Value where
  | product (fields : List (String × Value))
  | variant (tag : String) (payload : Value)

inductive Outcome where
  | ok (value : Value)
  | failed
  | stopped

abbrev Calls := String → Value → Outcome

inductive Primitive where
  | identity
  | unit
  | fail
  | wrap (tag : String)
  | unwrap (tag : String)
  | get (label : String)
  | call (name : String)

def evalPrimitive (calls : Calls) (input : Value) : Primitive → Outcome
  | .identity => .ok input
  | .unit => .ok (.product [])
  | .fail => .failed
  | .wrap tag => .ok (.variant tag input)
  | .unwrap tag =>
    match input with
    | .variant actual payload => if tag = actual then .ok payload else .failed
    | .product _ => .failed
  | .get label =>
    match input with
    | .product fields =>
      match fields.find? (fun field => field.1 == label) with
      | some (_, value) => .ok value
      | none => .failed
    | .variant _ _ => .failed
  | .call name => calls name input

inductive Relation where
  | primitive (op : Primitive)
  | compose (first next : Relation)
  | choice (first fallback : Relation)
  | field (label : String) (value fields : Relation)

def prependField (label : String) (value : Value) : Value → Outcome
  | .product fields => .ok (.product ((label, value) :: fields))
  | .variant _ _ => .failed

def evaluate (calls : Calls) : Relation → Value → Outcome
  | .primitive op, input => evalPrimitive calls input op
  | .compose first next, input =>
    match evaluate calls first input with
    | .ok value => evaluate calls next value
    | .failed => .failed
    | .stopped => .stopped
  | .choice first fallback, input =>
    match evaluate calls first input with
    | .failed => evaluate calls fallback input
    | result => result
  | .field label value fields, input =>
    match evaluate calls value input with
    | .ok value =>
      match evaluate calls fields input with
      | .ok fields => prependField label value fields
      | .failed => .failed
      | .stopped => .stopped
    | .failed => .failed
    | .stopped => .stopped

inductive Code where
  | invoke (op : Primitive)
  | bind (first next : Code)
  | speculate (first retry : Code)
  | construct (label : String) (first remaining : Code)

def lower : Relation → Code
  | .primitive op => .invoke op
  | .compose first next => .bind (lower first) (lower next)
  | .choice first fallback => .speculate (lower first) (lower fallback)
  | .field label value fields => .construct label (lower value) (lower fields)

def resume (onSuccess : Value → Outcome) (onFailure : Unit → Outcome) :
    Outcome → Outcome
  | .ok value => onSuccess value
  | .failed => onFailure ()
  | .stopped => .stopped

def execute (calls : Calls) : Code → Value → (Value → Outcome) →
    (Unit → Outcome) → Outcome
  | .invoke op, input, onSuccess, onFailure =>
    resume onSuccess onFailure (evalPrimitive calls input op)
  | .bind first next, input, onSuccess, onFailure =>
    execute calls first input
      (fun value => execute calls next value onSuccess onFailure) onFailure
  | .speculate first retry, input, onSuccess, onFailure =>
    execute calls first input onSuccess
      (fun _ => execute calls retry input onSuccess onFailure)
  | .construct label first remaining, input, onSuccess, onFailure =>
    execute calls first input (fun value =>
      execute calls remaining input (fun fields =>
        resume onSuccess onFailure (prependField label value fields)) onFailure) onFailure

theorem lowering_preserves_continuations (calls : Calls) (relation : Relation)
    (input : Value) (onSuccess : Value → Outcome) (onFailure : Unit → Outcome) :
    execute calls (lower relation) input onSuccess onFailure =
      resume onSuccess onFailure (evaluate calls relation input) := by
  induction relation generalizing input onSuccess onFailure with
  | primitive op => rfl
  | compose first next ihFirst ihNext =>
    simp only [lower, execute, ihFirst, evaluate]
    cases evaluate calls first input <;> simp [resume, ihNext]
  | choice first fallback ihFirst ihFallback =>
    simp only [lower, execute, ihFirst, evaluate]
    cases evaluate calls first input <;> simp [resume, ihFallback]
  | field label value fields ihValue ihFields =>
    simp only [lower, execute, ihValue, evaluate]
    cases evaluate calls value input <;> simp [resume, ihFields]
    case ok value =>
      cases evaluate calls fields input <;> rfl

theorem lowering_preserves_outcome (calls : Calls) (relation : Relation) (input : Value) :
    execute calls (lower relation) input Outcome.ok (fun _ => .failed) =
      evaluate calls relation input := by
  rw [lowering_preserves_continuations]
  cases evaluate calls relation input <;> rfl

/- Fixed-width layout shared by the C11 and Wasm32 runtimes. Span offsets
   fit 31 bits. An immediate stores no more than 56 left-aligned bits. -/

def span (start finish : BitVec 31) : BitVec 64 :=
  (start.zeroExtend 64 <<< 33) ||| (finish.zeroExtend 64 <<< 2) ||| 1

def immediate (bits : BitVec 64) (size : BitVec 6) : BitVec 64 :=
  let length := size.zeroExtend 64
  if length == 0 then 3
  else (bits &&& ((~~~(0 : BitVec 64)) <<< ((64 : BitVec 64) - length))) |||
    (length <<< 2) ||| 3

theorem input_bit_count_fits (size : BitVec 32) (h : size ≤ 0x0fffffff) :
    size * 8 ≤ 0x7fffffff := by
  bv_decide

theorem lazy_span_end_disjoint (size finish : BitVec 32)
    (hSize : size ≤ 0x0fffffff) (hFinish : finish ≤ size * 8) :
    finish < 0x7fffffff := by
  bv_decide

def usesRC (word : BitVec 64) : Bool := (word &&& 1) == 0 && word != 0

theorem span_round_trip (start finish : BitVec 31) :
    span start finish >>> 33 = start.zeroExtend 64 ∧
      (span start finish >>> 2) &&& 0x7fffffff = finish.zeroExtend 64 ∧
      span start finish &&& 3 = 1 := by
  unfold span
  bv_decide

theorem immediate_round_trip (bits : BitVec 64) (size : BitVec 6) (h : size ≤ 56) :
    (immediate bits size >>> 2) &&& 0x3f = size.zeroExtend 64 ∧
      immediate bits size &&& (~~~(0xff : BitVec 64)) =
        bits &&& ((~~~(0 : BitVec 64)) <<< ((64 : BitVec 64) - size.zeroExtend 64)) ∧
      immediate bits size &&& 3 = 3 := by
  unfold immediate
  bv_decide

theorem rc_dispatch (word : BitVec 64) :
    usesRC word = (word != 0 && ((word &&& 3) == 0 || (word &&& 3) == 2)) := by
  unfold usesRC
  bv_decide

#print axioms lowering_preserves_outcome
#print axioms input_bit_count_fits
#print axioms lazy_span_end_disjoint
#print axioms span_round_trip
#print axioms immediate_round_trip
#print axioms rc_dispatch

end UVM
