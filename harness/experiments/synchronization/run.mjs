// Run from a source checkout with node harness/experiments/synchronization/run.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import k from "../../../index.mjs";
import { Value } from "../../../Value.mjs";
import { compileLibrary, loadLibrary } from "../../../object.mjs";
import { relationPatternPropertyList } from "../../../kir.mjs";
import {
  BitDeque, KTVMRuntime, compileObjectToKTVM, executeKTVM, parseModule, validateModule
} from "../../../ktvm/index.mjs";
import { compileUVMLiveWasm, instantiateUVMLiveWasm } from "../../../uvm/index.mjs";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const unit = Value.product({});
const tag = name => Value.variant(name, unit);

// Observe the reference scheduler without adding a foreign opcode or changing its choices.
const order = parseModule(read("order.ktvm"));
validateModule(order);
// The same unit tape cannot be spent twice. Explicit tee copies the signal.
assert.throws(() => validateModule(parseModule(`
  ktvm 0.1 mono entry @duplicate;
  proc @duplicate(%in: unit) -> (%x: unit, %y: unit) {
    splice %in -> %x;
    splice %in -> %y;
  }
`)), /must be consumed exactly once/);

class Trace extends KTVMRuntime {
  started = [];
  _stepSpawn(node) {
    const result = super._stepSpawn(node);
    if (node.target === "@check" && node.retired) this.started.push(node.inputs[0].name);
    return result;
  }
}

function runTapes(entry, bits, expected) {
  const vm = new Trace(order, { quota: { maxSteps: 1000 } });
  const inputs = Array.from(bits, (bit, i) => {
    const tape = new BitDeque(1000 + i, { name: "xyzw"[i] });
    tape.pushBits(Number(bit), 1); // bad = 0, ok = 1
    tape.close();
    return tape;
  });
  const result = vm.run(entry, inputs);
  assert.equal(result.status, bits.includes("0") ? "FAILED" : "OK");
  for (const output of result.outputDeques) {
    assert.ok(output.isClosed && output.length === 0);
    output.release();
  }
  assert.deepEqual(vm.started, expected, entry + " " + bits + " " + vm.started);
}

runTapes("@settle", "01", ["x", "y"]);
runTapes("@sequence", "01", ["x"]);
runTapes("@sequence", "10", ["x", "y"]);
runTapes("@sequence", "11", ["x", "y"]);
runTapes("@diamond", "1111", ["x", "y", "z", "w"]);
runTapes("@diamond", "0111", ["x"]);
runTapes("@diamond", "1011", ["x", "y"]);
runTapes("@diamond", "1101", ["x", "y", "z"]);
console.log("Unit tapes: after settles on failure, gates suppress dependent expansion on failure.");

function colorsOf(rest) {
  let colors = "";
  while (rest.tag === "cons") {
    colors += rest.value.product.car.tag;
    rest = rest.value.product.cdr;
  }
  assert.equal(rest.tag, "nil");
  return colors;
}

// Evaluate the same environment once for both dispatch orders.
const environment = k.run(read("environment.k"), unit).product;
const jobsFor = (...fields) => fields.map(field => {
  const { requires, produces } = environment[field].product;
  return [field, colorsOf(requires), colorsOf(produces)];
});

// A single pure K step chooses an eligible request from an ordered queue.
const source = read("arbiter.k");
const reference = k.compile(source + "\nchoose");
const library = loadLibrary(compileLibrary(source));
const name = library.relAlias.choose;
const pattern = relationPatternPropertyList(library.rels[name], 0);
const compiled = compileObjectToKTVM(library, name, pattern);
const list = xs => xs.reduceRight((cdr, car) =>
  Value.variant("cons", Value.product({ car, cdr })), tag("nil"));
const bag = colors => list(Array.from(colors, tag));

function decision(value) {
  if (!value) return null;
  let index = 0;
  while (value.tag === "skip") {
    index++;
    value = value.value;
  }
  assert.equal(value.tag, "grant");
  return { index, pool: colorsOf(value.value) };
}

