// Narrow Clang importer for parsing, binding, class traversal and native storage.
// Check the control skeleton before emitting the Lean decisions.
// The translation, libc operations and scalar label comparison are trusted.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ast = JSON.parse(readFileSync(process.argv[2], "utf8"));
const enumDecl = ast.inner.find(n => n.kind === "EnumDecl" && n.inner?.[0]?.name === "K_ANY");
assert.deepEqual(enumDecl.inner.map(n => n.name),
  ["K_ANY", "K_PRODUCT", "K_SUM", "K_OPEN_PRODUCT", "K_OPEN_SUM"]);
assert.ok(enumDecl.inner.every(n => !n.inner?.length));

function tree(n) {
  if (!n.kind && !Object.keys(n).length) return null; // omitted for-loop operand
  if (n.kind === "DoStmt") {
    // K_ADD grows a vector if needed, then stores one element at v[n++].
    const [body, end] = n.inner;
    assert.equal(body.inner.length, 2);
    assert.equal(body.inner[0].kind, "IfStmt");
    assert.equal(tree(end), 0);
    return ["add", tree(body.inner[0]), tree(body.inner[1])];
  }
  const xs = (n.inner ?? []).map(tree);
  switch (n.kind) {
    case "ImplicitCastExpr": case "ParenExpr": case "CStyleCastExpr":
      return xs[0];
    case "IntegerLiteral": return Number(n.value);
    case "DeclRefExpr": return n.referencedDecl.name;
    case "UnaryOperator":
      if (n.opcode === "~") assert.equal(n.type.qualType, "size_t");
      return [n.opcode + (n.isPostfix ? "post" : ""), ...xs];
    case "BinaryOperator": case "CompoundAssignOperator": return [n.opcode, ...xs];
    case "UnaryExprOrTypeTraitExpr":
      return n.argType ? [n.name, n.argType.qualType] : [n.name, ...xs];
    case "MemberExpr": case "VarDecl": case "FieldDecl": case "ParmVarDecl":
      return [n.name, ...xs];
    case "DeclStmt": case "RecordDecl": case "InitListExpr": case "ImplicitValueInitExpr":
    case "ForStmt": case "BreakStmt":
    case "CompoundStmt": case "WhileStmt": case "IfStmt": case "ContinueStmt":
    case "ArraySubscriptExpr": case "CompoundLiteralExpr": case "CallExpr":
    case "ReturnStmt": case "ConditionalOperator": return [n.kind, ...xs];
    default: throw new Error("Unexpected node in C unifier " + n.kind);
  }
}

function body(name) {
  const fns = ast.inner.filter(n => n.kind === "FunctionDecl" && n.name === name);
  assert.equal(fns.length, 1);
  return fns[0].inner.map(tree);
}
const block = (...xs) => ["CompoundStmt", ...xs];
const decl = (...xs) => ["DeclStmt", ...xs];
const branch = (cond, stmt) => ["IfStmt", cond, stmt];
const elt = (v, i) => ["ArraySubscriptExpr", ["v", v], i];
const append = (v, x) => ["add",
  branch(["==", ["n", v], ["cap", v]],
    ["=", ["v", v], ["CallExpr", "k_grow", ["v", v], ["&", ["cap", v]], ["sizeof", ["*", ["v", v]]]]]),
  ["=", elt(v, ["++post", ["n", v]]), x]];
const push = (x, y) => append("work", ["CompoundLiteralExpr", ["InitListExpr", x, y]]);
const fail = ["ReturnStmt", 0];
const next = ["ContinueStmt"];
const x = elt("x", "i"), y = elt("y", "j");
const a = ["kind", "a"], b = ["kind", "b"];
const cond = {};
function match(pattern, actual) {
  if (typeof pattern === "string" && pattern.startsWith("$")) {
    cond[pattern.slice(1)] = actual;
  } else if (Array.isArray(pattern)) {
    assert.ok(Array.isArray(actual) && pattern.length === actual.length, "Unexpected runtime header syntax");
    pattern.forEach((p, i) => match(p, actual[i]));
  } else assert.equal(actual, pattern, "Unexpected runtime header operation");
}

