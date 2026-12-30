// A deliberately small importer for k_nat(r, 1) and k_write_nat.
// Check the Clang control skeleton, including the location of every
// read, write, mutation and return. Leave the arithmetic and predicates
// as expressions to be verified by Lean. Reject unfamiliar syntax.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ast = JSON.parse(readFileSync(process.argv[2], "utf8"));

function tree(node) {
  if (!node.kind) return null;
  const xs = (node.inner ?? []).map(tree);
  const type = node.type?.desugaredQualType ?? node.type?.qualType;
  switch (node.kind) {
    case "DeclRefExpr": return node.referencedDecl.name;
    case "MemberExpr": return [".", xs[0], node.name];
    case "IntegerLiteral":
      assert.match(node.value, /^\d+$/);
      return Number(node.value);
    case "ParenExpr": return xs[0];
    case "ImplicitCastExpr":
      if (node.castKind === "IntegralCast") {
        assert.equal(type, "unsigned int");
        assert.ok(Number.isInteger(xs[0]) && xs[0] >= 0 && xs[0] < 2**32);
      } else assert.ok(["LValueToRValue", "FunctionToPointerDecay"].includes(node.castKind));
      return xs[0];
    case "ParmVarDecl": return [type, node.name];
    case "VarDecl":
      assert.equal(type, "unsigned int");
      return [node.name, ...xs];
    case "BinaryOperator": case "CompoundAssignOperator": case "UnaryOperator":
      return [node.opcode, ...xs];
    case "CompoundStmt": case "DeclStmt": case "IfStmt": case "ForStmt":
    case "CallExpr": case "ReturnStmt": case "BreakStmt":
      return [node.kind, ...xs];
    default: throw new Error("Unknown C construct " + node.kind);
  }
}

function extract(name, expected) {
  const fns = ast.inner.filter(x => x.kind === "FunctionDecl" && x.name === name);
  assert.equal(fns.length, 1);
  const holes = {};
  function match(pat, val) {
    if (typeof pat === "string" && pat.startsWith("$")) holes[pat.slice(1)] = val;
    else if (Array.isArray(pat)) {
      assert.ok(Array.isArray(val) && val.length === pat.length, "Unexpected C structure in " + name);
      pat.forEach((child, i) => match(child, val[i]));
    } else assert.equal(val, pat, name);
  }
  match(expected, fns[0].inner.map(tree));
  return holes;
}

const bad = [".", "r", "bad"];
const read = extract("k_nat", [["KRead *", "r"], ["int", "canonical"],
  ["CompoundStmt",
    ["DeclStmt", ["n", 0], ["last", 1]],
    ["ForStmt", ["DeclStmt", ["shift", 0]], null, ["!", bad], ["++", "shift"],
      ["CompoundStmt",
        ["DeclStmt", ["d", ["CallExpr", "k_get", "r", 2]]],
        ["IfStmt", "$stop", ["CompoundStmt",
          ["IfStmt", "$invalid", ["=", bad, 1]], ["ReturnStmt", "n"]]],
        ["IfStmt", "$reject", ["CompoundStmt", ["=", bad, 1], ["BreakStmt"]]],
        ["IfStmt", "$set", ["|=", "n", "$mask"]],
        ["=", "last", "$last"]]],
    ["ReturnStmt", 0]]]);
const write = extract("k_write_nat", [["KBits *", "b"], ["unsigned int", "n"],
  ["CompoundStmt",
    ["ForStmt", null, null, "$more", [">>=", "n", "$shift"], ["CallExpr", "k_put", "b", "$digit", 2]],
    ["CallExpr", "k_put", "b", "$end", 2]]]);

function value(x) {
  if (typeof x === "number") return x;
  if (x === "canonical") return 1;
  if (["d", "shift", "n", "last"].includes(x)) return x;
  const [op, a, b] = x;
  if (op === "<<" || op === "&") return `(${value(a)} ${op === "<<" ? "<<<" : "&&&"} ${value(b)})`;
  throw new Error("Unexpected C expression " + x);
}
function test(x) {
  if (!Array.isArray(x)) return `${value(x)} ≠ 0`;
  const [op, a, b] = x;
  if (op === "!") return `${value(a)} = 0`;
  if (op === "&&" || op === "||") return `(${test(a)} ${op === "&&" ? "∧" : "∨"} ${test(b)})`;
  assert.ok(["==", ">", ">="].includes(op));
  return `${value(a)} ${op === "==" ? "=" : op} ${value(b)}`;
}

console.log(`import formal.CHandles
open FactorHandles Boundary.C
namespace Imported
def reader : ReadStep := fun d shift n last =>
  if ${test(read.stop)} then
    if ${test(read.invalid)} then .fail else .done n
  else if ${test(read.reject)} then .fail
  else .next (if ${test(read.set)} then n ||| ${value(read.mask)} else n) (shift+1) ${value(read.last)}
def writer : WriteStep := fun n =>
  if ${test(write.more)} then (digits ${value(write.digit)} 2, some (n >>> ${value(write.shift)}))
  else (digits ${value(write.end)} 2, none)

theorem reader_eq : reader = readSpec := by
  funext d k n last
  simp [reader, readSpec, ite_not]

theorem writer_eq : writer = writeSpec := by
  funext n
  simp [writer, writeSpec, ite_not, write_digit, Nat.shiftRight_eq_div_pow, -Nat.and_one_is_mod]
  rfl

theorem read (bs : Bits) :
    readPairs reader bs 0 0 1 = (decode bs).filter (fun p => decide (p.1 < 2^31)) :=
  (read_pairs reader reader_eq bs 0 0 true).trans (read_handle_ok bs)

theorem write (n : Nat) : writePairs writer (n+1) n = encode n :=
  write_pairs writer writer_eq n _ (by omega)

def lookupOK := load_ok reader reader_eq
#print axioms read
#print axioms write
#print axioms lookupOK
end Imported`);
