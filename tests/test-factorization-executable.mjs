import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Value } from "../Value.mjs";
import { encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { compileObject, hydrateObject } from "../object.mjs";
import { compileFactor, factorize } from "../factorization/index.mjs";
import { recursiveAlias } from "./helpers/pattern-shapes.mjs";
import { presenceFixtures } from "./helpers/polymorphic-presence.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { frameEnvelopedWire } from "../ktvm/wire.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "k-executable-"));
const unit = Value.product({});
const tag = (name, value = unit) => Value.variant(name, value);
const product = Value.product;
const wire = (value, pattern) => encodeToWire(value,
  pattern ? patternFromFilter("?" + pattern) : undefined, { preserveOpenProducts: true });
function frame(graph, bits = 0, width = 0) {
  const payload = new BitDeque(-1);
  try {
    if (width) payload.pushBits(bits, width);
    return Buffer.from(frameEnvelopedWire(graph, payload));
  } finally { payload.release(); }
}

function build(engine, target, source, options = []) {
  const path = join(dir, engine + "-" + target);
  execFileSync(process.execPath, [engine + "/bin/" + engine + "-compile.mjs",
    "--target", target, ...options, source, "-o", path], { cwd: root });
  assert.ok(!readdirSync(dir).some(name => name.endsWith(".kpoly.json")));
  if (target === "native") return input => {
    const { stdout, stderr, status } = spawnSync(path, [], {
      input, timeout: 15000, env: { ...process.env, K_TRACE_FACTOR: "1" }
    });
    assert.ok([0, 1, 2].includes(status), stderr.toString());
    const match = /K_FACTOR input_rules=(\d+) output_rules=(\d+) handles=(\d+)/.exec(stderr);
    if (!status) assert.ok(match, "missing grammar execution trace");
    return { status, output: stdout, counts: match?.slice(1).map(Number) };
  };
  const module = new WebAssembly.Module(readFileSync(path));
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  const x = new WebAssembly.Instance(module).exports;
  return input => {
    const ptr = x.k_prepare(input.length);
    new Uint8Array(x.memory.buffer, ptr, input.length).set(input);
    const status = x.k_run();
    const output = status ? Buffer.alloc(0)
      : Buffer.from(new Uint8Array(x.memory.buffer, x.k_output(), x.k_output_size()));
    return { status, output, counts: [x.k_input_rules(), x.k_output_rules(), x.k_handles()] };
  };
}

function check(engine, target, source, samples, invalid = [], options) {
  const reference = compileFactor(factorize(hydrateObject(compileObject(source))));
  const run = build(engine, target, source, options);
  for (const bad of invalid) assert.equal(run(bad).status, 2);
  for (const [input, expectedHandles] of samples) {
    const expected = reference.execute(input);
    const { status, output, counts } = run(input);
    assert.equal(status, expected.status === "OK" ? 0 : 1, source);
    if (status) continue;
    assert.deepEqual(output, expected.wire, source);
    assert.ok(counts[0] && counts[1]);
    assert.equal(counts[2], expectedHandles);
  }
}

try {
  for (const engine of ["ktvm", "uvm"]) for (const target of ["native", "wasm"]) {
    const bit = "<{} a, {} b>";
    const closed = wire(tag("b"), bit);
    check(engine, target, "?" + bit + " ()", [
      [closed, 0], [wire(tag("b"), "<{} b, ...>"), 0]
    ], [wire(unit), Buffer.alloc(0), closed.subarray(0, -1), Buffer.concat([closed, Buffer.alloc(1)])]);
    const fixed = JSON.stringify(patternFromFilter("?" + bit));
    check(engine, target, "?" + bit + " /a", [[closed, 0], [wire(tag("a"), bit), 0]],
      [wire(tag("b"), "<{} b, ...>")], ["--input-pattern", fixed]);
    const unicode = product({ "": unit, "x": tag("b"), "λ": unit, "漢": unit,
      "\ue000": tag("z"), "🦉": unit, "\u{20000}": unit, "\u{10ffff}": unit });
    let deep = tag("end");
    for (let i = 0; i < 20000; i++) deep = tag("next", deep);
    // Send {} |b with both spellings. The fixed input guard and the
    // output writer must agree on the DFS order of the quotient.
    const alias = frame(recursiveAlias(), 1, 1);
    const canonical = encodeToWire(tag("b"), recursiveAlias());
    assert.notDeepEqual(alias, canonical);
    check(engine, target, "()", [[alias, 1], [canonical, 1]], [closed],
      ["--input-pattern", JSON.stringify(recursiveAlias())]);
    check(engine, target, "()", [
      [alias, 1],
      [wire(unit), 1], [wire(tag("λ")), 1], [wire(unicode), 1],
      [wire(tag("a"), "<{} a, {X x, ...} b, ...>"), 1],
      [wire(deep, "<{} end, N next> = N"), 1], [wire(unit), 1]
    ], [
      frame([["any", []]]), frame([["closed-product", [["loop", 0]]]]),
      frame([["closed-union", [["loop", 0]]]]), frame([["open-product", [["loop", 0]]]])
    ]);
    const f = presenceFixtures();
    check(engine, target, "?{X x, ...} {() left, () right}", [
      [f.openPresent, 2], [f.present, 2], [wire(unicode), 2]
    ], [f.openEmpty, f.closedMissing, f.missing]);
    const list = "<{<{} a, {} b> car, L cdr} cons, {} nil> = L";
    const nil = tag("nil");
    const cons = (car, cdr) => tag("cons", product({ car, cdr }));
    check(engine, target, "list[X] = <{X car, L cdr} cons, {} nil> = L; ?list[X] /cons .car",
      [[wire(nil, list), 0], [wire(cons(tag("b"), cons(tag("a"), nil)), list), 2]]);
    console.log(engine, target, "factored executable passed");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
