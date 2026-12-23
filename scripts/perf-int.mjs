import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import wabtFactory from "wabt";

import {
  codes,
  createState,
  decodeWire,
  evaluateInput,
  executeKVM,
  exportPatternGraph,
  patternToPropertyList,
  propertyListToPattern,
  run,
  run_converged
} from "@fraczak/k/backend-api.mjs";
import { parse as parseIntValue } from "@fraczak/k/codecs/int.mjs";

import {
  csvEnv,
  formatTiming,
  llvmLaneName,
  makeCacheDir,
  parseNonNegativeIntEnv,
  parsePositiveIntEnv,
  prepareRelation,
  printCompileFailures,
  runKVMCase,
  runKVMIterations,
  runNativeAwareIterations,
  runNativeFreeIterations,
  safeDeepEqual,
  toPlainObject,
  tryCompileCase,
  wireInput,
  PersistentExecutable
} from "../backends/llvm/tests/perf-support.mjs";

import {
  cleanName,
  instantiateWasmModule,
  readArenaValue,
  writeValueToArena
} from "../backends/wasm/tests/perf-support.mjs";

import {
  callInArena,
  checkExecutable,
  compileWasmExecutable,
  countBits,
  firstLines,
  heapMemoryMb,
  peakMemoryMb,
  printConformance,
  printDescription,
  printResults,
  selectLanes,
  timeLLVM,
  timeWasm,
  tryCompileWasm,
  wasmSettings
} from "./perf-lanes.mjs";

function printHelp() {
  console.log(`Usage: node scripts/perf-int.mjs [options]

Big Integer Arithmetic Performance Benchmark Harness.
Benchmarks plus, minus, times, and squaring scale on lib/integer.k
across Native JS, kVM interpreter, LLVM, and Wasm backends.

Options:
  --wasm-in-process
      Run WebAssembly in-process instead of persistent subprocess runner.
  --squaring-llvm-only
      Run squaring benchmark on LLVM only.
  -h, --help
      Show this help message and exit.

Environment Variables:
  BACKENDS
      Target backend to run: 'llvm' or 'wasm'.
  LLVM_ONLY
      Run only LLVM backend ('1' to enable).
  WASM_ONLY
      Run only WebAssembly backend ('1' to enable).
  BACKENDS_ONLY
      Skip JS and kVM interpreter baselines ('1' to enable).
  SQUARING_LLVM_ONLY
      Run squaring benchmark on LLVM only ('1' to enable).
  INPUTS
      Comma-separated integer strings to benchmark.
  ITERATIONS
      Measured iterations per benchmark (default: 3).
  LLVM_WARMUP_ITERATIONS
      Warmup iterations for LLVM backend (default: 1).
  LLVM_SPAWN_PER_CALL
      Spawn process per LLVM call instead of persistent ('1' or '0').
  LLVM_PIPELINE
      Use persistent pipelined runner for LLVM ('1' or '0').
  K_LLVM_CACHE_DIR
      Directory to cache compiled LLVM executable binaries.
  WASM_WARMUP_ITERATIONS
      Warmup iterations for WebAssembly backend (default: 3).
  WASM_RESET
      Reset WebAssembly memory between iterations (default: 1).
  WASM_PIPE
      Use persistent subprocess for Wasm (default: 1, '0': in-process).
  WASM_IN_PROCESS
      Run WebAssembly in-process ('1' to enable).
  SQUARING_INPUT
      Initial integer for squaring benchmark (default: 987654321).
  SQUARING_STEPS
      Number of squaring steps (default: 10).
  SQUARING_STEP_TIMEOUT_MS
      Timeout per squaring step in milliseconds (default: 60000).
  K_ARENA_CAPACITY_MB
      Memory arena capacity in MB (default: 4096).`);
}

if (process.argv.includes("-h") || process.argv.includes("--help")) {
  printHelp();
  process.exit(0);
}

const lanes = selectLanes(process.argv);
const { llvmOnly, runLLVM, runWasm, runBaselines } = lanes;
const squaringLlvmOnly = llvmOnly
  || process.env.SQUARING_LLVM_ONLY === "1"
  || process.argv.includes("--squaring-llvm-only");

const ops = ["plus", "minus", "times"];
const benchNames = Object.fromEntries(ops.map(op => [op, `bench_${op}`]));
const inputTexts = csvEnv(
  "INPUTS",
  "11111112222223333334444444555555666666777777788888899999900000011111122222233333344444455555"
);
const iterations = parsePositiveIntEnv("ITERATIONS", 3);

if (!process.env.K_ARENA_CAPACITY_MB && !process.env.K_ARENA_MB) {
  process.env.K_ARENA_CAPACITY_MB = "4096";
}

