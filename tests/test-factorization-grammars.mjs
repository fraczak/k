import assert from "node:assert/strict";
import { Value } from "../Value.mjs";
import { compileObject, hydrateObject } from "../object.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { splitWireHeaderOnly } from "../ktvm/wire.mjs";
import { compileTransformations, factorize, interpretFactor, runSimple } from "../factorization/index.mjs";

const unit = Value.product({});
const tag = (label, value = unit) => Value.variant(label, value);
const product = Value.product;
const defs = "bit[] = <{} 0, {} 1>; list[X] = <{X car, L cdr} cons, {} nil> = L;";
const pattern = text => patternFromFilter(defs + "?" + text);
const program = text => interpretFactor(factorize(hydrateObject(compileObject(defs + text))), { depth: 4 });

// Run serialized grammars without the plan, layouts, handle table or allocator.
function trace(grammar, wire) {
  const actions = [];
  const { headerBitLen } = splitWireHeaderOnly(wire);
  const end = runSimple(JSON.parse(JSON.stringify(grammar)), wire, headerBitLen, a => {
    actions.push(a.op === "emit" || a.op === "copy" ? a.op + a.bit : a.op);
  });
  return { actions, bits: end - headerBitLen };
}

{
  const p = program("?list[X] ()");
  const layout = pattern("list[bit[]]");
  const generated = compileTransformations(p.signature, p.bind(layout));
  const list = xs => xs.reduceRight((cdr, car) => tag("cons", product({ car, cdr })), tag("nil"));
  const wire = encodeToWire(list([tag("1"), tag("0")]), layout);
  const prepared = p.prepare(wire);
  const empty = p.prepare(encodeToWire(list([]), layout));
  assert.deepEqual(prepared.grammars, generated);
  assert.deepEqual(prepared.grammars, empty.grammars);
  const { input, output } = prepared.grammars;
  const cell = ["advance", "emit0", "begin", "advance", "end"];
  assert.deepEqual(trace(input, wire), {
    actions: [...cell, ...cell, "advance", "emit1"], bits: 5
  });
  assert.deepEqual(trace(output, prepared.wire), {
    actions: [
      "emit0", "lookup", "copy1", "copy0", "end_lookup",
      "emit0", "lookup", "copy0", "copy1", "copy1", "copy0", "end_lookup", "emit1"
    ], bits: 9
  });
  assert.deepEqual(p.restore(prepared, prepared.wire), wire);
  assert.deepEqual(p.restore(empty, empty.wire), encodeToWire(list([]), layout));
}

{
  const p = program("?{X x, ...} ()");
  const wire = encodeToWire(product({ a: unit, x: unit, z: unit }), pattern("{{} a, {} x, {} z}"));
  const prepared = p.prepare(wire);
  assert.deepEqual(trace(prepared.grammars.input, wire), {
    actions: ["open", "fbegin", "fend", "begin", "end", "fbegin", "fend", "close"], bits: 0
  });
  assert.deepEqual(trace(prepared.grammars.output, prepared.wire), {
    actions: ["popen", "gap", "lookup", "copy1", "copy0", "end_lookup", "gap",
      "pclose", "copy0", "copy1", "copy1", "copy0", "end_prod"], bits: 6
  });
  assert.deepEqual(p.restore(prepared, prepared.wire), wire);
}

{
  const p = program("?<{} a, {} y, ...> ()");
  const wire = encodeToWire(tag("z"), pattern("<{} b, {} z, ...>"));
  const prepared = p.prepare(wire);
  assert.deepEqual(trace(prepared.grammars.input, wire), {
    actions: ["emit1", "emit0", "begin", "advance", "end"], bits: 1
  });
  assert.deepEqual(trace(prepared.grammars.output, prepared.wire), {
    actions: ["lookup", "copy1", "copy0", "end_lookup"], bits: 4
  });
  assert.deepEqual(p.restore(prepared, prepared.wire),
    encodeToWire(tag("z"), pattern("<{} a, {} b, {} y, {} z, ...>")));
}

// For a three-way choice 11 has no production, including in a hidden
// payload and the private H grammar. Check truncation independent of padding.
{
  const p = program("()");
  const wire = encodeToWire(tag("b"), pattern("<{} a, {} b, {} c>"));
  const { input, output } = p.prepare(wire).grammars;
  for (const grammar of [input, output]) {
    assert.throws(() => runSimple(grammar, Uint8Array.of(3), 6, () => {}), /ordinal/);
    assert.throws(() => runSimple(grammar, Uint8Array.of(0), 7, () => {}), /Truncated/);
  }
}

// A compulsory cycle does not poison other arms. The dead alternative
// includes a product and a singleton choice in a mutually recursive pair.
{
  const p = program("()");
  const layout = [
    ["closed-union", [["bad", 1], ["ok", 3]]],
    ["closed-product", [["x", 2]]],
    ["closed-union", [["loop", 1]]],
    ["closed-product", []]
  ];
  const { input } = p.prepare(encodeToWire(tag("ok"), layout)).grammars;
  assert.equal(runSimple(input, Uint8Array.of(1), 7, () => {}), 8);
  assert.throws(() => runSimple(input, Uint8Array.of(0), 7, () => {}), /Zero-bit cycle/);
}

// Repeated empty subwords are represented by a DAG. This layout describes
// 2^40 unit occurrences within a single saved span. Only begin and end
// should remain, and neither construction nor execution may unfold the DAG.
{
  const p = program("()");
  const layout = Array.from({ length: 40 }, (_, i) =>
    ["closed-product", [["a", i + 1], ["b", i + 1]]]);
  layout.push(["closed-product", []]);
  const { input } = compileTransformations(p.signature, p.bind(layout));
  assert.ok(input.words.length <= layout.length + 1);
  const actions = [];
  assert.equal(runSimple(input, Buffer.alloc(0), 0, a => actions.push(a.op)), 0);
  assert.deepEqual(actions, ["begin", "end"]);
}

console.log("Simple grammars: action words, zero-bit fields, unlisted tags, invalid choices and dead arms.");
