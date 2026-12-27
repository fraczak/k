// Executable witnesses for the product contract in PRODUCTS.md.
import assert from "node:assert/strict";
import { Value, isProduct, isVariant } from "../Value.mjs";
import { encodeToWire, decodeWire } from "../codecs/runtime/prefix-codec.mjs";
import { compileObject, hydrateObject, objectToFunction, objectToConvergedFunction } from "../object.mjs";
import { factorize, interpretFactor, compileFactor } from "./index.mjs";

const unit = Value.product({});
const start = encodeToWire(unit);
const read = wire => decodeWire(wire, { eager: true }).value;
const keep = { preserveOpenProducts: true };
const object = source => hydrateObject(compileObject(source));
const child = (pattern, i, l) => pattern[i][1].find(([name]) => name === l)[1];

// Descend on the finite value. One node can describe many occurrences.
function checkVisited(value, pattern = value.pattern, i = 0) {
  const [kind, edges] = pattern[i];
  if (isProduct(value)) {
    assert.equal(kind, "closed-product");
    assert.deepEqual(new Set(Object.keys(value.product)), new Set(edges.map(([l]) => l)));
    for (const [l, child] of edges) checkVisited(value.product[l], pattern, child);
  } else {
    assert.ok(isVariant(value) && (kind === "closed-union" || kind === "open-union"));
    const edge = edges.find(([l]) => l === value.tag);
    assert.ok(edge);
    checkVisited(value.value, pattern, edge[1]);
  }
}

function run(source, wire = start) {
  const o = object(source);
  const input = read(wire);
  checkVisited(input);
  const output = objectToFunction(o)(input);
  checkVisited(output);
  const plan = factorize(o);
  const reference = interpretFactor(plan, { depth: 64 }).execute(wire);
  const result = compileFactor(plan).execute(wire, { quota: { maxSteps: 10000 } });
  assert.equal(reference.status, "OK");
  assert.deepEqual(result, reference);
  assert.deepEqual(result.wire, encodeToWire(output, output.pattern, keep));
  checkVisited(read(result.wire));
  return result.wire;
}

const pair = run("{ {} x, {} y } ?{{} x, ...}");
assert.deepEqual(run("?{X x, ...} ()", pair), pair);
assert.deepEqual(run(".x", pair), start);
assert.deepEqual(run("{} ?{...}"), start);
console.log("Product construction fixes the fields and forwarding retains the extra field.");

const list = run(`
  { {} car, { {} car, {} |nil cdr } |cons cdr } |cons
  ?<{} nil, {{} car, L cdr, ...} cons> = L
`);
const spine = read(list).pattern;
assert.equal(child(spine, child(spine, 0, "cons"), "cdr"), 0);
assert.deepEqual(run("/cons .cdr /cons .car", list), start);
console.log("The same closed cons product is visited twice along a recursive list.");

// The same empty map is carried by both frames. There are no payload bits.
const open = encodeToWire(unit, [["open-product", []]], keep);
assert.deepEqual(read(open).pattern, read(start).pattern);
assert.deepEqual(read(open).toJSON(), read(start).toJSON());
assert.deepEqual(run("()", open), start);
const missing = object("missing = < .x {} |yes, {} |no > /no; missing");
const evaluate = objectToFunction(missing);
const plan = factorize(missing);
for (const wire of [start, open]) {
  assert.throws(() => evaluate(read(wire)), /does not intersect/);
  for (const runner of [interpretFactor(plan, { depth: 64 }), compileFactor(plan)]) {
    assert.throws(() => runner.prepare(wire), /Incompatible input pattern/);
    assert.equal(runner.execute(pair).status, "FAILED");
  }
}
assert.equal(evaluate(read(pair)), undefined);
console.log("Both headers give the same empty product. Required x contradicts either input.");

const nested = encodeToWire(Value.product({ a: unit }),
  [["closed-product", [["a", 1]]], ["open-product", []]], keep);
const input = read(nested);
checkVisited(input);
for (const source of [".a .x", "?{{{} x} a} .a .x"]) {
  const o = object(source);
  assert.throws(() => objectToFunction(o)(input), /does not intersect/);
  const p = factorize(o);
  for (const runner of [interpretFactor(p, { depth: 64 }), compileFactor(p)]) {
    assert.throws(() => runner.execute(nested), /Incompatible input pattern/);
  }
}
console.log("The nested product fixes its fields before unification.");

const pass = object("?{X x, ...} ()");
const annotated = objectToConvergedFunction(pass)(read(pair));
assert.deepEqual(annotated.toJSON(), read(pair).toJSON());
checkVisited(annotated);
console.log("The converged evaluator returns a closed product witness.");

const r = "{} |ok ?<{} ok, {{} x, ...} other>";
const s = "?<{} ok, {{} x, {} y} other> ()";
const mid = run(r);
const expected = run(`r = ${r}; s = ${s}; r s`);
assert.deepEqual(run(s, mid), expected);
assert.ok(read(mid).pattern.some(([kind]) => kind === "open-product"));
const ordinary = encodeToWire(read(mid));
assert.deepEqual(ordinary, mid);
assert.deepEqual(run(s, ordinary), expected);
console.log("The default writer and the factor retained the unused open product.");

// An unselected edge can point to a node visited through another field.
const shared = read(run(`
  { {} |ok a, { {} x, {} y } b }
  ?{ <{} ok, {{} x, ...} = P other> a, P b }
`));
const b = child(shared.pattern, 0, "b");
assert.equal(child(shared.pattern, child(shared.pattern, 0, "a"), "other"), b);
assert.equal(shared.pattern[b][0], "closed-product");
console.log("A node visited via b is closed even though the other tag is unselected.");
