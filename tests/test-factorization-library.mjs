import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compileLibrary, loadLibrary, objectToFunction } from "../object.mjs";
import { validateKIRP } from "../objects/validate.mjs";
import { Value } from "../Value.mjs";
import { decodeWire, encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import {
  compileFactor, compileKVMFactor, compileKVMWasmFactor, compileUVMFactor, emitFactorArtifacts,
  factorize, interpretFactor, loadFactorArtifacts
} from "../factorization/index.mjs";
import { useSpecsFor } from "./helpers/cli.mjs";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const core = loadLibrary(compileLibrary(read("core.k"), { source: "core.k" }));
const generic = loadLibrary(compileLibrary(read("lib/generic.k"), {
  source: "lib/generic.k", libraries: [core], use: useSpecsFor("lib/generic.k")
}));

// Check that every entry survives serialization before any inputs arrive.
let reverse;
for (const name of Object.keys(generic.rels)) {
  const serialized = JSON.stringify(factorize(generic, name));
  const saved = JSON.parse(serialized);
  validateKIRP(saved.factor);
  const program = compileFactor(saved);
  assert.equal(program.module.layer, "mono");
  const targets = [program, compileKVMFactor(saved), await compileKVMWasmFactor(saved), await compileUVMFactor(saved)];
  assert.equal(JSON.stringify(saved), serialized, "compilation preserves the plan");
  if (name === generic.relAlias.reverse) reverse = { plan: saved, targets, serialized };
  for (const rel of Object.values(program.factor.rels)) {
    assert.ok(rel.patternGraph.nodes.every(node => node.kind.startsWith("closed-")));
  }
}
console.log(`Compiled all ${Object.keys(generic.rels).length} relations from lib/generic.k.`);

const { plan, targets, serialized } = reverse;
const direct = interpretFactor(plan, { depth: 64 });
const interpret = objectToFunction({ ...generic, main: generic.relAlias.reverse });
const unit = Value.product({});
const bit = i => Value.variant(String(i), unit);
const list = items => items.reduceRight((cdr, car) =>
  Value.variant("cons", Value.product({ car, cdr })), Value.variant("nil", unit));
for (const [type, values] of [
  ["bit[]", [bit(0), bit(0), bit(1)]],
  ["list[bit[]]", [list([bit(0), bit(1)]), list([]), list([bit(0)])]]
]) {
  const layout = patternFromFilter(`
    bit[] = <{} 0, {} 1>;
    list[X] = <{X car, L cdr} cons, {} nil> = L;
    ?list[${type}]
  `);
  const input = encodeToWire(list(values), layout);
  const expected = encodeToWire(list(values.toReversed()), layout);
  const y = interpret(decodeWire(input, { eager: true }).value);
  assert.deepEqual(encodeToWire(y, y.pattern), expected);
  assert.deepEqual(direct.execute(input), { status: "OK", wire: expected });
  const artifacts = emitFactorArtifacts(plan, layout);
  for (const engine of [compileKVMWasmFactor, compileUVMFactor]) {
    const loaded = await loadFactorArtifacts(artifacts, engine);
    assert.deepEqual(loaded.execute(input), { status: "OK", wire: expected });
  }
  for (const target of targets) {
    assert.deepEqual(target.execute(input), { status: "OK", wire: expected });
    assert.throws(() => target.execute(encodeToWire(unit)), TypeError);
  }
}
assert.equal(JSON.stringify(plan), serialized, "compilation and execution preserve the plan");
console.log("One compiled reverse reorders both bits and lists of bits.");
