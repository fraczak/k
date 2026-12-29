import assert from "node:assert/strict";
import { Value } from "../Value.mjs";
import { compileObject, hydrateObject } from "../object.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import {
  compileFactor, compileKVMFactor, compileKVMWasmFactor, compileNativeBoundary, compileUVMFactor,
  factorize, interpretFactor, runSimple
} from "../factorization/index.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { frameEnvelopedWire } from "../ktvm/wire.mjs";
import { compileNativeGrammars } from "../factorization/native.mjs";
import { simpleGrammar } from "../factorization/simple.mjs";

const unit = Value.product({});
const tag = (label, value = unit) => Value.variant(label, value);
const product = Value.product;
const defs = "bit[] = <{} 0, {} 1>; list[X] = <{X car, L cdr} cons, {} nil> = L;";
const pattern = text => patternFromFilter(defs + "?" + text);
const plan = text => factorize(hydrateObject(compileObject(defs + text)));
const list = xs => xs.reduceRight((cdr, car) => tag("cons", product({ car, cdr })), tag("nil"));

function compare(program, wires) {
  const native = compileNativeBoundary(program, program.prepare(wires[0]).binding.input);
  for (const wire of wires) {
    const prepared = native.prepare(wire);
    assert.deepEqual(prepared, program.prepare(wire));
    assert.deepEqual(native.execute(wire), program.execute(wire));
  }
  return native;
}

const layout = pattern("list[bit[]]");
const wires = [[], [tag("1")], [tag("1"), tag("0"), tag("1")]].map(xs => encodeToWire(list(xs), layout));
const identity = plan("?list[X] ()");
const native = compare(compileFactor(identity), wires);
assert.throws(() => native.prepare(encodeToWire(list([]), pattern("list[{}]"))), /effective input/);
assert.throws(() => native.prepare(Buffer.concat([wires[1], Buffer.of(0)])), /padding/);
const prepared = native.prepare(wires[1]);
assert.throws(() => { prepared.binding.input[0][0] = "any"; }, TypeError);
assert.throws(() => { prepared.grammars.input.start.length = 0; }, TypeError);
assert.throws(() => native.restore(compileFactor(identity).prepare(wires[1]), prepared.wire), /different grammars/);
assert.throws(() => native.restore(prepared, Buffer.concat([prepared.wire, Buffer.of(0)])), /padding/);
const head = plan("?list[X] /cons .car");
for (const engine of [compileKVMFactor(head), await compileKVMWasmFactor(head), await compileUVMFactor(head)]) {
  const first = compare(engine, wires);
  assert.equal(first.execute(wires[0]).status, "FAILED");
  assert.deepEqual(first.execute(wires[1]).wire, encodeToWire(tag("1"), pattern("bit[]")));
}
const interpret = text => interpretFactor(plan(text), { depth: 4 });
compare(interpret("?<{} a, {} y, ...> ()"),
  ["a", "b", "z"].map(label => encodeToWire(tag(label), pattern("<{} a, {} b, {} z, ...>"))));
compare(interpret("?{X x, ...} {() left, () right}"), [
  encodeToWire(product({ a: unit, x: tag("1"), z: unit }), pattern("{{} a, bit[] x, {} z}"))
]);

// The same raw graph can yield two distinct effective graphs. Closing a
// reached product preserves ordinals but changes the output binding.
const open = pattern("<{} ok, {...} other>");
function frame(bit) {
  const bits = new BitDeque(-1);
  try {
    bits.pushBits(bit, 1);
    return Buffer.from(frameEnvelopedWire(open, bits));
  } finally {
    bits.release();
  }
}
const ok = frame(0);
const other = frame(1);
const skip = compare(interpret("()"), [ok]);
assert.throws(() => skip.prepare(other), /effective input/);
const visit = compare(interpret("()"), [other]);
assert.throws(() => visit.prepare(ok), /effective input/);
assert.deepEqual(visit.execute(other).wire, encodeToWire(tag("other"), pattern("<{} ok, {} other>")));

// Remainder fields come before the listed field, their handles after it.
// The two source ordinals have to be recoded in a larger destination union.
const pair = product({
  left: product({ extra: tag("z"), x: tag("0") }),
  right: product({ extra: tag("a"), x: tag("1") })
});
const rows = encodeToWire(pair, pattern(`{
  {<{} b, {} z, ...> extra, bit[] x} left,
  {<{} a, {} y, ...> extra, bit[] x} right
}`));
const project = compare(interpret("?{{bit[] x, ...} = P left, P right} .left"), [rows]);
assert.deepEqual(project.execute(rows).wire, encodeToWire(product({ extra: tag("z"), x: tag("0") }),
  pattern("{<{} a, {} b, {} y, {} z, ...> extra, bit[] x}")));

const roles = encodeToWire(product({ a: tag("0"), b: tag("1") }), pattern("{bit[] a, bit[] b}"));
const left = compare(interpret("?{X a, Y b} .a"), [roles]);
const wrong = encodeToWire(tag("1", tag("_")), left.outputPattern);
assert.throws(() => left.restore(left.prepare(roles), wrong), /wrong role/);
assert.throws(() => left.restore(prepared, wrong), /different factor/);

// Compare every suffix of each byte, including the exact prefix of actions
// before truncation, a missing branch, or a dead rule.
const recursive = simpleGrammar(({ word, choice, dead }) => {
  const visit = () => word("root", () => choice([
    [{ op: "begin" }, visit(), { op: "end" }], [], dead("dead arm")
  ]));
  return [{ op: "field", label: 'λ"\\\n' }, visit()];
});
const empty = { start: [], words: [], rules: [] };
const grammars = [recursive, empty, prepared.grammars.input, prepared.grammars.output];
const run = compileNativeGrammars(grammars);
function trace(execute, grammar, bytes, start) {
  const actions = [];
  try {
    return { end: execute(grammar, bytes, start, a => actions.push(a)), actions };
  } catch (err) {
    return { error: [err.name, err.message], actions };
  }
}
for (const grammar of grammars) {
  for (let i = 0; i < 256; i++) {
    const bytes = Uint8Array.of(i);
    for (let start = 0; start <= 8; start++) {
      assert.deepEqual(trace(run, grammar, bytes, start), trace(runSimple, grammar, bytes, start));
    }
  }
}
// Exercise both final and full-batch callback exceptions and reentrancy.
assert.throws(() => run(recursive, Buffer.of(0x40), 0, () => { throw new Error("stop"); }), /stop/);
const deep = new Uint8Array(8193);
deep[8192] = 0x40;
assert.deepEqual(trace(run, recursive, deep, 0), trace(runSimple, recursive, deep, 0));
const snapshot = deep.slice();
let first = true;
const end = run(recursive, snapshot.subarray(0), 0, () => {
  if (!first) return;
  first = false;
  structuredClone(snapshot.buffer, { transfer: [snapshot.buffer] });
  assert.equal(run(recursive, Buffer.of(0x40), 0, () => {}), 2);
});
assert.equal(end, 65538);
const stop = new TypeError("action error");
assert.throws(() => run(recursive, deep, 0, () => { throw stop; }), e => e === stop);
assert.equal(run(empty, Buffer.alloc(0), 0, () => {}), 0);
assert.throws(() => run(empty, deep, -1, () => {}), /offset/);
assert.throws(() => run(structuredClone(empty), deep, 0, () => {}), /grammar/);
assert.throws(() => compileNativeGrammars([{ start: [], words: [[{ word: 0 }]], rules: [] }]), /cycle/);
console.log("Native simple grammars agree on both boundaries, deep recursion, action prefixes and errors.");
