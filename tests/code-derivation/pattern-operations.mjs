import assert from "node:assert/strict";
import { unifyPatterns, minimizePattern, canonicalizePlistOrder } from "../../codecs/runtime/pattern-operations.mjs";
import {
  bindEnvelopePattern, canonicalizePattern, refinePatternForValue, intersectPropertyListPatterns as intersect
} from "../../codecs/runtime/codec.mjs";
import { patternFromFilter } from "../../codecs/runtime/pattern-k.mjs";
import { canonicalLiveLayout } from "../../uvm/live-layout.mjs";
import { compileObject, hydrateObject, objectToFunction, objectToConvergedFunction } from "../../object.mjs";
import { objectToKIRP } from "../../kir.mjs";
import { lowerKIRToKVM, executeKVM } from "../../kvm.mjs";
import { Value } from "../../Value.mjs";
import { intersectPatterns } from "../../run.mjs";
import { patternToPropertyList, propertyListToPattern } from "../../codecs/runtime/pattern-json.mjs";

const any = ["any", []];
const unit = ["closed-product", []];
const product = (...edges) => ["closed-product", edges];
const variant = (...edges) => ["closed-union", edges];

// A shared operand and a free root must give the same normal form as a solve.
const redundant = [product(["b", 2], ["a", 1]), unit, unit];
const minimal = [product(["a", 1], ["b", 1]), unit];
assert.deepEqual(intersect(redundant, redundant), minimal);
assert.deepEqual(intersect([any], redundant), minimal);

// Solving propagates only forced equalities, even for two closed leaves.
const solved = unifyPatterns(redundant, [any]);
assert.equal(solved.length, 3);
assert.deepEqual(canonicalizePlistOrder(solved), [product(["a", 1], ["b", 2]), unit, unit]);
assert.deepEqual(canonicalizePlistOrder(minimizePattern(solved)), minimal);
assert.deepEqual(minimizePattern(minimal), minimal);

// Equal numeric IDs in distinct operands have independent scopes.
const left = [["open-product", [["a", 1]]], any];
const right = [["open-product", [["b", 1]]], any];
const both = [["open-product", [["a", 1], ["b", 2]]], any, any];
assert.deepEqual(intersect(left, right), both);
assert.deepEqual(intersect(right, left), both);
const mismatch = [product(["a", 1], ["b", 2]), unit, variant()];
assert.deepEqual(intersect(both, mismatch), mismatch);
assert.throws(() => intersect([product(["a", 1], ["b", 1]), any], mismatch), /Cannot unify/);
assert.throws(() => intersect(left, [unit]), /Cannot unify/);
assert.throws(() => intersect([any], [product(["a", 0], ["a", 0])]), /duplicate edge/);
assert.throws(() => intersect({}, [any]), /must be an array/);

// Distinct open nodes remain distinct even under closed wrappers.
for (const kind of ["any", "open-product", "open-union"]) {
  const nodes = [product(["a", 1], ["b", 3]), variant(["x", 2]), [kind, []],
    variant(["x", 4]), [kind, []]];
  assert.deepEqual(minimizePattern(nodes), nodes);
  nodes[3] = variant(["x", 2]);
  assert.deepEqual(intersect(nodes, [any]), [minimal[0], nodes[1], nodes[2]]);
}

// Registering the two closed children as codes changes their graph IDs.
// Only parents with the same resolved destinations can share a class.
const filter = "?{{X x, {} y} a, {X x, <{} tag> y} b}";
assert.deepEqual(patternFromFilter(filter), [
  product(["a", 1], ["b", 4]), product(["x", 2], ["y", 3]), any, unit,
  product(["x", 2], ["y", 5]), variant(["tag", 3])
]);
assert.deepEqual(patternFromFilter("?{{X x, {} y} a, {X x, {} y} b}"), [
  product(["a", 1], ["b", 1]), product(["x", 2], ["y", 3]), any, unit
]);

