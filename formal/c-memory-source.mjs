// Extract contiguous C statements from the same Clang AST checked by
// c-bind-source.mjs. Use explicit invocation bounds for the K_ADD macro.
// This file is used only for CBMC's symbolic single-step checks.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , file, dir] = process.argv;
const ast = JSON.parse(readFileSync(file, "utf8"));
const c = readFileSync(new URL("../factorization/runtime/binding.h", import.meta.url));
function body(name) {
  const block = ast.inner.find(n => n.kind === "FunctionDecl" && n.name === name).inner.at(-1);
  assert.equal(block.kind, "CompoundStmt");
  return block.inner;
}
function extract(name, statements, kinds, source = c) {
  assert.deepEqual(statements.map(s => s.kind), kinds);
  const first = statements[0].range.begin.offset;
  const last = statements.at(-1).range.end;
  const end = last.offset + last.tokLen;
  assert.ok(Number.isInteger(first) && first < end && end <= source.length);
  const semicolon = source[end] === 59 ? ";" : "";
  writeFileSync(join(dir, name + ".inc"), source.subarray(first, end).toString() + semicolon + "\n",
    { flag: "wx" });
}
const header = body("k_header");
const pass = header[7].inner.at(-1).inner;
const visit = header[13].inner.at(-1).inner;
const assign = pass[3].inner.at(-1).inner;
extract("bucket", assign.slice(6), ["IfStmt", "BinaryOperator"]);
extract("swap", pass.slice(4, 7), ["DeclStmt", "BinaryOperator", "BinaryOperator"]);
extract("buffers", header.slice(8, 10), ["DeclStmt", "DeclStmt"]);
extract("record", visit.slice(2, 5), ["DeclStmt", "BinaryOperator", "BinaryOperator"]);
extract("halve", body("k_find")[0].inner.at(-1).inner, ["IfStmt", "BinaryOperator"]);
const grow = ast.inner.find(n => n.kind === "FunctionDecl" && n.name === "k_grow");
const storage = readFileSync(new URL("../factorization/runtime/storage.h", import.meta.url));
extract("grow", [grow], ["FunctionDecl"], storage);
const merge = body("k_bind")[2].inner.at(-1).inner;
extract("pop", merge.slice(0, 1), ["DeclStmt"]);
extract("scan", merge.slice(9), ["DeclStmt", "DeclStmt", "WhileStmt"]);

// Frame dispatch is ordinary source. For the single K_ADD use the
// invocation in machine.h, bounded by the following continue. Its
// complete expansion has already been checked by c-bind-source.mjs.
const machine = readFileSync(new URL("../factorization/runtime/machine.h", import.meta.url));
const run = body("k_run_rule")[2].inner.at(-1).inner;
extract("dispatch", run.slice(1, 5), ["DeclStmt", "IfStmt", "DeclStmt", "UnaryOperator"], machine);
const entry = run[0].inner[1].inner;
extract("cache_entry", entry.slice(2, 7),
  ["IfStmt", "IfStmt", "IfStmt", "DeclStmt", "BinaryOperator"], machine);
assert.equal(entry[9].kind, "DoStmt");
assert.equal(entry[10].kind, "ContinueStmt");
const start = entry[9].range.begin.expansionLoc.offset;
const end = entry[10].range.begin.offset;
assert.ok(start >= 0 && start < end && end <= machine.length);
const invocation = machine.subarray(start, end).toString().trim();
assert.match(invocation, /^K_ADD\([^;]+\);$/);
writeFileSync(join(dir, "frame.inc"), invocation + "\n", { flag: "wx" });
const runner = ast.inner.find(n => n.kind === "FunctionDecl" && n.name === "k_run_rule");
extract("run_rule", [runner], ["FunctionDecl"], machine);
