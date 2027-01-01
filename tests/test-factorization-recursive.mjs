// Compile each entry before choosing a layout. Each generator specifies the
// expected value AND the unified output pattern independently of the adapters.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Value } from "../Value.mjs";
import { compileLibrary, loadLibrary, objectToFunction } from "../object.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import {
  compileFactor, compileKVMFactor, compileKVMWasmFactor, compileUVMFactor, factorize, interpretFactor
} from "../factorization/index.mjs";
import { subPlist } from "../ktvm/schema.mjs";
import { optimizeKTVM } from "../ktvm/optimize/index.mjs";
import { executeKTVMWire } from "../ktvm/vm.mjs";
import { compileExecutableWasm } from "../factorization/executable.mjs";
import { instantiateExecutableWasm } from "../factorization/wasm.mjs";

const source = readFileSync(new URL("./fixtures/factorization-recursive.k", import.meta.url), "utf8");
const library = loadLibrary(compileLibrary(source));
const entries = new Map();
for (const name of Object.keys(library.relAlias)) {
  if (name === "__main__") continue;
  const plan = factorize(library, name);
  const compiled = compileFactor(plan);
  entries.set(name, {
    interpret: objectToFunction({ ...library, main: library.relAlias[name] }),
    direct: interpretFactor(plan, { depth: 128 }),
    compiled,
    kvm: compileKVMFactor(plan),
    kvmWasm: await compileKVMWasmFactor(plan),
    uvm: await compileUVMFactor(plan),
    tape: await instantiateExecutableWasm(await compileExecutableWasm("ktvm", plan, { clangOpt: "-O0" })),
    structural: await instantiateExecutableWasm(await compileExecutableWasm("uvm", plan, { clangOpt: "-O0" })),
    optimized: optimizeKTVM(compiled.module).module,
    ok: 0, failed: 0
  });
}

const unit = Value.product({});
const product = Value.product;
const tag = (label, value = unit) => Value.variant(label, value);
const bit = i => tag(String(i % 2));
const list = values => values.reduceRight((cdr, car) => tag("cons", product({ car, cdr })), tag("nil"));
const patterns = new Map();
function pattern(type) {
  if (patterns.has(type)) return patterns.get(type);
  const schema = patternFromFilter(`
  bit[] = <{} 0, {} 1>;
  items[X] = <{} nil, {X car, L cdr} cons> = L;
  plain[X] = <X tip, {T left, T right} fork> = T;
  ?${type}
`);
  patterns.set(type, schema);
  return schema;
}
const child = (schema, label) => subPlist(schema, schema[0][1].find(([l]) => l === label)[1]);
const unitPattern = pattern("{}");
const quota = { maxSteps: 100000 };
const inputs = new Set();
const schemas = new Set();

// Compare the two stages separately so a bad closed result cannot be
// hidden by restoration. Also run the optimized module on the same bits.
function example(label, schema, value) {
  const input = encodeToWire(value, schema);
  const original = decodeWire(input, { eager: true }).value;
  assert.deepEqual(original.pattern, schema, label);
  schemas.add(JSON.stringify(schema));
  inputs.add(input.toString("hex"));

  return (name, target, expected) => {
    const entry = entries.get(name);
    const { interpret, direct, compiled, optimized } = entry;
    try {
      const y = interpret(original);
      const envelope = expected === undefined ? { status: "FAILED", wire: null }
        : { status: "OK", wire: encodeToWire(expected, target) };
      assert.deepEqual(entry.tape.execute(input), envelope, "kTVM executable");
      assert.deepEqual(entry.structural.execute(input), envelope, "uVM executable");
      const prepared = compiled.prepare(input);
      assert.deepEqual(prepared.binding.output, target, "unified output pattern");
      const closed = direct.run(prepared.wire);
      assert.deepEqual(entry.kvm.run(prepared.wire), closed, "kVM closed result");
      assert.deepEqual(entry.kvmWasm.run(prepared.wire), closed, "kVM Wasm closed result");
      assert.deepEqual(entry.uvm.run(prepared.wire), closed, "uVM Wasm closed result");
      const result = compiled.run(prepared.wire, { quota });
      const fast = executeKTVMWire(optimized, prepared.wire, { quota, decodeValue: false });
      assert.deepEqual(result, closed, "compiled and interpreted closed factors");
      assert.equal(fast.status, closed.status, "optimized status");
      if (expected === undefined) {
        assert.equal(y, undefined, "K interpreter should fail");
        assert.deepEqual(closed, { status: "FAILED", wire: null });
        assert.equal(fast.wire ?? null, null);
        entry.failed++;
        return;
      }
      assert.ok(y, "K interpreter should succeed");
      assert.equal(closed.status, "OK");
      assert.deepEqual(Buffer.from(fast.wire), closed.wire, "optimized closed result");
      const wanted = encodeToWire(expected, target);
      assert.deepEqual(y.pattern, target, "interpreter output pattern");
      assert.deepEqual(encodeToWire(y, target), wanted, "interpreter value under the expected pattern");
      assert.deepEqual(compiled.restore(prepared, result.wire), wanted, "restored envelope");
      entry.ok++;
    } catch (cause) {
      throw new Error(`${name} on ${label} (k-wire ${input.toString("hex")})`, { cause });
    }
  };
}

