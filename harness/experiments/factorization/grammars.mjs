// Isolate a previously generated grammar on identical packed inputs.
// Include the native bridge and a counting handler in every timed run.
import assert from "node:assert/strict";
import { compileFactor, factorize, runSimple } from "../../../factorization/index.mjs";
import { compileNativeGrammars } from "../../../factorization/native.mjs";
import { splitWireHeaderOnly } from "../../../ktvm/wire.mjs";
import { library, workloads } from "./workloads.mjs";

const reverse = process.argv.includes("--reverse");
const cases = [];
for (const [name, group] of Object.entries(workloads)) {
  const program = compileFactor(factorize(library, name));
  for (const [id, make] of Object.entries(group)) {
    const wire = make();
    const prepared = program.prepare(wire);
    const closed = program.run(prepared.wire, { quota: { maxSteps: 100000 } });
    function add(side, bytes) {
      const { headerBitLen: start } = splitWireHeaderOnly(bytes);
      cases.push({ key: [name, id, side].join("/"), grammar: prepared.grammars[side], bytes, start });
    }
    add("input", wire);
    assert.equal(closed.status, id === "bit-32-miss" ? "FAILED" : "OK");
    if (closed.status === "OK") add("output", closed.wire);
  }
}

const before = performance.now();
const native = compileNativeGrammars(cases.map(c => c.grammar));
console.error("Combined compilation and loading (ms)", (performance.now() - before).toFixed(1));

function trace({ grammar, bytes, start }, run) {
  const actions = [];
  const end = run(grammar, bytes, start, a => actions.push(a));
  return { end, actions };
}

function timer({ grammar, bytes, start }, run, actions, batch) {
  let count = 0;
  function visit() { count++; }
  return () => {
    count = 0;
    const t = performance.now();
    for (let i = 0; i < batch; i++) run(grammar, bytes, start, visit);
    const us = (performance.now() - t) * 1000 / batch;
    assert.equal(count, batch * actions);
    return us;
  };
}

function median(times) {
  return times.slice().sort((a, b) => a - b)[Math.floor(times.length / 2)];
}

console.log("case\tactions\tbatch\tjs_us\tnative_us\tnative/js");
const ratios = [];
if (reverse) cases.reverse();
for (const c of cases) {
  const expected = trace(c, runSimple);
  assert.deepEqual(trace(c, native), expected, c.key);
  const n = expected.actions.length;
  const batch = Math.max(30, Math.min(1000, Math.floor(30000 / (n + 1))));
  const timers = [runSimple, native].map(run => timer(c, run, n, batch));
  const times = [[], []];
  for (let i = 0; i < 29; i++) {
    const first = (i + Number(reverse)) % 2;
    for (const index of [first, 1 - first]) {
      const time = timers[index]();
      if (i >= 8) times[index].push(time);
    }
  }
  const [js, cc] = times.map(median);
  ratios.push(cc / js);
  console.log([c.key, n, batch, js.toFixed(3), cc.toFixed(3), (cc / js).toFixed(3)].join("\t"));
}
console.error("Median native/JS", median(ratios).toFixed(3),
  "native faster in", ratios.filter(x => x < 1).length, "of", ratios.length, "cases");