// Check the native branches, including the order of publication, the
// predecessor load before free, and the copy before the capacity update.
const exhausted = ["CallExpr", "k_exhausted"];
const left = ["left", "k_page"];
match([block(["WhileStmt", "k_page", block(
  decl(["old", "k_page"]),
  ["=", "k_page", ["prev", "old"]],
  ["CallExpr", "free", "old"]
)])], body("k_reset"));
match([["n"], ["width"], block(
  branch([">", "n", ["/", ["-", 2147483647, 16], "width"]], exhausted),
  decl(["size", ["&", ["+", ["*", "n", "width"], "$add"], ["~", "$mask"]]]),
  branch(["!", "size"], fail),
  branch(["||", ["!", "k_page"], [">", "size", left]], block(
    decl(["cap", ["ConditionalOperator", ["<", "size", "$limit"], "$minimum", "size"]]),
    decl(["p", ["CallExpr", "calloc", 1, ["+", ["sizeof", "KPage"], "cap"]]]),
    branch(["!", "p"], exhausted),
    ["=", ["prev", "p"], "k_page"],
    ["=", ["left", "p"], "cap"],
    ["=", "k_page", "p"]
  )),
  ["-=", left, "size"],
  ["ReturnStmt", ["+", ["data", "k_page"], left]]
)], body("k_alloc"));
const capacity = ["*", "cap"];
match([["old"], ["cap"], ["width"], block(
  decl(["n", ["ConditionalOperator", capacity, ["*", capacity, "$factor"], "$initial"]]),
  decl(["v", ["CallExpr", "k_alloc", "n", "width"]]),
  branch("old", ["CallExpr", "memcpy", "v", "old", ["*", capacity, "width"]]),
  ["=", capacity, "n"],
  ["ReturnStmt", "v"]
)], body("k_grow"));
for (const name of ["add", "mask", "limit", "minimum", "factor", "initial"]) {
  assert.ok(Number.isSafeInteger(cond[name]) && cond[name] >= 0, "Expected native storage constant");
}

// Check both passes, including each append, the ordinal read and the
// indexed pointer assignment. Keep the guards for the Lean comparison.
const more = ["&&", ["!", ["CallExpr", "k_get", "r", 1]], ["!", ["bad", "r"]]];
const row = ["edges", "v"];
const previousLabel = ["label", elt(row, ["-", ["n", row], 1])];
const ref = ["target", elt("e", "j")];
const each = (i, v, stmt) => ["ForStmt", decl([i, 0]), null,
  ["<", i, ["n", v]], ["++post", i], stmt];
match([["r"], ["has_open_products"], block(
  decl(["nodes", ["InitListExpr", 0, ["ImplicitValueInitExpr"], ["ImplicitValueInitExpr"]]]),
  ["WhileStmt", more, block(
    decl(["v", ["CallExpr", "k_alloc", 1, ["sizeof", "KNode"]]]),
    ["=", ["kind", "v"], ["CallExpr", "k_get", "r", 3]],
    branch("$badKind", fail),
    branch(["&&", "has_open_products", ["==", ["kind", "v"], "K_OPEN_PRODUCT"]],
      ["=", ["*", "has_open_products"], 1]),
    ["=", ["id", "v"], ["n", "nodes"]],
    append("nodes", "v"),
    branch("$skipRow", next),
    ["WhileStmt", more, block(
      decl(["s", ["CallExpr", "k_alloc", 1, ["sizeof", "KLabel"]]]),
      ["=", ["raw", "s"], ["*", "r"]],
      ["WhileStmt", more, append(["chars", "s"], ["CallExpr", "k_scalar", "r"])],
      ["=", ["end", ["raw", "s"]], ["pos", "r"]],
      branch(["&&", ["n", row], "$unordered"], fail),
      decl(["target", ["CallExpr", "k_nat", "r", 0]]),
      append(row, ["CompoundLiteralExpr", ["InitListExpr", "s", "target", 0]])
    )]
  )],
  branch(["||", ["!", ["n", "nodes"]], ["bad", "r"]], fail),
  each("i", "nodes", block(
    decl(["e", ["edges", elt("nodes", "i")]]),
    each("j", "e", block(
      branch("$badTarget", fail),
      ["=", ["to", elt("e", "j")], elt("nodes", ref)]
    ))
  )),
  ["ReturnStmt", elt("nodes", 0)]
)], body("k_parse"));

function comparison(expr, lhs, rhs) {
  const [op, x, y] = expr;
  assert.deepEqual([x, y], [lhs, rhs]);
  assert.equal(expr.length, 3);
  assert.ok(["==", "!=", "<", "<=", ">", ">="].includes(op));
  return op === "==" ? "=" : op === "!=" ? "≠" : op;
}
const badKind = comparison(cond.badKind, ["kind", "v"], "K_OPEN_SUM");
const skipRow = comparison(cond.skipRow, ["kind", "v"], "K_ANY");
const unordered = comparison(cond.unordered, ["CallExpr", "k_cmp", previousLabel, "s"], 0);
const badTarget = comparison(cond.badTarget, ref, ["n", "nodes"]);

