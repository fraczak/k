import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import codes from "../../codes.mjs";
import { compileKIRToKTVM, optimizeKTVM, validateModule, compileKTVMToWasm, instantiateKTVMWasm,
  compileKTVMToC, compileCToExecutable, encodeValueToEnvelopedWire, schemasEquivalent } from "../../ktvm/index.mjs";
import { parseTraceLine } from "../trace.mjs";
import { makeWorkloads } from "./workloads.mjs";
import { profileNetwork } from "./profile-network.mjs";

const { values } = parseArgs({ options: {
  samples: { type: "string", default: "9" }, warmup: { type: "string", default: "3" },
  batch: { type: "string", default: "4" }, workload: { type: "string" }, help: { type: "boolean" }
} });
if (values.help) {
  console.log("node harness/experiments/bottlenecks.mjs [--workload add|multiply|identity|reverse|json]\n" +
    "  [--samples 9] [--warmup 3] [--batch 4] > results.json\nRequires Node.js 22+ and Clang.");
  process.exit(0);
}
function count(name, minimum) {
  const value = Number(values[name]);
  assert.ok(Number.isSafeInteger(value) && value >= minimum, "Invalid --" + name);
  return value;
}
const samples = count("samples", 1);
const warmup = count("warmup", 1);
const batch = count("batch", 1);
const rounds = warmup + samples;
const settings = {
  default: {}, "4KiB": { budgetBytes: 4096 }, noTables: { tables: false },
  unfused: { fuse: false, tables: false }, noUnfold: { unfold: false }
};