// The same X can have a zero-bit layout, a fixed width, a recursive layout,
// an open union, or a product with a union below an unselected alternative.
const elements = [
  ["{}", () => unit],
  ["bit[]", bit],
  ["items[bit[]]", i => list(Array.from({ length: i % 5 }, (_, j) => bit(i + j)))],
  ["<{} a, bit[] z, ...>", i => i % 3 ? tag("z", bit(i)) : tag("a")],
  ["{bit[] flag, <{} ok, {X x, ...} other> state}", i => product({ flag: bit(i), state: tag("ok") })]
];

// Layouts with no extra fields, and with fields before, between and after
// item/next. The spelling next_ can coincide with the private handle label.
const extras = [
  ["", () => ({})],
  [", bit[] a, {} next_, bit[] z", i => ({ a: bit(i), next_: unit, z: bit(i + 1) })],
  [", items[bit[]] m, <{} b, ...> z", i => ({ m: list([bit(i), bit(i + 1)]), z: tag("b") })]
];

function chains() {
  for (const [type, at] of elements) for (const [fields, extra] of extras) {
    const row = `{${type} item, L next${fields}} node`;
    const tails = [
      ["{} end", ["end"]],
      ["{} end, bit[] a, bit[] node_, bit[] z", ["a", "end", "node_", "z"]],
      ["{} end, bit[] z, ...", ["end", "z"]],
      ["bit[] node_, ...", ["node_"]],
      ["bit[] a, bit[] z, {Y unused, ...} dead, ...", ["a", "z"]]
    ];
    for (const [tags, endings] of tails) {
      const layout = s => pattern(`<${row}, ${s}> = L`);
      const input = layout(tags);
      // Completing an open union can change all recursive tag widths.
      const unified = endings.includes("end") ? input : layout("{} end, " + tags);
      for (const end of endings) for (const n of [0, 1, 2, 3, 4, 7, 12, 21]) {
        const complete = end === "end";
        const terminal = tag(end, complete ? unit : bit(n));
        let xs = terminal;
        let last;
        const items = Array.from({ length: n }, (_, i) => at(i));
        for (let i = n - 1; i >= 0; i--) {
          const node = product({ item: items[i], next: xs, ...extra(i) });
          last ??= node;
          xs = tag("node", node);
        }
        const check = example(`chain ${row} ${tags} length=${n} end=${end}`, input, xs);
        check("last_item", pattern(type), items.at(-1));
        check("last_row", child(unified, "node"), last);
        check("terminal", unified, terminal);
        check("collect", pattern(`items[${type}]`), complete ? list(items) : undefined);
        check("even", unitPattern, complete && n % 2 === 0 ? unit : undefined);
        check("odd", unitPattern, complete && n % 2 === 1 ? unit : undefined);
      }
    }
  }
}

// All ordered binary tree shapes up to the given number of forks. For each
// shape enumerate every way to replace tips by an unlisted variant.
function* shapes(forks) {
  if (forks === 0) {
    yield null;
    return;
  }
  for (let i = 0; i < forks; i++) {
    for (const left of shapes(i)) {
      for (const right of shapes(forks - i - 1)) yield [left, right];
    }
  }
}

function trees() {
  for (const [type, at] of elements) for (const [fields, extra] of extras) {
    const tip = `{${type} item${fields}} tip`;
    const fork = `{T left, T right${fields}} fork`;
    const target = pattern(`plain[${type}]`);
    for (const suffix of ["", ", ..."]) {
      const input = pattern(`<${tip}, ${fork}, bit[] tip_${suffix}> = T`);
      const leaf = child(input, "tip");
      for (let n = 0; n <= 3; n++) for (const shape of shapes(n)) {
        for (let mask = 0; mask < 2 ** (n + 1); mask++) {
          let index = 0;
          const tips = [];
          function build(node) {
            if (node === null) {
              const i = index++;
              if (mask & (1 << i)) return { value: tag("tip_", bit(i)) };
              const item = at(i);
              const row = product({ item, ...extra(i) });
              tips.push(row);
              return { value: tag("tip", row), mirror: tag("tip", item) };
            }
            const l = build(node[0]);
            const r = build(node[1]);
            return {
              value: tag("fork", product({ left: l.value, right: r.value, ...extra(index) })),
              mirror: l.mirror && r.mirror && tag("fork", product({ left: r.mirror, right: l.mirror }))
            };
          }
          const { value, mirror } = build(shape);
          const check = example(`tree ${tip} shape=${JSON.stringify(shape)} mask=${mask}`, input, value);
          check("first_item", pattern(type), tips[0]?.product.item);
          check("right_row", leaf, tips.at(-1));
          check("mirror", target, mirror);
        }
      }
    }
  }
}