// With m = K_VISIT and y = NULL the two loops emit only K_CALL.
// Leave branches for other modes opaque, including statements after
// the unconditional continue. Check interning separately below.
const visitEdges = ["edges", "x"];
const visitSum = ["==", ["kind", "x"], "K_OPEN_SUM"];
const visitChild = branch(["!", "y"], block(
  ["CallExpr", "k_call", "w", ["CallExpr", "k_rule", "g", "m", ["to", "e"], 0]], next));
const done = ["ReturnStmt"];
match([["g"], ["m"], ["x"], ["y"], block(
  decl(["root", ["CallExpr", "k_rule", "g", "m", "x", "y"]]),
  ["WhileStmt", ["<", ["built", "g"], ["n", ["rules", "g"]]],
    ["CallExpr", "k_define", "g", elt(["rules", "g"], ["++post", ["built", "g"]])]],
  ["ReturnStmt", "root"]
)], body("k_build"));
match([["r"], ["count"], block(
  ["=", ["count", "r"], "count"],
  ["ReturnStmt", ["=", ["arms", "r"], ["CallExpr", "k_alloc", "count", ["sizeof", "KWord"]]]]
)], body("k_arms"));
match([["w"], ["r"], block(
  append(["*", "w"], ["CompoundLiteralExpr", ["InitListExpr", "K_CALL", "r",
    ...Array(5).fill(["ImplicitValueInitExpr"])]])
)], body("k_call"));
match([["g"], ["r"], block(
  decl(["x", ["x", "r"]], ["y", ["y", "r"]]), decl(["m", ["mode", "r"]]),
  decl(["post", ["==", "m", "K_POST"]], ["pre", ["==", "m", "K_PRE"]]),
  branch(["&&", "post", "$postCondition"], done),
  branch(["&&", "pre", "$preHandle"], "$preSteps"),
  branch(["&&", "post", "$postHandle"], "$postSteps"),
  branch(["||", ["!", ["kind", "x"]], ["&&",
    ["&&", ["==", ["kind", "x"], "K_OPEN_PRODUCT"], ["!", "post"]], ["!=", "m", "K_VISIT"]]], done),
  branch(["&&", "y", "$otherKind"], done),
  branch(["||", ["==", ["kind", "x"], "K_SUM"], visitSum], block(
    decl(["count", ["+", ["n", visitEdges], ["&&", "post", visitSum]]]),
    decl(["arms", ["CallExpr", "k_arms", "r", "count"]]),
    each("i", visitEdges, block(
      decl(["e", elt(visitEdges, "i")]), decl(["w", ["&", ["ArraySubscriptExpr", "arms", "i"]]]),
      visitChild, "$tagLookup", "$tagRecode")),
    branch([">", "count", ["n", visitEdges]], "$extraTag"), done)),
  decl(["w", ["CallExpr", "k_arms", "r", 1]]),
  decl(["role", ["ConditionalOperator", "post", "x", "y"]]),
  decl(["row", ["&&", ["||", "pre", "post"], "$roleOpen"]]),
  branch("row", "$startRow"),
  decl(["fields", ["ConditionalOperator", "post", ["edges", "y"], visitEdges]]),
  branch(["&&", ["==", "m", "K_RECODE"], "$differentFields"], "$recodeFailure"),
  each("i", "fields", block(decl(["e", elt("fields", "i")]), visitChild, "$fieldLookup", "$fieldRecode")),
  branch("row", "$finishRow")
)], body("k_define"));