const llvmWarmupIterations = parseNonNegativeIntEnv("LLVM_WARMUP_ITERATIONS", 1);
const cacheDir = makeCacheDir("k-llvm-int-perf-");
const wasm = wasmSettings(3);

console.log("==> Initializing state and loading @fraczak/k/lib/integer.k");
const state = createState();
for (const relPath of ["core.k", "lib/integer.k"]) {
  await evaluateInput(`:load ${fileURLToPath(import.meta.resolve(`@fraczak/k/${relPath}`))}`, state);
}

for (const op of ops) {
  await evaluateInput(`${benchNames[op]} = {inc x, () y} ${op};`, state);
}

console.log("==> Preparing relations");
const relations = {};
for (const op of ops) {
  const name = benchNames[op];
  relations[op] = prepareRelation(state, name, {
    sourceLabel: `@fraczak/k/lib/integer.k#${name}`
  });
}
codes.load(state.codes);
run.defs = state;
run_converged.defs = state;

console.log("==> Generating test cases and caching expected results");
const testSuite = [];
for (const op of ops) {
  for (const inputText of inputTexts) {
    const inputVal = parseIntValue(inputText);
    const relation = relations[op];

    const expected = run(codes.find, relation.relDef.def, inputVal, relation.relDef.typePatternGraph);
    assert.ok(expected !== undefined, `${op}(${inputText}) should produce a value`);

    const { inputWire, inputPattern } = wireInput(inputVal);
    testSuite.push({
      op,
      label: inputText,
      inputVal,
      inputWire,
      inputPattern,
      expected
    });
  }
}

// Setup LLVM
if (runLLVM) {
  console.log("==> Compiling LLVM executables");
  for (const tc of testSuite) {
    const relation = relations[tc.op];
    tc.llvm = tryCompileCase({
      object: relation.object,
      relationName: relation.relationName,
      relHash: relation.relHash,
      inputPattern: tc.inputPattern,
      cacheDir,
      sourceLabel:
        `@fraczak/k/lib/integer.k#${relation.relationName}`
    });
  }
  codes.load(state.codes);
  printCompileFailures(testSuite);
}

// Setup Wasm
let wasmExports = null;
if (runWasm) {
  if (wasm.persistent) {
    console.log("==> Compiling WebAssembly executables (persistent runner)...");
    for (const op of ops) {
      const compiled = await tryCompileWasm(relations[op], cacheDir, `perf_int_wasm_${op}`);
      for (const tc of testSuite) {
        if (tc.op === op) tc.wasm = compiled;
      }
    }
  } else {
    console.log("==> Compiling WebAssembly module...");
    const wabtInstance = await wabtFactory();
    const opHashes = ops.map(op => state.relAliases[benchNames[op]]);
    ({ exports: wasmExports } = await instantiateWasmModule(opHashes, state, wabtInstance));

    for (const tc of testSuite) {
      const { def, typePatternGraph } = relations[tc.op].relDef;
      const [inputPattern, outputPattern] = def.patterns.map((id) =>
        patternToPropertyList(exportPatternGraph(typePatternGraph, typePatternGraph.find(id))));
      tc.wasmPtrIn = writeValueToArena(wasmExports, tc.inputVal, propertyListToPattern(inputPattern), 0);
      tc.wasmOutputPattern = outputPattern;
    }
  }
}

function callWasm(tc, use) {
  callInArena(wasmExports, cleanName(state.relAliases[benchNames[tc.op]]), tc.wasmPtrIn, wasm, use);
}

printDescription({
  subject: [
    "source: @fraczak/k/lib/integer.k",
    `benchmark relations: ${Object.values(benchNames).join(", ")}`,
    `operations: ${ops.join(", ")}`,
    `decimal inputs: ${inputTexts.join(", ")}`,
    `cases: ${testSuite.length} operation/input pairs`
  ],
  llvm: [
    `llvm-ready cases: ${testSuite.filter(tc => tc.llvm?.status === "ok").length}`,
    `llvm warmup iterations: ${llvmWarmupIterations}`
  ],
  llvmLanes: [llvmLaneName()],
  wasm,
  iterations
}, lanes);
console.log(`==> Running Integer Performance Test (${testSuite.length} cases, Iterations: ${iterations})...`);

const baselineTimings = runBaselines
  ? [runNativeAwareIterations, runNativeFreeIterations, runKVMIterations]
    .map((runLane) => runLane(iterations, testSuite, relations, state, codes))
  : [];
const llvmTiming = runLLVM
  ? await timeLLVM(testSuite, iterations, llvmWarmupIterations, "LLVM executables")
  : null;
const wasmTiming = runWasm
  ? await timeWasm(testSuite, iterations, wasm, () => testSuite.forEach((tc) => callWasm(tc)), {
    quiet: !wasm.persistent
  })
  : null;

