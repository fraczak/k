import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import { parseArgs } from "node:util";
import { objectToFunction } from "../../../object.mjs";
import { decodeWire, encodeToWire } from "../../../codecs/runtime/prefix-codec.mjs";
import { splitEnvelopedWire } from "../../../ktvm/wire.mjs";
import {
  compileFactor, compileKVMFactor, compileKVMWasmFactor, compileUVMFactor, factorize, interpretFactor
} from "../../../factorization/index.mjs";
import { library, workloads } from "./workloads.mjs";

const { values } = parseArgs({ options: {
  workload: { type: "string" }, warmup: { type: "string", default: "5" },
  samples: { type: "string", default: "9" }, batch: { type: "string", default: "6" }
} });
function count(key, min) {
  const n = Number(values[key]);
  assert.ok(Number.isSafeInteger(n) && n >= min, "Invalid --" + key);
  return n;
}
const warmup = count("warmup", 0);
const samples = count("samples", 1);
const batch = count("batch", 1);
const names = values.workload === undefined ? Object.keys(workloads) : [values.workload];
assert.ok(names.every(name => Object.hasOwn(workloads, name)), "Choose from " + Object.keys(workloads).join(", "));

const now = process.hrtime.bigint;
const sha = data => createHash("sha256").update(data).digest("hex");
function environment() {
  const root = new URL("../../../", import.meta.url);
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const version = pkg => JSON.parse(readFileSync(new URL(import.meta.resolve(pkg + "/package.json")), "utf8")).version;
  // A checkout can contain uncommitted compiler work. Fingerprint the code,
  // including the harness and fixtures, independently of this report.
  // The index still lists tracked sources deleted in the working tree.
  const files = git("ls-files", "-co", "--exclude-standard", "--", "*.mjs", "*.k", "*.wat", "*.h", "*.jison")
    .split("\n").filter(path => existsSync(new URL(path, root))).sort();
  const digest = createHash("sha256");
  for (const path of files) digest.update(path).update("\0").update(sha(readFileSync(new URL(path, root))));
  return {
    revision: git("rev-parse", "HEAD"), dirty: Boolean(git("status", "--porcelain")),
    sourceSha256: digest.digest("hex"), node: process.version, v8: process.versions.v8,
    system: [os.platform(), os.release(), os.arch()], cpu: os.cpus()[0].model, logicalCpus: os.cpus().length,
    wabt: version("wabt"), browsercc: version("browsercc")
  };
}

function frame(wire) {
  if (wire === null) return null;
  const { payloadDeque } = splitEnvelopedWire(wire);
  try {
    return { bytes: wire.length, payloadBits: payloadDeque.length, sha256: sha(wire) };
  } finally {
    payloadDeque.release();
  }
}

const compilers = {
  kir: plan => interpretFactor(plan, { depth: 128 }),
  ktvm: compileFactor,
  kvm: compileKVMFactor,
  kvmWasm: compileKVMWasmFactor,
  uvmWasm: compileUVMFactor
};

async function build(name) {
  const start = now();
  const plan = factorize(library, name);
  const setupNs = { factorize: Number(now() - start) };
  const engines = {};
  const wasmBytes = {};
  for (const [key, compile] of Object.entries(compilers)) {
    const t = now();
    const engine = await compile(plan);
    setupNs[key] = Number(now() - t);
    engines[key] = engine;
    if (engine.wasm) wasmBytes[key] = engine.wasm.length;
  }
  const interpret = objectToFunction({ ...library, main: library.relAlias[name] });
  function source(wire) {
    const y = interpret(decodeWire(wire, { eager: true }).value);
    if (y === undefined) return { status: "FAILED", wire: null };
    return { status: "OK", wire: encodeToWire(y, y.pattern) };
  }
  return { engines, source, setupNs, wasmBytes, instances: plan.instances.length };
}

function measure(cases) {
  const results = new Array(batch);
  // Rotate both cases and phases. In particular, two layouts can produce
  // identical closed frames and must warm the same instance together.
  for (let round = 0; round < warmup + samples; round++) {
    for (let i = 0; i < cases.length; i++) {
      const phases = cases[(round + i) % cases.length];
      for (let j = 0; j < phases.length; j++) {
        const { invoke, expected, times, label } = phases[(round + j) % phases.length];
        const t = now();
        for (let k = 0; k < batch; k++) results[k] = invoke();
        const elapsed = Number(now() - t);
        if (round >= warmup) times.push(elapsed / batch);
        for (const result of results) assert.deepEqual(result, expected, label);
      }
    }
  }
}

function setupCase(name, input, engines, source) {
  const { kir } = engines;
  const expected = source(input);
  const prepared = kir.prepare(input);
  const closed = kir.run(prepared.wire);
  assert.equal(closed.status, expected.status);
  const tasks = {
    source: [() => source(input), expected],
    bind: [() => kir.bind(prepared.binding.input), prepared.binding],
    prepare: [() => kir.prepare(input), prepared]
  };
  if (closed.status === "OK") tasks.restore = [() => kir.restore(prepared, closed.wire), expected.wire];
  for (const [key, engine] of Object.entries(engines)) {
    tasks[key + ".run"] = [() => engine.run(prepared.wire), closed];
    tasks[key + ".execute"] = [() => engine.execute(input), expected];
  }
  const spans = prepared.entries.reduce((n, entry) => n + (entry.fields?.size ?? 1), 0);
  const nsPerCall = {};
  const phases = Object.entries(tasks).map(([key, [invoke, expected]]) => {
    const label = name + " " + key;
    assert.deepEqual(invoke(), expected, label);
    const times = [];
    nsPerCall[key] = times;
    return { label, invoke, expected, times };
  });
  const record = {
    status: expected.status, handles: prepared.entries.length, spans,
    input: frame(input), prepared: frame(prepared.wire), closed: frame(closed.wire), output: frame(expected.wire), nsPerCall
  };
  return { phases, record };
}

const report = {
  environment: environment(), settings: { warmup, samples, batch, ktvmOptimizer: false, uvmPeepholes: false,
    uvmUnbox: false, clang: "-O0" }, programs: {}
};
const cases = [];
for (const name of names) {
  const { engines, source, ...program } = await build(name);
  program.cases = {};
  for (const [label, makeInput] of Object.entries(workloads[name])) {
    console.error(name + "/" + label);
    const { phases, record } = setupCase(name + "/" + label, makeInput(), engines, source);
    program.cases[label] = record;
    cases.push(phases);
  }
  report.programs[name] = program;
}
measure(cases);
console.log(JSON.stringify(report, null, 2));
