// perf-lanes.mjs
// The lanes (interpreters and backends) that the perf-*.mjs benchmarks time, and their report.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { decodeWire } from "@fraczak/k/backend-api.mjs";
import {
  PersistentExecutable,
  createLLVMRunner,
  formatTiming,
  parseNonNegativeIntEnv,
  runExecutable,
  runTimedIterations,
  runTimedIterationsAsync,
  shouldStrictFail
} from "../backends/llvm/tests/perf-support.mjs";
import { compileWasmArtifactFromObject } from "../backends/wasm/src/wasm.mjs";

export const BASELINE_LANES = [
  "Native JS (Envelope-Aware)",
  "Native JS (Envelope-Free)",
  "kVM Interpreter (Env-Free)"
];

/** The lanes to run, from the environment and from the options --llvm-only and --wasm-only in `args`. */
export function selectLanes(args = []) {
  const backends = process.env.BACKENDS
    ? process.env.BACKENDS.toLowerCase().split(",").map((name) => name.trim())
    : null;
  const isOnly = (name) => process.env[`${name.toUpperCase()}_ONLY`] === "1"
    || (backends?.length === 1 && backends[0] === name)
    || args.includes(`--${name}-only`);
  const llvmOnly = isOnly("llvm");
  const wasmOnly = !llvmOnly && isOnly("wasm");
  return {
    llvmOnly,
    runLLVM: backends ? backends.includes("llvm") : !wasmOnly,
    runWasm: backends ? backends.includes("wasm") : !llvmOnly,
    runBaselines: !process.env.BACKENDS_ONLY
      && (!backends || backends.includes("kvm") || backends.includes("js"))
      && !llvmOnly && !wasmOnly
  };
}

/** How the Wasm lane runs: in a persistent process, or in this one. */
export function wasmSettings(defaultWarmup) {
  const warmup = parseNonNegativeIntEnv("WASM_WARMUP_ITERATIONS", defaultWarmup);
  const persistent = process.env.WASM_PIPE !== "0"
    && process.env.WASM_IN_PROCESS !== "1"
    && !process.argv.includes("--wasm-in-process");
  return {
    warmup,
    persistent,
    reset: process.env.WASM_RESET !== "0",
    laneName: `WebAssembly (${persistent ? "persistent" : "in-process"})`
  };
}

function errorText(error) {
  return error.stack || error.message || String(error);
}

/** Compiles a prepared relation to a Wasm module and a script that runs it. Returns the path of the script. */
export async function compileWasmExecutable({ object, relHash }, cacheDir, name) {
  const wasmPath = path.join(cacheDir, `${name}.wasm`);
  const exePath = path.join(cacheDir, `${name}.exe`);
  fs.writeFileSync(wasmPath, await compileWasmArtifactFromObject(object, { entry: relHash }));
  const runBin = fileURLToPath(import.meta.resolve("../backends/wasm/bin/k-wasm-run.mjs"));
  fs.writeFileSync(exePath, `#!/bin/sh\nexec node "${runBin}" "${wasmPath}" "$@"\n`, { mode: 0o755 });
  return exePath;
}

export async function tryCompileWasm(relation, cacheDir, name) {
  try {
    return { status: "ok", exePath: await compileWasmExecutable(relation, cacheDir, name) };
  } catch (error) {
    return { status: "failed", error: errorText(error) };
  }
}

/** Runs relation `name` of an in-process module on a value in its arena, and hands the result to `use`. */
export function callInArena(wasmExports, name, input, { reset }, use = () => {}) {
  const mark = reset ? wasmExports.arena_mark() : 0;
  const [result, ok] = wasmExports[name](input);
  assert.ok(ok === 1, `Wasm function ${name} execution failed`);
  use(result);
  if (reset) wasmExports.arena_reset(mark);
}

/** Times the LLVM executables of `testSuite`; the messages name them `warmed`, and `running` when they are given. */
export async function timeLLVM(testSuite, iterations, warmup, warmed, running) {
  const runner = createLLVMRunner(testSuite);
  try {
    if (warmup > 0) {
      console.log(`==> Warming ${warmed} (${warmup} iterations)...`);
      await runner.run(warmup);
    }
    if (running) console.log(`==> Running ${running} (${iterations} iterations)...`);
    return await runner.run(iterations);
  } finally {
    runner.close();
  }
}

