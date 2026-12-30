/- Negative controls for the independent k_header certificate. -/
import formal.CHeaderWire
import formal.CClassTable

namespace Pattern.CBind.Header.Controls
open ProductEnvelope

def separate (k : Kind) : Table 3 := fun i =>
  if i = 0 then ⟨.closedProduct,[("a",1),("b",2)]⟩ else ⟨k,[]⟩

def shared (k : Kind) : Table 2 := fun i =>
  if i = 0 then ⟨.closedProduct,[("a",1),("b",1)]⟩ else ⟨k,[]⟩

def mergeLeaves (k : Kind) := valid (separate k) (shared k) ["a","b"] 0 0
  (fun i => some (if i = 0 then 0 else 1)) (fun j => if j = 0 then 0 else 1) 3

def keepLeaves (k : Kind) := valid (separate k) (separate k) ["a","b"] 0 0 some id 3

-- The same edge redirection is obligatory for units and forbidden
-- for two independent variables or two separate open nodes.
example : mergeLeaves .closedProduct = true := by decide +kernel
example : keepLeaves .closedProduct = false := by decide +kernel
example : mergeLeaves .any = false := by decide +kernel
example : keepLeaves .any = true := by decide +kernel
example : mergeLeaves .openUnion = false := by decide +kernel
example : keepLeaves .openUnion = true := by decide +kernel

-- With one bucket, both repeat lookups have to follow links.
example :
    let ids := [0,1,2,3,4]
    let s := Bucket.build (fun i : Nat => i % 3) (fun _ => 0) 0 ids
    s.table.count = 3 ∧ ids.map s.code = [0,1,2,0,1] := by decide +kernel

-- The old numbering of the recursive alias fixture preserves all
-- transitions and is minimal. Its DFS visits 0, 1, 3, 2.
def old : Table 4 := fun i => ([
  ⟨.closedUnion,[("a",1),("b",2)]⟩, ⟨.closedUnion,[("a",0),("b",3)]⟩,
  ⟨.closedProduct,[]⟩, ⟨.closedUnion,[("v",2)]⟩] : List (CBind.Row (Fin 4))).get i

example : separated old = true := by decide +kernel
example : visit old 6 [] [0] = some [0,1,3,2] := by decide +kernel
example : valid old old ["a","b","v"] 0 0 some id 6 = false := by decide +kernel

-- An unreachable row and a redundant high zero digit are observable.
example : valid (fun _ : Fin 2 => ⟨.any,[]⟩) (fun _ : Fin 2 => ⟨.any,[]⟩) []
    0 0 some id 1 = false := by decide +kernel
example : target 1 ≠ [false,true,false,false,true,false] := by decide +kernel
end Pattern.CBind.Header.Controls