// The slot function can collide. Both loops must use the same mask,
// the entire triple controls a hit, and old rules are relinked in order.
const modes = ast.inner.find(n => n.kind === "EnumDecl" && n.inner?.[0]?.name === "K_VISIT");
assert.deepEqual(modes.inner.map(n => n.name), ["K_VISIT", "K_SCAN", "K_PRE", "K_POST", "K_RECODE"]);
assert.ok(modes.inner.every(n => !n.inner?.length));
match([["mode"], ["x"], ["y"], block(
  ["ReturnStmt", ["+", ["+", ["*", [">>", "x", 4], 2654435761],
    ["*", [">>", "y", 4], 16777619]], "mode"]]
)], body("k_hash_rule"));
const ruleMask = ["mask", "g"], ruleVector = ["rules", "g"];
const ruleSlot = (...key) => decl(["h", ["&", ["CallExpr", "k_hash_rule", ...key], ruleMask]]);
// Check the fresh rule initializer in declaration order. Clang expands
// the omitted count, active, empty and arms fields to zero initializers.
const ruleBucket = ["ArraySubscriptExpr", ["buckets", "g"], "h"];
match([["g"], ["mode"], ["x"], ["y"], block(
  branch(["||", ["!", ruleMask], [">", ["n", ruleVector], ruleMask]], block(
    ["=", ruleMask, ["ConditionalOperator", ruleMask, ["+", ["*", 2, ruleMask], 1], 15]],
    ["=", ["buckets", "g"], ["CallExpr", "k_alloc", ["+", ruleMask, 1], ["sizeof", "KRule *"]]],
    each("i", ruleVector, block(
      decl(["p", elt(ruleVector, "i")]),
      ruleSlot(["mode", "p"], ["x", "p"], ["y", "p"]),
      ["=", ["next", "p"], ruleBucket], ["=", ruleBucket, "p"]
    ))
  )),
  ruleSlot("mode", "x", "y"),
  ["ForStmt", decl(["r", ruleBucket]), null, "r", ["=", "r", ["next", "r"]], block(
    branch(["&&", ["&&", ["==", ["mode", "r"], "mode"], ["==", ["x", "r"], "x"]],
      ["==", ["y", "r"], "y"]], ["ReturnStmt", "r"])
  )],
  decl(["r", ["CallExpr", "k_alloc", 1, ["sizeof", "KRule"]]]),
  ["=", ["*", "r"], ["CompoundLiteralExpr", ["InitListExpr", "mode", "x", "y",
    ...Array(4).fill(["ImplicitValueInitExpr"]), ruleBucket]]],
  ["=", ruleBucket, "r"], append(["rules", "g"], "r"), ["ReturnStmt", "r"]
)], body("k_rule"));

// Check the cursor guard, frame continuation and cache writes as well as
// the graph update. No action branch can run on a visit-only table.
const kindField = ["kind", ["x", "p"]];
const visitWord = ["word", "f"];
match([["a"], ["root"], ["r"], ["out"], block(
  decl(["call", "root"]), decl(["stack", ["&", ["stack", "a"]]]),
  ["WhileStmt", ["||", "call", ["n", "stack"]], block(
    branch("call", block(
      decl(["p", "call"]), ["=", "call", 0],
      branch(["empty", "p"], next),
      branch(["||", "$activeTest", ["!", ["count", "p"]]], fail),
      branch(["&&", ["==", ["mode", "p"], "K_VISIT"], "$visitTest"], ["=", kindField, "$closedKind"]),
      decl(["start", ["pos", "r"]]), ["=", ["active", "p"], ["+", "start", "$activeAdd"]],
      decl(["tag", ["CallExpr", "k_get", "r", ["CallExpr", "k_width", ["count", "p"]]]]),
      branch(["||", ["bad", "r"], [">=", "tag", ["count", "p"]]], fail),
      append(["*", "stack"], ["CompoundLiteralExpr", ["InitListExpr", "p",
        ["ArraySubscriptExpr", ["arms", "p"], "tag"], "start", ["events", "a"]]]), next)),
    decl(["f", ["&", elt("stack", ["-", ["n", "stack"], 1])]]),
    branch(["!", ["n", visitWord]], block(
      ["=", ["active", ["rule", "f"]], "$activeClear"],
      ["=", ["empty", ["rule", "f"]], ["&&", "$positionTest", "$eventTest"]],
      ["--post", ["n", "stack"]], next)),
    decl(["s", ["*", ["++post", ["v", visitWord]]]]), ["--post", ["n", visitWord]],
    ["IfStmt", ["==", ["op", "s"], "K_CALL"], ["=", "call", ["call", "s"]], "$action"]
  )],
  ["ReturnStmt", ["&&", ["!", ["span", "a"]], ["!", ["n", ["rows", "a"]]]]]
)], body("k_run_rule"));
const activeOp = comparison(cond.activeTest, ["active", "p"], ["+", ["pos", "r"], cond.activeAdd]);
const positionOp = comparison(cond.positionTest, ["start", "f"], ["pos", "r"]);
const eventOp = comparison(cond.eventTest, ["events", "f"], ["events", "a"]);
// check-memory.sh runs the extractor without Lean. Reject changes there too.
assert.deepEqual([activeOp, cond.activeAdd, cond.activeClear, positionOp, eventOp], ["=", 1, 0, "=", "="]);
const visitOp = comparison(cond.visitTest, kindField, "K_OPEN_PRODUCT");
assert.equal(cond.closedKind, "K_PRODUCT");