/** Times the Wasm lane; `runInProcess` runs all cases once when the lane has no process of its own. */
export async function timeWasm(testSuite, iterations, { warmup, persistent }, runInProcess, { quiet = false } = {}) {
  if (persistent && testSuite.some(({ wasm }) => wasm?.status !== "ok")) return null;

  const servers = new Map();
  const runPersistent = async () => {
    for (const { wasm: { exePath }, inputWire } of testSuite) {
      if (!servers.has(exePath)) servers.set(exePath, new PersistentExecutable(exePath));
      await servers.get(exePath).request(inputWire);
    }
  };
  const runOnce = persistent ? runPersistent : runInProcess;
  const runTimed = persistent ? runTimedIterationsAsync : runTimedIterations;
  try {
    if (warmup > 0) {
      console.log(`==> Warming WebAssembly (${warmup} iterations)...`);
      for (let i = 0; i < warmup; i++) await runOnce();
    }
    if (!quiet) console.log(`==> Running WebAssembly (${iterations} iterations)...`);
    return await runTimed(iterations, runOnce);
  } finally {
    for (const server of servers.values()) server.close();
  }
}

/** Prints what is benchmarked: `subject` and `llvm` are the lines that differ between the benchmarks. */
export function printDescription({ subject, llvm, wasm, iterations, llvmLanes }, lanes) {
  const names = [
    ...(lanes.runBaselines ? BASELINE_LANES : []),
    ...(lanes.runLLVM ? llvmLanes : []),
    ...(lanes.runWasm ? [wasm.laneName] : [])
  ];
  const lines = [
    ...subject,
    ...(lanes.runLLVM ? llvm : []),
    ...(lanes.runWasm ? [
      `wasm runner mode: ${wasm.persistent ? "persistent pipe" : "in-process"}`,
      `wasm warmup iterations: ${wasm.warmup}`,
      ...(wasm.persistent ? [] : [`wasm arena reset: ${wasm.reset ? "yes" : "no"}`])
    ] : []),
    `iterations: ${iterations}`,
    `benchmark lanes: ${names.join("; ")}`,
    "conformance: all outputs are compared to native expected values"
  ];
  console.log("==> Benchmark description");
  for (const line of lines) console.log(`    ${line}`);
}

/** Prints the timing table: `baselines` in the order of BASELINE_LANES, then `others` as [name, text]. */
export function printResults(title, counts, baselines, others) {
  const heading = `=================== ${title} BENCHMARK RESULTS ===================`;
  const rows = [
    ...baselines.map((timing, index) => [`${BASELINE_LANES[index]}:`, formatTiming(timing)]),
    ...others
  ];
  console.log(`\n${heading}`);
  for (const line of counts) console.log(line);
  console.log("-".repeat(heading.length));
  rows.forEach(([name, text], index) => {
    console.log(`${index + 1}. ${name.padEnd(29)} ${text}`);
  });
  console.log(`${"=".repeat(heading.length)}\n`);
}

/** Runs one compiled case and checks its output: "ok", "failed" or "compile-failed". */
export async function checkExecutable(compiled, inputWire, check, report) {
  if (compiled?.status !== "ok") return "compile-failed";
  try {
    check(decodeWire(await runExecutable(compiled.exePath, inputWire)).value);
    return "ok";
  } catch (error) {
    compiled.error = errorText(error);
    report(compiled.error);
    return "failed";
  }
}

export function firstLines(text, count = 8) {
  return text.split("\n").slice(0, count).join("\n");
}

/** Prints how many cases of each lane gave the expected value, and fails the script when some did not. */
export function printConformance(testSuite, { runBaselines, runLLVM, runWasm }) {
  const countOk = (lane) => testSuite.filter((testCase) => testCase[`${lane}Conformance`] === "ok").length;
  const summary = [
    ...(runBaselines ? ["kVM"] : []),
    ...(runLLVM ? [`LLVM ${countOk("llvm")}/${testSuite.length}`] : []),
    ...(runWasm ? [`Wasm ${countOk("wasm")}/${testSuite.length}`] : [])
  ];
  console.log(`Conformance validation: ${summary.join(", ")} cases match expected values.`);
  if (runLLVM && shouldStrictFail(testSuite)) process.exitCode = 1;
  if (runWasm && countOk("wasm") < testSuite.length) process.exitCode = 1;
}

/** Bits of a non-negative or signed binary integer value. */
export function countBits(value) {
  let count = 0;
  let current = value?.tag === "+" || value?.tag === "-" ? value.value : value;
  while (current && (current.tag === "0" || current.tag === "1")) {
    count++;
    current = current.value;
  }
  return count;
}

/** Peak resident memory of process `pid` in MB, where /proc tells it. */
export function peakMemoryMb(pid) {
  try {
    const match = fs.readFileSync(`/proc/${pid}/status`, "utf8").match(/VmHWM:\s+(\d+)\s+kB/);
    return match ? Number((parseInt(match[1], 10) / 1024).toFixed(1)) : null;
  } catch {
    return null;
  }
}

export function heapMemoryMb() {
  return Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1));
}