// Check both directions of the error through stored contracts and execution.
const empty = Value.product({});
const pair = y => Value.product({ x: empty, y });
const good = Value.product({ a: pair(empty), b: pair(Value.variant("tag", empty)) },
  patternFromFilter("?{{{} x, {} y} a, {{} x, <{} tag> y} b}"));
const bad = Value.product({ a: pair(empty), b: pair(empty) },
  patternFromFilter("?{{{} x, {} y} a, {{} x, {} y} b}"));
const obj = hydrateObject(compileObject(filter));
const ir = objectToKIRP(obj);
const fn = lowerKIRToKVM(ir)[ir.main];
for (const evaluate of [
  objectToFunction(obj), objectToConvergedFunction(obj),
  ...[false, true].map(envelopeFree => value => executeKVM(fn, value, { options: { envelopeFree } }))
]) {
  assert.deepEqual(evaluate(good).pattern, good.pattern);
  assert.throws(() => evaluate(bad), /does not intersect/);
}

// A live layout has its own type alphabet. Opaque host types never enter a wire pattern.
const image = ["opaque", "image.example/Image@1"];
const file = ["opaque", "io.example/File@1"];
assert.deepEqual(canonicalLiveLayout([product(["a", 1], ["b", 2], ["c", 3]), image, image, file]),
  [product(["a", 1], ["b", 1], ["c", 2]), image, file]);
assert.throws(() => intersect([any], [["opaque:" + image[1], []]]), /Unknown pattern/);

// One-state and two-state presentations of the same infinite unfolding.
const cycle = [variant(["s", 1]), variant(["s", 0])];
assert.deepEqual(canonicalizePlistOrder(cycle), cycle);
assert.deepEqual(minimizePattern(cycle), [variant(["s", 0])]);
assert.deepEqual(intersect(cycle, [variant(["s", 0])]), [variant(["s", 0])]);

// Joint binding fixes the output and retains its unselected alternatives.
const signature = [product(["input", 1], ["output", 2]), any,
  ["open-union", [["none", 3], ["some", 1]]], any];
assert.deepEqual(bindEnvelopePattern(signature, [unit]), [signature[0], unit, signature[2], any]);

// Number from the chosen root in UTF-8 DFS order. Resolve symbol IDs in
// the original dictionary, even if sorting it changes their order.
const a = "\uE000", b = "\u{10000}";
const expected = [product([a, 1], [b, 3]), variant(["n", 2]), unit, any];
const unordered = [any, unit, variant(["n", 1]), product([b, 0], [a, 2]), any];
const before = structuredClone(unordered);
assert.deepEqual(canonicalizePlistOrder(unordered, 3), expected);
assert.deepEqual(unordered, before);
assert.deepEqual(patternToPropertyList(canonicalizePattern({
  dictionary: [b, a, "n"], nodes: [
    { kind: 3, edges: [{ symbolId: 0, target: 1 }, { symbolId: 1, target: 2 }] },
    { kind: 0 }, { kind: 4, edges: [{ symbolId: 2, target: 3 }] }, { kind: 3 }
  ]
})), expected);
const unicode = [product([a, 1], [b, 1]), unit];
const value = Value.product({ [a]: empty, [b]: empty });
assert.deepEqual(patternToPropertyList(refinePatternForValue(propertyListToPattern(unicode), value)), unicode);
assert.throws(() => intersect([any], [product(["\ud800", 0])]), /Unicode/);
assert.throws(() => intersect([any], [["constructor", []]]), /Unknown pattern/);

// Graph depth is independent of the host language's stack limit.
const size = 5000;
const deep = Array.from({ length: size }, (_, i) => product(["x", (i + 1) % size]));
const copy = structuredClone(deep);
assert.equal(unifyPatterns(deep, copy).length, size);
assert.deepEqual(intersect(deep, copy), [product(["x", 0])]);
assert.deepEqual(intersectPatterns(deep, copy), deep);
const broken = deep.slice();
broken[size - 1] = variant(["x", 0]);
assert.throws(() => unifyPatterns(deep, broken), /Cannot unify/);
console.log("pattern operations: ok");
