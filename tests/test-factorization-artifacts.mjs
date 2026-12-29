import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "../Value.mjs";
import { compileLibraryBuffer, compileObject, compileObjectBuffer, hydrateObject } from "../object.mjs";
import { validateKIRP } from "../objects/validate.mjs";
import { encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { frameEnvelopedWire } from "../ktvm/wire.mjs";
import {
  compileFactor, compileKVMFactor, emitFactorArtifacts, factorize, loadFactorArtifacts, parseCFG
} from "../factorization/index.mjs";

const unit = Value.product({});
const tag = (label, v = unit) => Value.variant(label, v);
const product = Value.product;
const pattern = text => patternFromFilter("?" + text);
const plan = text => factorize(hydrateObject(compileObject(text)));
const source = "list[X] = <{X car, L cdr} cons, {} nil> = L; ?list[X] /cons .car";
const list = "<{<{} a, {} b> car, L cdr} cons, {} nil> = L";
const layout = pattern(list);
const head = plan(source);
const artifacts = emitFactorArtifacts(head, layout);
assert.deepEqual(validateKIRP(JSON.parse(artifacts.factor)), JSON.parse(JSON.stringify(head.factor)));
for (const rel of Object.values(JSON.parse(artifacts.factor).rels)) {
  assert.ok(rel.patternGraph.nodes.every(node => node.kind.startsWith("closed-")));
}
assert.match(artifacts.input, /^S -> W0$/m);
assert.match(artifacts.input, /^R\d+ -> 0 @advance @emit\(0\)/m);
assert.match(artifacts.output, /@lookup\(/);
assert.match(artifacts.output, /@copy\(1\)/);
const other = emitFactorArtifacts(head, pattern("<{{} car, L cdr} cons, {} nil> = L"));
assert.equal(other.factor, artifacts.factor);
assert.notEqual(other.input, artifacts.input);
assert.throws(() => loadFactorArtifacts({ ...artifacts, output: other.output }), /mismatch/);
assert.throws(() => loadFactorArtifacts({ ...artifacts, input: artifacts.input.replace("@advance", "@end") }),
  /mismatch/);

const nil = tag("nil");
const cons = (car, cdr) => tag("cons", product({ car, cdr }));
const sample = encodeToWire(cons(tag("b"), cons(tag("a"), nil)), layout);
const empty = encodeToWire(nil, layout);
const single = parseCFG(artifacts.input);
assert.deepEqual(single.grammar, compileFactor(head).prepare(sample).grammars.input);
assert.deepEqual(single.contract.from, layout);
assert.throws(() => parseCFG(artifacts.input.replace("S -> W0", "S -> W999")), /Undefined/);
assert.throws(() => parseCFG(artifacts.input.replace("W0 -> R0", "W0 -> W0")), /cycle/);
assert.throws(() => parseCFG(artifacts.input + "R0 -> 0\n"), /alternative/);
assert.throws(() => parseCFG(artifacts.input.replace("@advance", "@advance(1)")), /argument/);
assert.throws(() => emitFactorArtifacts(head), /polymorphic input/);
function roundTrip(p, wire) {
  const ref = compileFactor(p);
  const prepared = ref.prepare(wire);
  const saved = emitFactorArtifacts(p, prepared.binding.input);
  const restored = loadFactorArtifacts(saved);
  assert.deepEqual(restored.prepare(wire).grammars, prepared.grammars);
  assert.deepEqual(restored.execute(wire), ref.execute(wire));
  return saved;
}
roundTrip(head, sample);
assert.equal(loadFactorArtifacts(artifacts).execute(empty).status, "FAILED");
assert.throws(() => loadFactorArtifacts(other).prepare(sample), /effective input/);

const label = 'a b)"\\\nλ';
const record = product({ [label]: unit, x: tag("z") });
const open = roundTrip(plan("?{X x, ...} {() left, () right}"), encodeToWire(record));
assert.match(open.input, /@fbegin/);
assert.match(open.output, /@gap/);
roundTrip(plan("?<{} a, {} y, ...> ()"), encodeToWire(tag("z"), pattern("<{} b, {} z, ...>")));
const zero = roundTrip(plan("?{} ()"), encodeToWire(unit));
assert.match(zero.input, /^W0 -> ε$/m);
const dead = [
  ["closed-union", [["bad", 1], ["ok", 2]]],
  ["closed-product", [["loop", 1]]],
  ["closed-product", []]
];
assert.match(roundTrip(plan("()"), encodeToWire(tag("ok"), dead)).input, /Zero-bit cycle/);

const dir = mkdtempSync(join(tmpdir(), "k-factorize-test-"));
const cli = fileURLToPath(new URL("../factorization/cli.mjs", import.meta.url));
function invoke(args, input) {
  return execFileSync(process.execPath, [cli, ...args], { input, stdio: "pipe" });
}
function read(folder) {
  assert.deepEqual(readdirSync(folder).sort(), ["factor.kir.json", "input.cfg", "output.cfg"]);
  const file = name => readFileSync(join(folder, name), "utf8");
  return { factor: file("factor.kir.json"), input: file("input.cfg"), output: file("output.cfg") };
}
try {
  const folder = join(dir, "head");
  invoke(["--input-pattern", list, "-o", folder, source]);
  const saved = read(folder);
  assert.deepEqual(saved, artifacts);
  assert.deepEqual(loadFactorArtifacts(saved, compileKVMFactor).execute(sample).wire,
    encodeToWire(tag("b"), pattern("<{} a, {} b>")));
  assert.throws(() => invoke(["--input-wire", "-", "-o", folder, "()"], sample));
  assert.deepEqual(read(folder), saved);

  // A visited open product closes before binding. Only its pattern is exported.
  const bits = new BitDeque(-1);
  const frame = Buffer.from(frameEnvelopedWire(pattern("{...}"), bits));
  bits.release();
  const fromWire = join(dir, "wire");
  invoke(["--input-wire", "-", "-o", fromWire, "()"], frame);
  assert.deepEqual(read(fromWire), emitFactorArtifacts(plan("()"), pattern("{}")));
  assert.deepEqual(loadFactorArtifacts(read(fromWire)).execute(frame).wire, encodeToWire(unit));

  const closed = join(dir, "closed");
  const ko = join(dir, "id.ko");
  writeFileSync(ko, compileObjectBuffer("?{} ()"));
  invoke(["-o", closed, ko]);
  assert.deepEqual(read(closed), zero);
  assert.deepEqual(emitFactorArtifacts(plan("?{} ()")), zero);

  const library = join(dir, "pick.klib");
  writeFileSync(library, compileLibraryBuffer("pick = .x;"));
  const pick = join(dir, "pick");
  invoke(["--relation", "pick", "--input-pattern", "{{} x}", "-o", pick, library]);
  const select = loadFactorArtifacts(read(pick));
  const x = encodeToWire(product({ x: unit }), pattern("{{} x}"));
  assert.deepEqual(select.execute(x).wire, encodeToWire(unit));

  const conflict = join(dir, "input.cfg");
  writeFileSync(conflict, "keep");
  assert.throws(() => invoke(["-o", dir, ko]), /EEXIST/);
  assert.equal(readFileSync(conflict, "utf8"), "keep");
  assert.ok(!readdirSync(dir).includes("factor.kir.json"));

  const bad = join(dir, "bad");
  assert.throws(() => invoke(["--input-pattern", "{}", "-o", bad, ".x"]), /Incompatible/);
  assert.throws(() => invoke(["-o", bad, ".x"]), /input-pattern/);
  const json = join(dir, "schema.json");
  writeFileSync(json, JSON.stringify(layout));
  invoke(["--input-pattern", json, "-o", bad, "-"], source);
  assert.deepEqual(read(bad), artifacts);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("Three reusable factorization artifacts, CFG round trips and envelope binding passed.");