function choose(pool, waiting) {
  const input = Value.product({ pool: bag(pool), waiting: list(waiting.map(bag)) });
  const result = executeKTVM(compiled.module, [input], {
    entry: compiled.entry, validate: false, quota: { maxSteps: 100000 }
  });
  const expected = decision(reference(input));
  assert.equal(result.status, expected ? "OK" : "FAILED");
  const grant = decision(result.value);
  for (const output of result.outputDeques || []) output.release();
  assert.deepEqual(grant, expected, JSON.stringify({ pool, waiting }));
  return grant;
}

// Independent finite oracle. A failed candidate must leave no partial claim.
function oracle(pool, waiting) {
  for (const [index, need] of waiting.entries()) {
    let rest = pool;
    for (const color of need) rest = rest.replace(color, "");
    if (pool.length - rest.length === need.length) return { index, pool: rest };
  }
  return null;
}
const bags = ["", "a", "b", "aa", "ab", "ba", "bb"];
let cases = 0;
for (const pool of bags) {
  for (const x of bags) {
    for (const y of bags) {
      assert.deepEqual(choose(pool, [x, y]), oracle(pool, [x, y]), JSON.stringify({ pool, x, y }));
      cases++;
    }
  }
}
console.log("Arbitration: " + cases + " K / kTVM / independent oracle comparisons passed.");

// A real suspended Wasm import is the observable start of a call.
// The host controls when it finishes, so no result depends on wall-clock timing.
const layout = [["closed-product", []]];
const slot = name => ({ id: "sync.example/" + name + "@1", input: layout, output: layout, maySuspend: true });
const binding = (descriptor, onStart) => ({
  ...descriptor, abiVersion: 1,
  invoke(input) {
    onStart(input);
    return { status: "WAIT" };
  }
});
const success = { status: "OK", value: unit };

// Counterexample to putting a blocking guard inside each callback in one instance.
const imports = { f1: slot("f1"), f2: slot("f2") };
const product = await compileUVMLiveWasm("{ f2 second, f1 first }", layout, { imports });
const calls = [];
const single = await instantiateUVMLiveWasm(product.wasmBytes, {
  bindings: Object.entries(imports).map(([id, descriptor]) => binding(descriptor, () => calls.push(id)))
});
try {
  let result = single.execute(unit);
  assert.equal(result.status, "WAIT");
  assert.deepEqual(calls, ["f2"]);
  // If f2 waited for f1 here, the continuation containing f1 could not run.
  result = single.resume(result.ticket, success);
  assert.equal(result.status, "WAIT");
  assert.deepEqual(calls, ["f2", "f1"]);
  assert.equal(single.resume(result.ticket, success).status, "OK");
  console.log("One uVM product: f2 suspended the request. f1 started only after f2 resumed.");
} finally {
  single.close();
}

const bit = [["closed-union", [["0", 1], ["1", 1]]], ["closed-product", []]];
const work = { ...slot("work"), input: bit, output: bit };
const { wasmBytes } = await compileUVMLiveWasm("work", bit, { imports: { work } });

// Each job is [name, requires, produces]. The host owns one current pool.
// Commit the entire grant before calling out. Each running job holds a
// different instance, so any suspended job can complete independently.
async function schedule(label, pool, jobs, expected, finalPool, { fail, release = "", blocked = [] } = {}) {
  const waiting = jobs.slice();
  const active = new Map();
  const trace = [];
  const runners = new Map();
  try {
    for (const [id] of jobs) {
      runners.set(id, await instantiateUVMLiveWasm(wasmBytes, {
        bindings: [binding(work, input => {
          assert.equal(input.tag, "0");
          trace.push("+" + id);
        })]
      }));
    }
    while (waiting.length || active.size) {
      const grant = waiting.length && choose(pool, waiting.map(job => job[1]));
      if (grant) {
        pool = grant.pool;
        const [[id, , produces]] = waiting.splice(grant.index, 1);
        const pending = runners.get(id).execute(tag("0"));
        assert.equal(pending.status, "WAIT");
        active.set(id, { ticket: pending.ticket, produces });
        continue;
      }
      if (!active.size) break; // No external producer in this closed experiment.
      // Complete the latest start first to exercise out-of-order completion.
      const id = [...active.keys()].at(-1);
      const { ticket, produces } = active.get(id);
      const outcome = id === fail ? { status: "FAILED" } : { status: "OK", value: tag("1") };
      const result = runners.get(id).resume(ticket, outcome);
      active.delete(id);
      assert.equal(result.status, outcome.status);
      if (result.status === "OK") assert.equal(result.value.tag, "1");
      trace.push((id === fail ? "!" : "-") + id);
      pool += result.status === "OK" ? produces : release;
    }
    assert.equal(trace.join(" "), expected, label + " " + trace.join(" "));
    assert.deepEqual(waiting.map(job => job[0]), blocked, label);
    assert.equal(pool.split("").sort().join(""), finalPool, label);
    console.log(label + ": " + (trace.join(" ") || "no starts") + (blocked.length ? " blocked=" + blocked.join(",") : ""));
  } finally {
    for (const [id, { ticket }] of active) runners.get(id).cancel(ticket);
    for (const runner of runners.values()) runner.close();
  }
}