printResults("INTEGER", [
  `Operation calls per iteration: ${testSuite.length}`,
  `Total requested operation calls: ${iterations * testSuite.length}`
], baselineTimings, [
  ...(runLLVM ? [[llvmLaneName(), formatTiming(llvmTiming)]] : []),
  ...(runWasm ? [[wasm.laneName, formatTiming(wasmTiming)]] : [])
]);

// Conformance Validation
for (const tc of testSuite) {
  const check = (actual) => assert.deepEqual(toPlainObject(actual), toPlainObject(tc.expected));
  const reportFailure = (lane) => (error) => {
    console.log(`${lane} conformance failure for ${tc.op}(${tc.label}):`);
    console.log(firstLines(error));
  };

  if (runBaselines) check(runKVMCase(tc, relations, state, codes));
  if (runLLVM) tc.llvmConformance = await checkExecutable(tc.llvm, tc.inputWire, check, reportFailure("LLVM"));
  if (!runWasm) continue;
  if (wasm.persistent) {
    tc.wasmConformance = await checkExecutable(tc.wasm, tc.inputWire, check, reportFailure("Wasm"));
    continue;
  }
  try {
    const pattern = tc.wasmOutputPattern;
    callWasm(tc, (result) =>
      check(readArenaValue(wasmExports, result, propertyListToPattern(pattern), 0, pattern)));
    tc.wasmConformance = "ok";
  } catch (error) {
    tc.wasmConformance = "failed";
    console.log(`Wasm conformance failure for ${tc.op}(${tc.label}):`, error);
  }
}
printConformance(testSuite, lanes);

// =======================================================================
// Squaring Scale & Memory Profiling Benchmark
// Expression: s = {()x,()y}times;
// =======================================================================

const squaringSteps = parsePositiveIntEnv("SQUARING_STEPS", 10);
const squaringInputText = process.env.SQUARING_INPUT || "987654321";
const squaringStepTimeoutMs = parsePositiveIntEnv("SQUARING_STEP_TIMEOUT_MS", 60000);
const squaringExpr = "s = {()x,()y}times;";
const squaringLabel = "@fraczak/k/lib/integer.k#s";

console.log("\n=================== SQUARING SCALE & MEMORY BENCHMARK ===================");
console.log(`Algorithm: times (Karatsuba, ${squaringSteps} successive squarings doubling bit length)`);

const squaringInput = parseIntValue(squaringInputText);
const { inputWire: squaringWire, inputPattern: squaringPattern } = wireInput(squaringInput);

await evaluateInput(squaringExpr, state);
codes.load(state.codes);
const squaring = prepareRelation(state, "s", { sourceLabel: squaringLabel });

// Each lane squares its own form of the number: the value in this process, or the wire bytes in another.
const squaringLanes = [];

function addValueLane(name, square, runName = name) {
  squaringLanes.push({
    name, runName, square, start: squaringInput, memLabel: "heap", memoryMb: heapMemoryMb, results: []
  });
}

function addProcessLane(name, exePath) {
  const server = exePath && new PersistentExecutable(exePath);
  squaringLanes.push({
    name,
    runName: name,
    server,
    square: (wire) => server.request(wire),
    start: squaringWire,
    memLabel: "peak RSS",
    memoryMb: () => peakMemoryMb(server.child.pid),
    results: []
  });
}

if (runBaselines && !squaringLlvmOnly) {
  const { def, typePatternGraph } = squaring.relDef;
  const kvmContext = { rels: state.rels, findCode: codes.find, options: { envelopeFree: true } };
  addValueLane("Native JS (Aware)", (value) => run(codes.find, def, value, typePatternGraph));
  addValueLane("Native JS (Free)", (value) => run_converged(codes.find, def, value, typePatternGraph));
  addValueLane("kVM (Env-Free)", (value) => executeKVM(squaring.kvmFunc, value, kvmContext), "kVM Interpreter");
}
if (runLLVM) {
  const { exePath } = tryCompileCase({
    object: squaring.object,
    relationName: squaring.relationName,
    relHash: squaring.relHash,
    inputPattern: squaringPattern,
    cacheDir,
    sourceLabel: squaringLabel
  });
  addProcessLane(llvmLaneName(), exePath);
}
if (runWasm && !squaringLlvmOnly) {
  let exePath = null;
  try {
    exePath = await compileWasmExecutable(squaring, cacheDir, "perf_int_wasm_times");
  } catch (error) {
    console.log("Failed to build Wasm executable for 'times':", error.message);
  }
  addProcessLane(wasm.laneName, exePath);
}

// The wire bytes and the number of bits after each step.
const stepOutputs = [];

