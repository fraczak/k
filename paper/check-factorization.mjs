// Run the definitions printed in the paper, using its index and list patterns.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "../Value.mjs";
import { compileObject, hydrateObject } from "../object.mjs";
import { compileFactor, emitFactorArtifacts, factorize, loadFactorArtifacts } from "../factorization/index.mjs";
import { compileExecutable } from "../factorization/executable.mjs";
import { instantiateExecutableWasm } from "../factorization/wasm.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { decodeWire, encodeToWire, readBitsAt } from "../codecs/runtime/prefix-codec.mjs";
import { splitWireHeaderOnly } from "../ktvm/wire.mjs";

const source = readFileSync(new URL("./factorization.tex", import.meta.url), "utf8");
const listings = [...source.matchAll(/\\begin\{Kcode\}([\s\S]*?)\\end\{Kcode\}/g)].map(m => m[1]);
const nth = listings.find(s => s.includes("nth ="));
const copies = listings.find(s => s.includes("copies ="));
const definitions = nth.slice(0, nth.indexOf("nth ="));
const program = s => compileFactor(factorize(hydrateObject(compileObject(s))));
const pattern = s => patternFromFilter(definitions + "?" + s);
const { product, variant } = Value;
const unit = product({});
const index = n => n ? variant("next", index(n - 1)) : variant("here", unit);
const list = xs => xs.reduceRight((cdr, car) => variant("cons", product({ car, cdr })), variant("nil", unit));

function checkBits(wire, expected) {
  const { headerBitLen } = splitWireHeaderOnly(wire);
  const bits = [...expected].map((_, i) => readBitsAt(wire, headerBitLen + i, 1)).join("");
  assert.equal(bits, expected);
  const end = headerBitLen + expected.length;
  assert.equal(wire.length, Math.ceil(end / 8));
  assert.equal(readBitsAt(wire, end, wire.length * 8 - end), 0);
}

const selector = hydrateObject(compileObject(nth + "nth"));
const plan = factorize(selector);
const select = compileFactor(plan);
const bit = i => variant(String(i), unit);
const input = encodeToWire(product({ n: index(1), xs: list([bit(1), bit(0)]) }),
  pattern("{index[] n, list[<{} 0, {} 1>] xs}"));
const prepared = select.prepare(input);
const offset = splitWireHeaderOnly(input).headerBitLen;
checkBits(input, "1001001");
checkBits(prepared.wire, "10010001101");
assert.deepEqual(prepared.entries.map(e => [e.start - offset, e.end - offset]), [[3, 4], [5, 6]]);
const selected = select.run(prepared.wire);
checkBits(selected.wire, "0110");
const output = encodeToWire(bit(0), pattern("<{} 0, {} 1>"));
assert.deepEqual(select.restore(prepared, selected.wire), output);

// Change the layout of X without changing the compiled factor. The second
// list has two distinct occurrences even though each element takes zero bits.
const units = encodeToWire(product({ n: index(1), xs: list([unit, unit]) }),
  pattern("{index[] n, list[{}] xs}"));
const unitList = select.prepare(units);
assert.deepEqual(unitList.wire, prepared.wire);
assert.equal(unitList.entries.length, 2);
assert.ok(unitList.entries.every(e => e.start === e.end));
const samples = [
  { wire: input, expected: output, precompiled: false },
  { wire: units, expected: encodeToWire(unit, pattern("{}")), precompiled: false }
];
const artifacts = samples.map(({ wire, expected }) => {
  const files = emitFactorArtifacts(plan, wire);
  assert.deepEqual(loadFactorArtifacts(files).execute(wire), { status: "OK", wire: expected });
  return files;
});
assert.equal(artifacts[0].factor, artifacts[1].factor);
const productions = text => text.split("\n").filter(line => line.includes(" -> "));
assert.notDeepEqual(productions(artifacts[0].input), productions(artifacts[1].input));

// Section 4. Both calls use one instance of pick, with independent x patterns.
const picks = factorize(hydrateObject(compileObject("pick = .x; {.a pick f, .b pick g}")));
assert.equal(picks.instances.filter(i => i.name === "pick").length, 1);
const pickInput = encodeToWire(product({ a: product({ x: bit(1) }), b: product({ x: unit }) }),
  pattern("{{<{} 0, {} 1> x} a, {{} x} b}"));
const pickOutput = encodeToWire(product({ f: bit(1), g: unit }), pattern("{<{} 0, {} 1> f, {} g}"));
assert.deepEqual(compileFactor(picks).execute(pickInput), { status: "OK", wire: pickOutput });

// The right field's pattern changes the tag index and its width in the result.
const left = program("?{X left, X right} .left");
const z = variant("z", unit);
const fields = encodeToWire(product({ left: z, right: variant("a", unit) }),
  pattern("{<{} b, {} z, ...> left, <{} a, {} y, ...> right}"));
checkBits(fields, "10");
const restored = left.execute(fields);
assert.deepEqual(restored.wire, encodeToWire(z, pattern("<{} a, {} b, {} y, {} z, ...>")));
checkBits(restored.wire, "11");

const identity = program("()");
const keep = { preserveOpenProducts: true };
const header = wire => splitWireHeaderOnly(wire).rawPlist;

