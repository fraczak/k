import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { Value } from "../Value.mjs";
import { encodeToWire } from "../codecs/runtime/prefix-codec.mjs";
import { patternFromFilter } from "../codecs/runtime/pattern-k.mjs";
import { compileObject, hydrateObject } from "../object.mjs";
import { compileFactor, factorize } from "../factorization/index.mjs";
import { generateExecutableC } from "../factorization/executable.mjs";
import { instantiateExecutableWasm } from "../factorization/wasm.mjs";
import { compileWithBundledToolchain } from "../uvm/wasm-toolchain.mjs";
import { recursiveAlias } from "./helpers/pattern-shapes.mjs";
import { presenceFixtures } from "./helpers/polymorphic-presence.mjs";
import { BitDeque } from "../ktvm/bit-deque.mjs";
import { frameEnvelopedWire } from "../ktvm/wire.mjs";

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

async function build(engine, target, source, options = []) {
  const out = mkdtempSync(join(dir, engine + "-" + target + "-"));
  const path = join(out, "program");
  // Each CLI gets its own argv and exit code. Within one process V8 can reuse
  // the compiled Wasm modules for the bundled clang and lld across workers.
  const cli = new URL(`../${engine}/bin/${engine}-compile.mjs`, import.meta.url);
  const compiler = new Worker(cli, { argv: ["--target", target, ...options, source, "-o", path] });
  const [status] = await once(compiler, "exit");
  assert.equal(status, 0, `${engine} ${target}: ${source}`);
  assert.ok(!readdirSync(out).some(name => name.endsWith(".kpoly.json")));
  if (target === "native") return input => {
    const { stdout, stderr, status } = spawnSync(path, [], {
      input, timeout: 15000, env: { ...process.env, K_TRACE_FACTOR: "1" }
    });
    assert.ok([0, 1, 2].includes(status), stderr.toString());
    const match = /K_FACTOR input_rules=(\d+) output_rules=(\d+) handles=(\d+)/.exec(stderr);
    if (!status) assert.ok(match, "missing grammar execution trace");
    return { status, output: stdout, counts: match?.slice(1).map(Number),
      precompiled: /precompiled=1/.test(stderr) };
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

function fixture(source, samples, invalid = [], options) {
  const reference = compileFactor(factorize(hydrateObject(compileObject(source))));
  const expected = samples.map(([input]) => reference.execute(input));
  return { source, samples, invalid, options, expected };
}

async function check(engine, target, { source, samples, invalid, options, expected }) {
  const run = await build(engine, target, source, options);
  for (const bad of invalid) assert.equal(run(bad).status, 2);
  for (const [index, [input, expectedHandles, precompiled = false]] of samples.entries()) {
    const want = expected[index];
    const result = run(input);
    const { status, output, counts } = result;
    if (target === "native") assert.equal(result.precompiled, precompiled, source);
    assert.equal(status, want.status === "OK" ? 0 : 1, source);
    if (status) continue;
    assert.deepEqual(output, want.wire, source);
    assert.ok(counts[0] && counts[1]);
    assert.equal(counts[2], expectedHandles);
  }
}

// Observe the actual split table without adding exports to production modules.
async function checkSplitCache() {
  const plan = factorize(hydrateObject(compileObject("()")));
  const code = generateExecutableC("uvm", plan, { target: "wasm" }) + `
    uint32_t test_epoch(void) { return G_RT.split_epoch; }
    uint32_t test_stale(void) { return G_RT.split_cache[0].epoch; }
    void test_wrap(void) {
      G_RT.split_cache[0].epoch = 1;
      G_RT.split_epoch = UINT32_MAX;
    }
  `;
  const exports = ["k_prepare", "k_run", "k_output", "k_output_size",
    "test_epoch", "test_stale", "test_wrap"];
  const wasm = await compileWithBundledToolchain(code,
    ["--no-entry", "--export-memory", ...exports.map(name => "--export=" + name)], "-O2");
  const { execute, exports: x } = await instantiateExecutableWasm(wasm);
  const same = input => assert.deepEqual(execute(input), { status: "OK", wire: input });
  same(wire(unit));
  assert.equal(x.test_epoch(), 1);
  assert.throws(() => execute(Buffer.alloc(0)), TypeError);
  same(wire(product({ left: tag("a"), right: tag("b") })));
  assert.equal(x.test_epoch(), 2, "retain the cache epoch across frame resets");
  x.test_wrap();
  same(wire(unit));
  assert.equal(x.test_epoch(), 1);
  assert.equal(x.test_stale(), 0, "clear stale entries before reusing epoch one");
}

function executableFixtures() {
  const fixtures = [];
  const addFixture = (...args) => fixtures.push(fixture(...args));
  const bit = "<{} a, {} b>";
  const closed = wire(tag("b"), bit);
  addFixture("?" + bit + " ()", [
    [closed, 0, true], [wire(tag("b"), "<{} b, ...>"), 0],
    [wire(tag("a"), bit), 0, true]
  ], [wire(unit), Buffer.alloc(0), closed.subarray(0, -1), Buffer.concat([closed, Buffer.alloc(1)])]);
  const fixed = JSON.stringify(patternFromFilter("?" + bit));
  addFixture("?" + bit + " /a", [[closed, 0, true], [wire(tag("a"), bit), 0, true]],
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
  addFixture("()", [[alias, 1], [canonical, 1]], [closed],
    ["--input-pattern", JSON.stringify(recursiveAlias())]);
  addFixture("()", [
    [alias, 1],
    [wire(unit), 1], [wire(tag("λ")), 1], [wire(unicode), 1],
    [wire(tag("a"), "<{} a, {X x, ...} b, ...>"), 1],
    [wire(deep, "<{} end, N next> = N"), 1], [wire(unit), 1]
  ], [
    frame([["any", []]]), frame([["closed-product", [["loop", 0]]]]),
    frame([["closed-union", [["loop", 0]]]]), frame([["open-product", [["loop", 0]]]])
  ]);
  const f = presenceFixtures();
  addFixture("?{X x, ...} {() left, () right}", [
    [f.openPresent, 2], [f.present, 2], [wire(unicode), 2]
  ], [f.openEmpty, f.closedMissing, f.missing]);
  const list = "<{<{} a, {} b> car, L cdr} cons, {} nil> = L";
  const nil = tag("nil");
  const cons = (car, cdr) => tag("cons", product({ car, cdr }));
  const recursive = wire(cons(tag("a"), cons(tag("b"), nil)), list);
  addFixture("?" + list + " ()", [
    [recursive, 0, true], [wire(nil, list), 0, true], [recursive, 0, true]
  ], [recursive.subarray(0, -1), Buffer.concat([recursive, Buffer.alloc(1)])]);
  const tri = patternFromFilter("?<{} a, {} b, {} c>");
  addFixture("?<{} a, {} b, {} c> ()", [
    [frame(tri, 2, 2), 0, true], [frame(tri, 0, 2), 0, true]
  ], [frame(tri, 3, 2)]);
  addFixture("list[X] = <{X car, L cdr} cons, {} nil> = L; ?list[X] /cons .car",
    [[wire(nil, list), 0], [wire(cons(tag("b"), cons(tag("a"), nil)), list), 2]]);
  return fixtures;
}

const tasks = [checkSplitCache];
const workers = [];
async function worker() {
  while (tasks.length) {
    const task = tasks.shift();
    await task();
  }
}

try {
  const fixtures = executableFixtures();
  // Start the slower Wasm builds first. Keep temporary files private to each
  // build so even identical source with different input guards stays isolated.
  for (const target of ["wasm", "native"]) for (const engine of ["ktvm", "uvm"]) {
    let remaining = fixtures.length;
    for (const entry of fixtures) tasks.push(async () => {
      await check(engine, target, entry);
      if (--remaining === 0) console.log(engine, target, "factored executable passed");
    });
  }
  const limit = Math.min(8, availableParallelism());
  for (let i = 0; i < limit; i++) workers.push(worker());
  await Promise.all(workers);
} finally {
  // On failure stop dispatching work and let active compilers finish before cleanup.
  tasks.length = 0;
  await Promise.allSettled(workers);
  rmSync(dir, { recursive: true, force: true });
}