// The only expressions in k_find are x and projections through rep.
// Recover their actual depths, including the lvalue base and the
// advanced cursor read after the store.
match([["x"], block(
  ["WhileStmt", "$guard", block(
    branch("$condition", ["=", ["rep", "$base"], "$rhs"]),
    ["=", "x", "$advance"]
  )],
  ["ReturnStmt", "$result"]
)], body("k_find"));
function depth(e) {
  if (e === "x") return 0;
  assert.ok(Array.isArray(e) && e.length === 2 && e[0] === "rep");
  return 1 + depth(e[1]);
}
const projections = ["guard", "condition", "base", "rhs", "advance", "result"]
  .map(name => depth(cond[name]));

match([["input"], ["role"], block(
  decl(["RecordDecl", ["v"], ["n"], ["cap"]],
    ["work", ["InitListExpr", 0, ["ImplicitValueInitExpr"], ["ImplicitValueInitExpr"]]]),
  push("input", "role"),
  ["WhileStmt", ["n", "work"], block(
    decl(["p", elt("work", ["--", ["n", "work"]])]),
    decl(["a", ["CallExpr", "k_find", ["a", "p"]]], ["b", ["CallExpr", "k_find", ["b", "p"]]]),
    branch(["==", "a", "b"], next),
    branch("$freeLeft", block(["=", ["rep", "a"], "b"], next)),
    branch("$freeRight", block(["=", ["rep", "b"], "a"], next)),
    branch("$conflict", fail),
    decl(["c", ["CallExpr", "k_alloc", 1, ["sizeof", "KNode"]]]),
    ["=", ["kind", "c"], ["ConditionalOperator", "$prefer", a, b]],
    ["=", ["rep", "a"], ["=", ["rep", "b"], "c"]],
    decl(["x", ["edges", "a"]], ["y", ["edges", "b"]]),
    decl(["i", 0], ["j", 0]),
    ["WhileStmt", ["||", ["<", "i", ["n", "x"]], ["<", "j", ["n", "y"]]], block(
      decl(["cmp", ["ConditionalOperator", ["==", "i", ["n", "x"]], 1,
        ["ConditionalOperator", ["==", "j", ["n", "y"]], ["-", 1],
          ["CallExpr", "k_cmp", ["label", x], ["label", y]]]]]),
      branch("$queue", push(["to", x], ["to", y])),
      branch("$reject", fail),
      append(["edges", "c"], ["ConditionalOperator", "$take", x, y]),
      ["+=", "i", "$left"],
      ["+=", "j", "$right"]
    )]
  )],
  ["ReturnStmt", 1]
)], body("k_bind"));

// k_same only sees different nodes. Check the loop against the
// pointwise key comparison, including the two k_find projections.
const countEdges = v => ["n", ["edges", v]];
const cls = v => ["ArraySubscriptExpr", "classes", ["id", ["CallExpr", "k_find", ["to", v]]]];
const loop = (i, end, stmt) => ["ForStmt", decl([i, 0]), null, ["<", i, end], ["++post", i], stmt];
match([["a"], ["b"], ["classes"], block(
  branch("$ineligible", fail),
  loop("i", countEdges("a"), block(
    decl(["x", elt(["edges", "a"], "i")], ["y", elt(["edges", "b"], "i")]),
    branch(["||", ["CallExpr", "k_cmp", ["label", "x"], ["label", "y"]],
      ["!=", cls("x"), cls("y")]], fail)
  )),
  ["ReturnStmt", 1]
)], body("k_same"));

// Both traversals push the last child first. The first collects
// representatives, the second visits their final classes.
const size = ["n", "graph"];
const at = (v, i) => ["ArraySubscriptExpr", v, i];
const pop = elt("stack", ["--", ["n", "stack"]]);
const unused = 0xffffffff;
const call = (name, ...args) => ["CallExpr", name, "b", ...args];
const endList = call("k_put", 1, 1);
const pushChildren = ["ForStmt", decl(["j", countEdges("v")]), null, "j", ["--post", "j"],
  append("stack", ["to", elt(["edges", "v"], ["-", "j", 1])])];