// Exhaust every nonempty subset of four labels on each side, with every
// selectable pair of tags. Also close one or both sides over the full set.
function pairs() {
  const tags = ["a", "b", "b_", "z"];
  const all = (1 << tags.length) - 1;
  const labels = mask => tags.filter((_, i) => mask & (1 << i));
  const union = (mask, closed) => "<" + labels(mask).map(l => "bit[] " + l).join(", ") +
    (closed ? ">" : ", ...>");
  const sides = Array.from({ length: all }, (_, i) => ({ mask: i + 1, closed: false }));
  sides.push({ mask: all, closed: true });
  for (const l of sides) for (const r of sides) {
    const left = union(l.mask, l.closed);
    const right = union(r.mask, r.closed);
    const input = pattern(`<
      { ${left} left, ${right} right, bit[] a, {} right_ } pair,
      { T next, bit[] z } step, ...
    > = T`);
    const target = pattern(union(l.mask | r.mask, l.closed || r.closed));
    for (const a of labels(l.mask)) for (const b of labels(r.mask)) {
      const x = tag(a, bit(0));
      const y = tag(b, bit(1));
      let value = tag("pair", product({ left: x, right: y, a: bit(1), right_: unit }));
      for (let depth = 0; depth <= 3; depth++) {
        const check = example(`pair ${left}/${right} ${a}/${b} depth=${depth}`, input, value);
        check("take_left", target, depth % 2 ? y : x);
        check("take_right", target, depth % 2 ? x : y);
        value = tag("step", product({ next: value, z: bit(depth) }));
      }
    }
  }
}

// An empty chain may have no node case at all, or only a partial
// description of it. Both are legal since the payload never visits it.
function partialChains() {
  for (const [schema, end] of [
    ["<{} end, ...>", "end"],
    ["<{} end, {...} node, ...>", "end"],
    ["<{} z, ...>", "z"]
  ]) {
    const terminal = tag(end);
    const input = pattern(schema);
    const extra = end === "z" ? ", {} z" : "";
    const unified = pattern(`<{} end, {X item, L next, ...} node${extra}, ...> = L`);
    const check = example(schema, input, terminal);
    check("terminal", unified, terminal);
    check("last_row", child(unified, "node"), undefined);
    check("last_item", pattern("X"), undefined);
    check("collect", pattern("items[X]"), end === "end" ? list([]) : undefined);
    check("even", unitPattern, end === "end" ? unit : undefined);
    check("odd", unitPattern, undefined);
  }
}

function checkInputContracts() {
  // Missing required alternatives on closed unions, a missing field and
  // conflicting occurrences of X are contradictions even in unused cases.
  for (const [name, schema, value] of [
    ["terminal", "<{} end>", tag("end")],
    ["last_row", "<{} end, {T next} node, ...> = T", tag("end")],
    ["first_item", "<{bit[] item} tip>", tag("tip", product({ item: bit(0) }))],
    ["take_left", "<{<{} a> left, <{} b> right} pair, ...>",
      tag("pair", product({ left: tag("a"), right: tag("b") }))]
  ]) {
    const input = encodeToWire(value, pattern(schema));
    const { interpret, compiled, tape, structural } = entries.get(name);
    assert.throws(() => interpret(decodeWire(input, { eager: true }).value), /does not intersect/, schema);
    assert.throws(() => compiled.prepare(input), /Incompatible input pattern/, schema);
    for (const runner of [tape, structural]) {
      assert.throws(() => runner.execute(input), /incompatible k-wire/, schema);
    }
  }

  // A product can be witnessed inside an unlisted terminal variant.
  const layout = pattern("<{} end, {{} item, L next} node, {...} stop, ...> = L");
  let value = tag("stop");
  for (let i = 0; i < 8; i++) value = tag("node", product({ item: unit, next: value }));
  const wire = encodeToWire(value, layout, { preserveOpenProducts: true });
  const expected = encodeToWire(tag("stop"), pattern("<{} end, {{} item, L next} node, {} stop, ...> = L"));
  const entry = entries.get("terminal");
  for (const runner of [entry.direct, entry.compiled, entry.kvm, entry.kvmWasm, entry.uvm,
    entry.tape, entry.structural]) {
    assert.deepEqual(runner.execute(wire), { status: "OK", wire: expected });
  }
}

partialChains();
checkInputContracts();
chains();
console.log("Chains, partial headers and input rejection passed.");
trees();
console.log("All binary tree shapes through three forks and all tip masks passed.");
pairs();

let successes = 0;
let failures = 0;
for (const [name, { ok, failed }] of entries) {
  assert.ok(ok > 0, `${name} was never observed to succeed`);
  successes += ok;
  failures += failed;
  console.log(`${name}: ${ok} successes, ${failed} ordinary failures`);
}
assert.equal(inputs.size, 9447);
assert.equal(schemas.size, 364);
assert.equal(successes + failures, 26766);
console.log(`${entries.size} relations, ${schemas.size} patterns, ${inputs.size} distinct input envelopes.`);
console.log(`${successes + failures} calls, ${successes} successes, ${failures} ordinary failures, plus 4 rejected inputs and one open terminal.`);