const independent = jobsFor("second", "first", "third");
await schedule("first offered before third", "", independent,
  "+first +third -third -first +second -second", "");
await schedule("third offered before first", "", jobsFor("second", "third", "first"),
  "+third +first -first +second -second -third", "");

const sequence = [["2", "a", ""], ["1", "", "a"]];
await schedule("sequence", "", sequence, "+1 -1 +2 -2", "");
await schedule("failed producer", "", sequence, "+1 !1", "", { fail: "1", blocked: ["2"] });
const diamond = [["4", "bb", ""], ["2", "a", "b"], ["3", "a", "b"], ["1", "", "aa"]];
await schedule("fork/join", "", diamond, "+1 -1 +2 +3 -3 -2 +4 -4", "");
const shared = [["X", "a", "a"], ["Y", "a", "a"], ["Z", "a", "a"]];
const opposite = [["X", "ab", "ab"], ["Y", "ba", "ba"]];
await schedule("mutex", "a", shared, "+X -X +Y -Y +Z -Z", "a");
await schedule("release on failure", "a", shared, "+X !X +Y -Y +Z -Z", "a", { fail: "X", release: "a" });
await schedule("two slots", "aa", shared, "+X +Y -Y +Z -Z -X", "aa");
await schedule("opposite requests", "ab", opposite, "+X -X +Y -Y", "ab");
await schedule("no partial hold", "a", [["X", "ab", ""], ["Y", "a", "ab"]],
  "+Y -Y +X -X", "");
await schedule("cyclic wait", "", [["X", "a", "b"], ["Y", "b", "a"]],
  "", "", { blocked: ["X", "Y"] });

// Vary queue priority and completion order. At each state, try every
// waiting job as the next candidate and every active job as the next
// completion. Count maximal traces, including those that get stuck.
function explore(pool, waiting, active = []) {
  if (!waiting.length && !active.length) return { complete: 1, stuck: 0 };
  const successors = [];
  const except = (jobs, job) => jobs.filter(other => other !== job);
  for (const job of waiting) {
    const grant = choose(pool, [job[1]]);
    if (grant) successors.push(explore(grant.pool, except(waiting, job), [...active, job]));
  }
  for (const job of active) {
    successors.push(explore(pool + job[2], waiting, except(active, job)));
  }
  if (!successors.length) return { complete: 0, stuck: 1 };
  return successors.reduce((sum, next) => ({
    complete: sum.complete + next.complete, stuck: sum.stuck + next.stuck
  }));
}

for (const [label, pool, jobs, complete, stuck] of [
  ["sequence", "", sequence, 1, 0],
  ["independent third branch", "", independent, 15, 0],
  ["diamond", "", diamond, 6, 0],
  ["mutex", "a", shared, 6, 0],
  ["two slots", "aa", shared, 54, 0],
  ["three slots", "aaa", shared, 90, 0],
  ["opposite requests", "ab", opposite, 2, 0],
  ["consume vs borrow", "a", [["X", "a", ""], ["Y", "a", "a"]], 1, 1]
]) {
  assert.deepEqual(explore(pool, jobs), { complete, stuck }, label);
  console.log(label + " traces: complete=" + complete + " stuck=" + stuck);
}