function runFile(exe, args, data, temp, trace = false) {
  const file = path.join(temp, "stdin");
  writeFileSync(file, data);
  const fd = openSync(file, "r");
  try {
    const run = spawnSync(exe, args, { stdio: [fd, "pipe", "pipe"],
      env: { ...process.env, K_TRACE: trace ? "1" : "0" }, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
    if (run.error) throw run.error;
    return run;
  } finally {
    closeSync(fd);
  }
}

function frame(wire) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(wire.length);
  return Buffer.concat([length, wire]);
}

function batchMeans(times) {
  assert.equal(times.length, rounds * batch);
  const means = [];
  for (let i = warmup * batch; i < times.length; i += batch) {
    means.push(times.slice(i, i + batch).reduce((a, b) => a + b, 0) / batch);
  }
  return means;
}

function nativeSamples(exe, input, expected, temp) {
  const copies = rounds * batch;
  const requests = Buffer.concat(Array(copies).fill(frame(input)));
  const run = runFile(exe, ["--server"], requests, temp, true);
  assert.equal(run.status, 0, run.stderr.toString());
  assert.deepEqual(run.stdout, Buffer.concat(Array(copies).fill(frame(expected))));
  const traces = run.stderr.toString().trim().split("\n").map(parseTraceLine).filter(Boolean);
  assert.equal(traces.length, copies);
  const phases = {};
  for (const key of ["decodeNs", "evalNs", "encodeNs"]) {
    const times = traces.map(t => t[key]);
    assert.ok(times.every(t => Number.isFinite(t) && t >= 0), key);
    phases[key] = batchMeans(times);
  }
  return phases;
}

async function build(network, name, workload, temp) {
  const fresh = structuredClone(network);
  const t0 = performance.now();
  const { module, stats } = optimizeKTVM(fresh, { ...settings[name], validate: false });
  const t1 = performance.now();
  validateModule(module);
  const validated = performance.now();
  const artifact = await compileKTVMToWasm(module, { validate: false });
  const wasm = await instantiateKTVMWasm(artifact);
  const t2 = performance.now();
  const { cSource } = compileKTVMToC(module, { validate: false, acceptedInputPlists: [workload.schema] });
  const emitted = performance.now();
  const exe = path.join(temp, name);
  compileCToExecutable(cSource, exe, { clangOpt: "-O3" });
  const t3 = performance.now();
  let o1;
  let clangO1Ms;
  if (workload.name === "json" && name === "default") {
    o1 = exe + "-O1";
    compileCToExecutable(cSource, o1, { clangOpt: "-O1" });
    clangO1Ms = performance.now() - t3;
  }
  return { name, module, wasm, exe, o1, build: {
    optimizeMs: t1 - t0, validateMs: validated - t1, wasmBuildAndInstantiateMs: t2 - validated,
    emitCMs: emitted - t2, clangO3Ms: t3 - emitted, clangO1Ms,
    procedures: module.procs.length, kernels: module.kernels.length, tableBytes: stats.tables?.totalTableBytes ?? 0,
    unfoldedCalls: stats.unfold?.unfoldedCalls ?? 0, wasmBytes: artifact.wasmBytes.length
  } };
}

function wasmSamples(variants, input, expected) {
  const result = {};
  for (const v of variants) {
    const check = v.wasm.executeWire(input);
    assert.equal(check.status, "OK");
    assert.deepEqual(Buffer.from(check.wire), expected);
    result[v.name] = { wasmNs: [], counters: check.telemetry };
  }
  for (let r = 0; r < rounds; r++) {
    for (let j = 0; j < variants.length; j++) {
      const v = variants[(r + j) % variants.length];
      const outputs = [];
      const start = performance.now();
      for (let i = 0; i < batch; i++) outputs.push(v.wasm.executeWire(input));
      const ns = (performance.now() - start) * 1e6 / batch;
      for (const out of outputs) {
        assert.equal(out.status, "OK");
        assert.deepEqual(Buffer.from(out.wire), expected);
      }
      if (r >= warmup) result[v.name].wasmNs.push(ns);
    }
  }
  return result;
}

async function measure(w, temp) {
  console.error("Measuring", w.name);
  codes.load(w.lib.codes);
  const t0 = performance.now();
  const network = compileKIRToKTVM(w.lib, w.entry, w.schema, { useCache: false });
  const lowerMs = performance.now() - t0;
  assert.ok(schemasEquivalent(network.outputPlist, 0, w.outputSchema, 0), w.entry + " output schema");
  const variants = [];
  for (const name of w.variants) variants.push(await build(network.module, name, w, temp));
  if (w.failure) {
    const invalid = encodeValueToEnvelopedWire(w.failure, network.inputPlist);
    for (const v of variants) {
      assert.equal(v.wasm.executeWire(invalid).status, "FAILED");
      for (const exe of [v.exe, v.o1].filter(Boolean)) {
        const run = runFile(exe, [], invalid, temp);
        assert.equal(run.status, 1);
        assert.match(run.stderr.toString(), /KTVM_ERROR code=-1\b/);
        assert.equal(run.stdout.length, 0);
      }
    }
  }
  const cases = [];
  for (const c of w.cases) {
    const input = encodeValueToEnvelopedWire(c.input, network.inputPlist);
    const expected = Buffer.from(encodeValueToEnvelopedWire(c.expected, network.outputPlist));
    const profile = profileNetwork(variants[0].module, input, expected);
    const timings = wasmSamples(variants, input, expected);
    for (const v of variants) {
      timings[v.name].native = nativeSamples(v.exe, input, expected, temp);
      if (v.o1) timings[v.name].nativeO1 = nativeSamples(v.o1, input, expected, temp);
    }
    cases.push({ size: c.size, inputBytes: input.length, outputBytes: expected.length, profile, timings });
  }
  return { name: w.name, entry: w.entry, lowerMs, builds: Object.fromEntries(variants.map(v => [v.name, v.build])), cases };
}

const temp = mkdtempSync(path.join(os.tmpdir(), "ktvm-bottlenecks-"));
try {
  const workloads = makeWorkloads().filter(w => !values.workload || w.name === values.workload);
  assert.ok(workloads.length, "Unknown workload " + values.workload);
  const command = (program, args) => execFileSync(program, args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  }).trim();
  const git = (...args) => command("git", args);
  const report = { environment: { date: new Date().toISOString(), revision: git("rev-parse", "HEAD"),
    ktvmTree: git("rev-parse", "HEAD:ktvm"), node: process.version, v8: process.versions.v8,
    clang: command("clang", ["--version"]).split("\n")[0],
    os: os.type() + " " + os.release(), arch: os.arch(), cpu: os.cpus()[0]?.model,
    cpusAvailable: os.availableParallelism() }, samples, warmup, batch, workloads: [] };
  for (const w of workloads) report.workloads.push(await measure(w, temp));
  console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