async function runSquarings({ runName, server, square, start, memoryMb, results }) {
  console.log(`==> Running ${runName} squaring [times]...`);
  let current = start;
  for (let step = 0; step < squaringSteps; step++) {
    try {
      const startedAt = performance.now();
      current = await square(current);
      const timeMs = performance.now() - startedAt;
      results.push({ status: "ok", timeMs, memMb: memoryMb(), output: current });
      if (server) {
        stepOutputs[step] ??= { wire: current, bits: null };
      } else if (stepOutputs[step]) {
        stepOutputs[step].bits ??= countBits(current);
      }
      if (timeMs > squaringStepTimeoutMs) break;
    } catch (error) {
      results.push({ status: "failed", error: error.message?.split("\n")[0] || String(error) });
      break;
    }
  }
}

const processLanes = squaringLanes.filter(({ server }) => server);
try {
  for (const lane of processLanes) await runSquarings(lane);
  for (const lane of squaringLanes.filter(({ memLabel }) => memLabel === "heap")) await runSquarings(lane);
} finally {
  for (const { server } of processLanes) server.close();
}

for (const step of stepOutputs) {
  try {
    step.bits ??= countBits(decodeWire(step.wire).value);
  } catch {}
}

function formatMs(ms) {
  return `${ms.toFixed(ms < 10 ? 2 : 1)}ms`;
}

function describeFailure(error, stackOverflow, arenaLimit) {
  if (error.includes("Maximum call stack")) return stackOverflow;
  return error.includes("status null") || error.includes("failed with status") ? arenaLimit : error;
}

function formatResult(result, width) {
  if (!result) return "-";
  if (result.status !== "ok") {
    return describeFailure(result.error, "Stack overflow (V8)", "Arena limit reached").slice(0, width - 1);
  }
  return `${formatMs(result.timeMs)} / ${result.memMb != null ? `${result.memMb}MB` : ""}`;
}

const laneTitles = squaringLanes.map(({ name, memLabel }) => `${name} (${memLabel})`);
const laneWidths = laneTitles.map((title) => Math.max(22, title.length + 2));

function printRow(step, bits, wireLength, laneCells) {
  console.log([
    step.padStart(4),
    bits.padStart(6),
    wireLength.padStart(7),
    ...laneCells.map((cell, index) => cell.padEnd(laneWidths[index]))
  ].join(" | "));
}

const doubleLine = "=".repeat(130);
console.log(`\n${doubleLine}`);
console.log("=================== SQUARING SCALE: KARATSUBA MULTIPLICATION (TIMES) ===================");
console.log(`Expression: ${squaringExpr} ${squaringInputText} ${"s ".repeat(squaringSteps).trim()}`);
console.log(`Initial: ${squaringInputText} (${countBits(squaringInput)} bits)`);
console.log("-".repeat(130));
printRow("Step", "Bits", "Wire(B)", laneTitles);
console.log([4, 6, 7, ...laneWidths].map((width) => "-".repeat(width)).join("-|-"));
for (let step = 0; step < squaringSteps; step++) {
  const { bits, wire } = stepOutputs[step] || {};
  printRow(
    String(step + 1),
    String(bits ?? "?"),
    String(wire?.length ?? "?"),
    squaringLanes.map(({ results }, index) => formatResult(results[step], laneWidths[index]))
  );
}
console.log(doubleLine);

// Conformance check across all computed steps
let squaringConformanceOk = true;
stepOutputs.forEach(({ wire }, step) => {
  for (const { name, server, results } of squaringLanes) {
    const { status, output } = results[step] || {};
    if (status !== "ok") continue;
    let isSame = true;
    try {
      isSame = server ? output.equals(wire) : safeDeepEqual(output, decodeWire(wire).value);
    } catch {}
    if (!isSame) {
      squaringConformanceOk = false;
      console.log(`Squaring conformance mismatch on step ${step + 1} (times / ${name})`);
    }
  }
});

console.log("\nSquaring Performance & Scaling Summary:");
console.log("  Algorithm: Karatsuba Multiplication (times)");
for (const { name, memLabel, results } of squaringLanes) {
  const okSteps = results.filter(({ status }) => status === "ok");
  const reached = okSteps.length;
  const time = reached > 0 ? ` (step ${reached} in ${formatMs(okSteps.at(-1).timeMs)})` : "";
  const peakMb = Math.max(0, ...okSteps.map(({ memMb }) => memMb || 0));
  const error = results[reached]?.error;
  const failure = error
    ? ` (${describeFailure(error, "V8 call stack overflow", "arena capacity limit reached").slice(0, 30)})`
    : "";
  console.log(
    `    - ${name.padEnd(32)}: reached Step ${String(reached).padStart(2)}/${squaringSteps}${time}, ` +
    `peak ${memLabel}: ${peakMb}MB${failure}`
  );
}

if (squaringConformanceOk) {
  console.log("\nSquaring Conformance: All completed squaring steps match expected values across all backends!\n");
} else {
  console.log("\nSquaring Conformance: Warning, some step outputs differed between backends!\n");
  process.exitCode = 1;
}