const init = name => [name, ["InitListExpr", 0, ["ImplicitValueInitExpr"], ["ImplicitValueInitExpr"]]];
const allocate = name => [name, ["CallExpr", "k_alloc", size, ["sizeof", name === "reps" ? "KNode *" : "uint32_t"]]];
const bump = x => ["=", "hash", ["+", ["*", "hash", 31], x]];
const chars = ["chars", ["label", "e"]];
const previous = ["-", "h", 1];
const assign = block(
  decl(["v", elt("graph", "i")]), decl(["hash", ["kind", "v"]]),
  branch("$rigid", ["+=", "hash", "i"]),
  loop("j", countEdges("v"), block(
    decl(["e", elt(["edges", "v"], "j")]),
    bump(cls("e")),
    loop("l", ["n", chars], bump(elt(chars, "l")))
  )),
  decl(["slot", ["%", "hash", size]], ["h", at("heads", "slot")]),
  ["WhileStmt", ["&&", "h", ["!", ["CallExpr", "k_same", "v", at("reps", previous), "classes"]]],
    ["=", "h", at("links", previous)]],
  branch(["!", "h"], block(
    ["=", at("links", "count"), at("heads", "slot")],
    ["=", at("reps", "count"), "v"],
    ["=", at("heads", "slot"), ["=", "h", ["++", "count"]]]
  )),
  ["=", at("next", "i"), previous]
);
match([["root"], ["b"], block(
  decl(init("graph"), init("stack")),
  append("stack", "root"),
  ["WhileStmt", ["n", "stack"], block(
    decl(["v", ["CallExpr", "k_find", pop]]),
    branch(["&&", ["<", ["id", "v"], size], ["==", elt("graph", ["id", "v"]), "v"]], next),
    ["=", ["id", "v"], size], append("graph", "v"), pushChildren
  )],
  decl(allocate("classes"), allocate("next")),
  decl(allocate("reps")),
  decl(allocate("heads"), allocate("links")),
  decl(["count", 0]),
  ["ForStmt", null, null, null, null, block(
    decl(["old", "count"]), ["=", "count", 0],
    ["CallExpr", "memset", "heads", 0, ["*", size, ["sizeof", ["*", "heads"]]]],
    loop("i", size, assign),
    decl(["swap", "classes"]), ["=", "classes", "next"], ["=", "next", "swap"],
    branch("$stop", ["BreakStmt"])
  )],
  decl(["order", ["v", "graph"]]), decl(["number", "next"]),
  loop("i", "count", ["=", at("number", "i"), unused]),
  decl(["seen", 0]), append("stack", "root"),
  ["WhileStmt", ["n", "stack"], block(
    decl(["c", at("classes", ["id", ["CallExpr", "k_find", pop]])]),
    branch(["!=", at("number", "c"), unused], next),
    decl(["v", at("reps", "c")]),
    ["=", at("number", "c"), "seen"],
    ["=", at("order", ["++post", "seen"]), "v"],
    pushChildren
  )],
  loop("i", "seen", block(
    decl(["v", at("order", "i")]),
    call("k_put", ["kind", "v"], 4),
    branch(["==", ["kind", "v"], "K_ANY"], next),
    loop("j", countEdges("v"), block(
      decl(["e", elt(["edges", "v"], "j")]),
      call("k_put", 0, 1), call("k_copy", ["raw", ["label", "e"]]),
      call("k_write_nat", at("number", cls("e")))
    )),
    endList
  )),
  endList
)], body("k_header"));

function value(e) {
  if (e === "count" || e === "old") return e;
  if (e[0] === "n" && e[1] === "graph") return "size";
  if (e[0] === "n" && e[1][0] === "edges" && ["a","b"].includes(e[1][1])) {
    return e[1][1] === "a" ? "na" : "nb";
  }
  if (Number.isSafeInteger(e) && e >= 0) return e;
  const tag = enumDecl.inner.findIndex(item => item.name === e);
  if (tag >= 0) return tag;
  if (e[0] === "kind" && ["a", "b", "v"].includes(e[1])) return "tag " + e[1];
  if (e[0] === "&") return `(${value(e[1])} &&& ${value(e[2])})`;
  throw new Error("Unexpected C operand " + e);
}
function test([op, lhs, rhs]) {
  if (op === "!") return lhs === "cmp" ? "o = .eq" : `${value(lhs)} = 0`;
  if (op === "&&" || op === "||") {
    return `(${test(lhs)} ${op === "&&" ? "∧" : "∨"} ${test(rhs)})`;
  }
  if (lhs === "cmp") {
    assert.equal(rhs, 0);
    const sign = { "<": "= .lt", ">": "= .gt", "<=": "≠ .gt", ">=": "≠ .lt" }[op];
    assert.ok(sign);
    return "o " + sign;
  }
  if (op === "==") return `${value(lhs)} = ${value(rhs)}`;
  assert.ok(["!=", "<", "<=", ">="].includes(op));
  return `${value(lhs)} ${op} ${value(rhs)}`;
}

