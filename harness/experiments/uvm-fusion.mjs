// Run with node harness/experiments/uvm-fusion.mjs to reproduce the
// adder comparison and check the keep_sum listing from the uVM paper.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Value } from "../../Value.mjs";
import { encodeToWire } from "../../codecs/runtime/prefix-codec.mjs";
import codes from "../../codes.mjs";
import { relationPatternPropertyList } from "../../kir.mjs";
import { compileLibrary, loadLibrary } from "../../object.mjs";
import { useSpecsFor } from "../../tests/helpers/cli.mjs";
import { compileUVMTarget } from "../../uvm/index.mjs";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const core = loadLibrary(compileLibrary(read("core.k"), { source: "core.k" }));
const source = "ktvm/fixtures/integer-streaming.k";

function fixture(relation, input, output, extra = "") {
  const lib = loadLibrary(compileLibrary(read(source) + "\n" + extra, {
    source, libraries: [core], use: useSpecsFor(source)
  }));
  codes.load(lib.codes);
  const rel = lib.rels[lib.relAlias[relation]];
  const schema = relationPatternPropertyList(rel, 0);
  const wire = encodeToWire(input, schema);
  const expected = encodeToWire(output, relationPatternPropertyList(rel, 1));
  return {
    compile: (target, options) => compileUVMTarget(lib, schema, { target, relation, ...options }),
    wire,
    check({ status, wire, stats }) {
      assert.equal(status, "OK");
      assert.ok(expected.equals(wire), relation + " returned a different frame");
      assert.equal(stats.liveRcObjects, 0);
    }
  };
}

function bits(n) {
  let result = Value.variant("_", Value.product({}));
  for (const digit of n.toString(2)) result = Value.variant(digit, result);
  return result;
}

const high = 1n << 65535n;
const x = high + (high - 1n) / 3n;
const y = high + (high - 1n) / 5n;
const pair = Value.product({ x: bits(x), y: bits(y) });
const sum = bits(x + y);
const add = fixture("lsb_add", pair, sum);
const settings = [
  { fuse: false, tables: false },
  { fuse: true, tables: false },
  { fuse: true, tables: true }
];
const warmups = 3;
const samples = 21;
for (const target of ["llvm", "wasm"]) {
  const runs = [];
  try {
    for (const options of settings) {
      runs.push({ options, vm: await add.compile(target, options), times: [] });
    }
    for (let round = 0; round < warmups + samples; round++) {
      for (let i = 0; i < runs.length; i++) {
        const run = runs[(round + i) % runs.length];
        const start = performance.now();
        const result = await run.vm.execute(add.wire);
        const elapsed = performance.now() - start;
        add.check(result);
        const { contPushes, kernelCalls } = result.stats;
        const events = { contPushes, kernelCalls };
        if (round === 0) run.events = events;
        else assert.deepEqual(events, run.events);
        if (round >= warmups) run.times.push(elapsed);
      }
    }
    for (const { options, times, events } of runs) {
      const medianMs = times.toSorted((a, b) => a - b)[Math.floor(samples / 2)];
      console.log(JSON.stringify({ target, ...options, ...events, medianMs, times }));
    }
  } finally {
    await Promise.all(runs.map(run => run.vm.close()));
  }
}

const listing = read("paper/uvm.tex").match(/\\begin\{verbatim\}\s*(keep_sum\s*=[\s\S]*?)\\end\{verbatim\}/);
assert.ok(listing, "Missing keep_sum listing");
const data = bits(1n << 4095n);
const keep = fixture("keep_sum", Value.product({ data, pair }), Value.product({ data, sum }), listing[1]);
for (const target of ["llvm", "wasm"]) {
  const vm = await keep.compile(target);
  try {
    const result = await vm.execute(keep.wire);
    keep.check(result);
    console.log(JSON.stringify({ target, relation: "keep_sum", ...result.stats }));
  } finally {
    await vm.close();
  }
}
