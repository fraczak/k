import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "../Value.mjs";
import { compileObject, hydrateObject, objectToFunction } from "../object.mjs";
import { objectToKIRP } from "../kir.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { optimizeKTVM } from "../ktvm/optimize/index.mjs";
import { executeKTVMWire } from "../ktvm/vm.mjs";
import { evaluateKIR } from "../factorization/interpret.mjs";
import { compileFactor, factorize, interpretFactor } from "../factorization/index.mjs";

const object = source => hydrateObject(compileObject(source));
const unit = Value.product({});
const b = Value.variant("b", unit);
const input = encodeToWire(b, [
  ["closed-union", [["a", 1], ["b", 1]]], ["closed-product", []]
]);
const row = encodeToWire(Value.product({ x: b }), [
  ["closed-product", [["x", 1]]], ["closed-union", [["a", 2], ["b", 2]]], ["closed-product", []]
]);
const loop = "loop = ?X loop ?X; ";
const quota = { maxSteps: 2000 };

function check(source, wire, expected) {
  const o = object(source);
  const plan = factorize(o);
  assert.equal(plan.module, undefined);
  const saved = JSON.parse(JSON.stringify(plan));
  const kir = objectToKIRP(o);
  const value = decodeWire(wire, { eager: true }).value;
  const direct = interpretFactor(saved, { depth: 64 });
  const prepared = direct.prepare(wire);
  for (let depth = 0; depth <= 64; depth++) {
    const original = evaluateKIR(kir, value, depth);
    const result = interpretFactor(saved, { depth }).execute(wire);
    assert.equal(original.status, result.status, `depth ${depth}`);
    if (original.status === "OK") {
      assert.deepEqual(result.wire, encodeToWire(original.value, prepared.binding.output));
    }
  }
  const reference = direct.run(prepared.wire);
  const program = compileFactor(saved);
  const optimized = optimizeKTVM(program.module).module;
  const runOptimized = () => executeKTVMWire(optimized, prepared.wire, { quota, decodeValue: false });
  if (expected === "PENDING") {
    assert.deepEqual(reference, { status: "PENDING", wire: null });
    assert.throws(() => program.execute(wire, { quota }), e => e.quotaKind === "maxSteps");
    assert.throws(runOptimized, e => e.quotaKind === "maxSteps");
    return;
  }
  const y = objectToFunction(o)(value);
  assert.equal(y.tag, expected.tag);
  assert.equal(reference.status, "OK");
  assert.deepEqual(program.run(prepared.wire, { quota }), reference);
  const result = runOptimized();
  assert.equal(result.status, "OK");
  assert.deepEqual(Buffer.from(result.wire), reference.wire);
  assert.deepEqual(program.restore(prepared, result.wire), encodeToWire(y, y.pattern));
}

test("repeated projections can each recover from a mismatched tag", () => {
  check("< { <.x /a, {}> a, <.x /a, {}> b } {} |yes, {} |no >", row, Value.variant("yes", unit));
});

test("calling a helper preserves the same two fallbacks", () => {
  check("maybe = <.x /a, {}>; <{maybe a, maybe b} {} |yes, {} |no>", row, Value.variant("yes", unit));
});

test("a pending call cannot reach an empty choice", () => {
  check(loop + "< loop <>, () >", input, "PENDING");
});

test("a rejected tag cannot bypass a pending payload", () => {
  check(loop + "< loop |b /a, () >", input, "PENDING");
});

test("a cycle can keep switching tags without ever reaching a fallback", () => {
  check("loop = ?<{} a, {} b> < /a |b, /b |a > loop ?<{} a, {} b>; < loop <>, () >", input, "PENDING");
});

test("ordinary failure still skips the rest of a composition", () => {
  check(loop + "< <> loop, () >", input, b);
});

for (const [first, second] of [["a", "z"], ["z", "a"]]) {
  test(`product stops at pending field ${first} before a mismatch at ${second}`, () => {
    check(loop + `< {loop ${first}, /a ${second}} {}, {} >`, input, "PENDING");
  });
  test(`product stops at failed field ${first} before recursion at ${second}`, () => {
    check(loop + `< {/a ${first}, loop ${second}} {}, {} >`, input, unit);
  });
}

test("a canonical name selects the same definition as its local name", () => {
  const o = object("pick = .x; { .left pick /1 l, .right pick .z r }");
  for (const name of ["pick", o.main]) {
    assert.deepEqual(factorize(o, o.relAlias[name]), factorize(o, name));
  }
});

test("depth counts calls, including entry, and is shared by siblings", () => {
  const plan = factorize(object("pick = .x; {pick a, pick b}"));
  const wire = encodeToWire(Value.product({ x: b }));
  for (const depth of [0, 1]) {
    assert.equal(interpretFactor(plan, { depth }).execute(wire).status, "PENDING");
  }
  assert.equal(interpretFactor(plan, { depth: 2 }).execute(wire).status, "OK");
  assert.throws(() => interpretFactor(plan, { depth: -1 }), RangeError);
});