// Section 3. With fixed edges, all four headers encode the same tree.
const oneField = product({ x: bit(0) });
const missing = program(".y");
const mismatch = program(".x /1");
for (const tags of ["<{} 0, {} 1>", "<{} 0, {} 1, ...>"]) {
  const fixed = pattern(`{${tags} x}`);
  for (const p of [fixed, pattern(`{${tags} x, ...}`)]) {
    const wire = encodeToWire(oneField, p, keep);
    assert.deepEqual(header(wire), p);
    checkBits(wire, "0");
    const { value } = decodeWire(wire, { eager: true });
    assert.deepEqual(value.product, oneField.product);
    assert.deepEqual(header(identity.execute(wire).wire), fixed);
    assert.throws(() => missing.prepare(wire), /Incompatible input pattern/);
    assert.equal(mismatch.execute(wire).status, "FAILED");
  }
}

// The same header can give different bindings depending on which products occur.
const cells = pattern("<{{} car, L cdr, ...} cons, {} nil> = L");
for (const n of [0, 1, 2]) {
  const wire = encodeToWire(list(Array(n).fill(unit)), cells, keep);
  assert.deepEqual(header(wire), cells);
  checkBits(wire, "0".repeat(n) + "1");
  assert.deepEqual(header(identity.execute(wire).wire), n === 0 ? cells : pattern("list[{}]"));
}

// Every subset of m independent product nodes can be visited.
for (let m = 1; m <= 6; m++) {
  const fields = Array.from({ length: m }, (_, i) => i);
  const choices = fields.map(i => `<{} skip, {{} p${i}, ...} take> f${i}`);
  const type = pattern(`{${choices.join(", ")}}`);
  const outputs = new Set();
  for (let mask = 0; mask < 2 ** m; mask++) {
    const value = product(Object.fromEntries(fields.map(i => {
      const take = mask & (1 << i);
      return [`f${i}`, take ? variant("take", product({ [`p${i}`]: unit })) : variant("skip", unit)];
    })));
    const wire = encodeToWire(value, type, keep);
    assert.deepEqual(header(wire), type);
    outputs.add(JSON.stringify(header(identity.execute(wire).wire)));
  }
  assert.equal(outputs.size, 2 ** m);
}

const repeat = program(definitions + copies + "copies");
const pair = pattern("{index[] n, index[] x}");
const target = pattern("list[index[]]");
for (const n of [...Array(33).keys(), 64, 128]) {
  const x = index(n);
  const wire = encodeToWire(product({ n: x, x }), pair);
  const saved = repeat.prepare(wire);
  assert.equal(saved.entries.length, 1);
  const result = repeat.run(saved.wire);
  checkBits(result.wire, "010".repeat(n) + "1");
  const restored = repeat.restore(saved, result.wire);
  checkBits(restored, ("0" + "1".repeat(n) + "0").repeat(n) + "1");
  assert.deepEqual(restored, encodeToWire(list(Array(n).fill(x)), target));
}
console.log("Paper examples passed (nth, exported grammars, pick, recoding, product closure, distinct headers, copies).");

// Run the complete C boundary on both targets. Build once per entry and
// target, reuse the executable across frames and check its rule counters.
async function checkExecutable(engine, object, cases, handles, outputPath) {
  await compileExecutable(engine, object, { target: "native", outputPath });
  const bytes = await compileExecutable(engine, object, { target: "wasm" });
  const module = new WebAssembly.Module(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const wasm = await instantiateExecutableWasm(module);
  for (const { wire, expected, precompiled } of cases) {
    const native = spawnSync(outputPath, [], {
      input: wire, timeout: 15000, env: { ...process.env, K_TRACE_FACTOR: "1" }
    });
    if (native.error) throw native.error;
    assert.equal(native.status, 0, native.stderr.toString());
    assert.deepEqual(native.stdout, expected);
    assert.deepEqual(wasm.execute(wire), { status: "OK", wire: expected });
    const x = wasm.exports;
    const counts = [x.k_input_rules(), x.k_output_rules(), x.k_handles()];
    assert.ok(counts[0] > 0 && counts[1] > 0);
    assert.equal(counts[2], handles);
    // Only the native trace reports which tables were selected.
    const trace = /K_FACTOR input_rules=(\d+) output_rules=(\d+) handles=(\d+) precompiled=([01])/.exec(native.stderr);
    assert.ok(trace);
    assert.deepEqual(trace.slice(1).map(Number), [...counts, Number(precompiled)]);
  }
}

const dir = mkdtempSync(join(tmpdir(), "k-paper-"));
try {
  const closed = hydrateObject(compileObject("?<{} 0, {} 1> ()"));
  const singleton = encodeToWire(bit(1), pattern("<{} 1, ...>"));
  const recoded = encodeToWire(bit(1), pattern("<{} 0, {} 1>"));
  checkBits(singleton, "");
  checkBits(recoded, "1");
  checkBits(output, "0");
  const identityCases = [
    { wire: recoded, expected: recoded, precompiled: true },
    { wire: singleton, expected: recoded, precompiled: false },
    // Return to the canonical header on the same Wasm instance with a different payload.
    { wire: output, expected: output, precompiled: true }
  ];
  for (const engine of ["ktvm", "uvm"]) {
    await checkExecutable(engine, selector, samples, 2, join(dir, engine + "-nth"));
    await checkExecutable(engine, closed, identityCases, 0, join(dir, engine + "-closed"));
    console.log(engine, "native and Wasm passed (nth, closed identity with canonical and singleton headers).");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