console.log(`import formal.CRefine
import formal.CRuleCache
open ProductEnvelope Pattern.CBind
namespace Imported

theorem parser_kinds (n : Nat) :
    (¬ (n ${badKind} ${value("K_OPEN_SUM")}) ↔ ∃ k : Kind, tag k = n) ∧
    ((n ${skipRow} ${value("K_ANY")}) ↔ n = tag Kind.any) := by
  constructor
  · constructor
    · intro ok
      have : n = 0 ∨ n = 1 ∨ n = 2 ∨ n = 3 ∨ n = 4 := by omega
      rcases this with rfl|rfl|rfl|rfl|rfl
      · exact ⟨.any,rfl⟩
      · exact ⟨.closedProduct,rfl⟩
      · exact ⟨.closedUnion,rfl⟩
      · exact ⟨.openProduct,rfl⟩
      · exact ⟨.openUnion,rfl⟩
    · rintro ⟨k,rfl⟩; cases k <;> decide
  · rfl

theorem parser_order (a b : String) (cmp : Int) (sign : cmp < 0 ↔ a < b) :
    ¬ (cmp ${unordered} 0) ↔ a < b := by rw [← sign]; omega

open Arena in
theorem parser_step {I L H : Type} (p : Parse.Input I L H) (t : State) (i : I) (j : Nat) :
    let idx := p.index (p.group i)
    let n := word t.bytes (Parse.slot (p.row i) j+8) 4
    (if n ${badTarget} idx.n then none
     else some (Parse.patch t (p.row i) j (word t.bytes (idx.data.ptr+n*8) 8))) =
      Parse.step p t i j := rfl

open Arena in
theorem enter_visit {I : Type} (t : State) (d : Nodes I) (i : I) :
    (if word t.bytes (d.obj i).ptr 4 ${visitOp} ${value("K_OPEN_PRODUCT")}
     then init t (d.obj i) Kind.closedProduct else t) = Visit.enter t d i ∧
    tag Kind.closedProduct = ${value(cond.closedKind)} := ⟨rfl,rfl⟩

open Arena Arena.Frames in
theorem cache_guard {I : Type} {g : Layout I} {m u : State} {s : Visit.Cache I}
    {b : FactorHandles.Bits} (ok : Matches g m u s b) (i : I) (link : Linked g m i) :
    (field u (g.addr i) 32 ≠ 0 ↔ i ∈ s.empty) ∧
    (field u (g.addr i) 28 ${activeOp} g.endBit - b.length + ${cond.activeAdd} ↔ (i,b) ∈ s.active) := by
  exact ⟨by rcases ok.empty i link with ⟨eq,mem⟩|⟨eq,mem⟩ <;> simp [eq,mem],ok.guard link⟩

open Arena Arena.Frames in
theorem cache_writes (u : State) (addr start pos events : Nat) (f : Frame) :
    store u addr 28 (start + ${cond.activeAdd}) = activate u addr start ∧
    store (store u f.rule 28 ${cond.activeClear}) f.rule 32
      (if f.start ${positionOp} pos ∧ f.events ${eventOp} events then 1 else 0) =
        complete u f pos events := ⟨rfl,rfl⟩

#print axioms cache_guard
#print axioms cache_writes
#print axioms enter_visit
#print axioms parser_kinds
#print axioms parser_order
#print axioms parser_step

theorem padded (n width : Nat) (w : 0 < width) (guard : n ≤ (2147483647 - 16) / width) :
    (n * width + ${cond.add}) &&& (2^64 - 1 - ${cond.mask}) = Arena.round16 (n * width) := by
  have lim := (Nat.le_div_iff_mul_le w).mp guard
  exact Arena.mask (by omega)

theorem page_capacity (base size : Nat) :
    (if size < ${cond.limit} then ${cond.minimum} else size) = (Arena.fresh base size).cap := rfl

theorem growth (cap : Nat) :
    (if cap = 0 then ${cond.initial} else cap * ${cond.factor}) = Arena.nextCap cap := rfl

#print axioms padded
#print axioms page_capacity
#print axioms growth

def loop : Memory.Program := ⟨${projections.join(",")}⟩
theorem shape : loop = Memory.halving := rfl
theorem find_memory {N : Type} [DecidableEq N] {a : Memory.Layout N} {h : Memory.Heap}
    {p : N → Option N} {root : N → N} {rank : N → Nat}
    (forest : Forest p root rank) (ok : Memory.Holds a h p)
    (x : N) (fuel : Nat) (room : rank x < fuel) :
    ∃ h' p', Memory.run loop a.offset fuel h (a.base x) = some (a.base (root x),h') ∧
      Memory.Holds a h' p' ∧ Forest p' root rank ∧ Memory.Frame a h h' := by
  rw [shape]
  exact Memory.correct forest ok x fuel room
#print axioms find_memory

open Arena in
theorem find_bytes {N : Type} [DecidableEq N] {s : State} {d : Nodes N}
    {p : N → Option N} {root : N → N} {rank : N → Nat}
    (forest : Forest p root rank) (r : Ready s d) (enc : Encodes s d p)
    (x : N) (fuel : Nat) (room : rank x < fuel) :
    ∃ t p', Memory.run loop d.off fuel (slots s d) (d.obj x).ptr =
        some ((d.obj (root x)).ptr,slots t d) ∧
      Ready t d ∧ Encodes t d p' ∧ Forest p' root rank ∧ ByteFrame s t d ∧
      t.pages = s.pages ∧ t.blocks = s.blocks ∧ t.epoch = s.epoch := by
  rw [shape]
  exact Arena.find_bytes forest r enc x fuel room
#print axioms find_bytes

def constructor (a b : Kind) : Option Kind :=
  if ${test(cond.freeLeft)} then some b else if ${test(cond.freeRight)} then some a
  else if ${test(cond.conflict)} then none
  else some (if ${test(cond.prefer)} then a else b)

def edge (a b : Kind) (o : Ordering) : Decision :=
  ⟨decide (${test(cond.queue)}), decide (${test(cond.reject)}),
   decide (${test(cond.take)}), decide (${test(cond.left)}), decide (${test(cond.right)})⟩

theorem direct_link (a b : Kind) :
    ((${test(cond.freeLeft)}) ↔ a = .any) ∧ ((${test(cond.freeRight)}) ↔ b = .any) := by
  cases a <;> cases b <;> decide +kernel

theorem kind_ok : constructor = mix := by
  funext a b
  cases a <;> cases b <;> decide +kernel

-- Connect the imported constructor choice and the byte stores to
-- solution preservation for a successful abstract row merge.
theorem bind_link {I N : Type} [DecidableEq I] [DecidableEq N]
    {a : Arena.Reps I N} {s : Store I} {x y : I} {row : Row I} {more : Jobs I}
    (h : Arena.Represents a s) (ne : s.rep x ≠ s.rep y)
    (ok : merge (s.atNode x) (s.atNode y) = some (row,more))
    {base : Nat} (supply : a.kind (a.lead x) ≠ 0 → a.kind (a.lead y) ≠ 0 →
      Arena.Supply a.mem 40 base) :
    constructor (s.atNode x).kind (s.atNode y).kind = some row.kind ∧
    Arena.Installed a s x y row base ∧
    ∀ {T : Type} (tail : Jobs I) (U : Graph T) (f : I → T),
      Sat s ((x,y)::tail) U f ↔ Sat (link s x y row) (more ++ tail) U f := by
  rw [kind_ok]
  exact ⟨Arena.merged_kind ok,Arena.install h ne ok supply,fun _ _ _ => advance ok⟩

#print axioms bind_link

theorem edge_ok (a b : Kind) (o : Ordering) :
    a ≠ .any → b ≠ .any → edge a b o = action a b o := by
  cases a <;> cases b <;> cases o <;> decide +kernel

-- No rejected comparison may post a job before the rejection test.
-- Check the queue and both cursor increments for the same events
-- used by the byte-buffer proof, including exhausted inputs.
open Arena.Work in
theorem vector_event {I : Type} (a b : Kind) (e : Event I)
    (ha : a ≠ .any) (hb : b ≠ .any) :
    let o := match e with
      | .left _ => Ordering.lt
      | .right _ => Ordering.gt
      | .shared _ _ => Ordering.eq
    let act := edge a b o
    act.queue = e.job.isSome ∧ (!act.reject) = allowed a b e ∧
    (act.reject = true → e.job = none) ∧
    act.leftEdge = (match e with | .right _ => false | _ => true) ∧
    act.advanceLeft = act.leftEdge ∧
    act.advanceRight = (match e with | .left _ => false | _ => true) := by
  cases e <;> simp [edge_ok _ _ _ ha hb,allowed,Event.job,action]

#print axioms vector_event

theorem rigid_ok (v : Kind) :
    (${test(cond.rigid)}) ↔ exactTag v = false := by
  cases v <;> decide +kernel

theorem eligible_ok (a b : Kind) (na nb : Nat) :
    ¬(${test(cond.ineligible)}) ↔ Refine.eligible a b (decide (na = nb)) := by
  cases a <;> cases b <;> simp [tag, Refine.eligible, Pattern.closed]

theorem stop_ok (count old size : Nat) :
    (${test(cond.stop)}) ↔ count = old ∨ count = size := by rfl

#print axioms rigid_ok
#print axioms eligible_ok
#print axioms stop_ok
#print axioms direct_link
#print axioms kind_ok
#print axioms edge_ok
end Imported`);
