import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import wabtFactory from "wabt";

import {
  codes,
  createState,
  decodeWire,
  evaluateInput,
  exportPatternGraph,
  patternToPropertyList,
  propertyListToPattern,
  run,
  run_converged,
  Value
} from "@fraczak/k/backend-api.mjs";
import { parse as parseFloatValue } from "@fraczak/k/codecs/ieee.mjs";
import { inputPatternForObjectRelation } from "../backends/llvm/src/executable.mjs";

import {
  csvEnv,
  formatTiming,
  llvmLaneName,
  makeCacheDir,
  parseNonNegativeIntEnv,
  parsePositiveIntEnv,
  prepareRelation,
  printCompileFailures,
  runExecutable,
  runKVMCase,
  runKVMIterations,
  runNativeAwareIterations,
  runNativeFreeIterations,
  shouldStrictFail,
  toPlainObject,
  tryCompileCase,
  wireInput
} from "../backends/llvm/tests/perf-support.mjs";

import {
  cleanName,
  instantiateWasmModule,
  readArenaValue,
  writeValueToArena
} from "../backends/wasm/tests/perf-support.mjs";

import {
  BASELINE_LANES,
  callInArena,
  checkExecutable,
  firstLines,
  printDescription,
  printResults,
  selectLanes,
  timeLLVM,
  timeWasm,
  tryCompileWasm,
  wasmSettings
} from "./perf-lanes.mjs";

function printHelp() {
  console.log(`Usage: node scripts/perf-ieee.mjs [options]

IEEE 754 Floating-Point Arithmetic Benchmark Harness.
Benchmarks add, sub, mul, and div on Examples/ieee-arithmetics.k across
Native JS, kVM interpreter, LLVM, and Wasm backends.

Options:
  --opt=<levels>, --opts=<levels>
      Comma-separated Clang optimization levels for LLVM (e.g. -O1,-O2).
  --O0, --O1, --O2, --O3
      Direct Clang optimization level flags for LLVM.
  --full
      Run full LLVM optimization sweep (-O0, -O1, -O2).
  --wasm-in-process
      Run WebAssembly in-process instead of persistent subprocess runner.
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
  VALUES
      Comma-separated float values to benchmark
      (default: 0.5,-4,0,Infinity,-Infinity,NaN).
  ITERATIONS
      Measured iterations per benchmark (default: 3).
  LLVM_WARMUP_ITERATIONS
      Warmup iterations for LLVM backend (default: 1).
  LLVM_SPAWN_PER_CALL
      Spawn process per LLVM call instead of persistent ('1' or '0').
  LLVM_PIPELINE
      Use persistent pipelined runner for LLVM ('1' or '0').
  LLVM_OPTS
      Comma-separated Clang optimization levels for LLVM.
  K_LLVM_IEEE_RUNTIME_MODE
      LLVM runtime compilation mode for IEEE (default: fast).
  K_LLVM_IEEE_CLANG_OPT
      Clang optimization levels for IEEE LLVM (default: -O1).
  K_LLVM_CACHE_DIR
      Directory to cache compiled LLVM executable binaries.
  PERF_FULL
      Set to '1' to test multiple LLVM optimization levels
      (-O0, -O1, -O2).
  WASM_WARMUP_ITERATIONS
      Warmup iterations for WebAssembly backend (default: 10).
  WASM_RESET
      Reset WebAssembly memory between iterations (default: 1).
  WASM_PIPE
      Use persistent subprocess for Wasm (default: 1, '0': in-process).
  WASM_IN_PROCESS
      Run WebAssembly in-process ('1' to enable).`);
}

if (process.argv.includes("-h") || process.argv.includes("--help")) {
  printHelp();
  process.exit(0);
}

const lanes = selectLanes();
const { runLLVM, runWasm, runBaselines } = lanes;

const ops = ["add", "sub", "mul", "div"];
const values = csvEnv("VALUES", "0.5,-4,0,Infinity,-Infinity,NaN");
const iterations = parsePositiveIntEnv("ITERATIONS", 3);

// LLVM options
const llvmWarmupIterations = parseNonNegativeIntEnv("LLVM_WARMUP_ITERATIONS", 1);
const llvmRuntimeMode = process.env.K_LLVM_IEEE_RUNTIME_MODE || "fast";

function getClangOptLevels() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--opt=") || arg.startsWith("--opts=")) {
      return arg.split("=")[1].split(",").map(s => s.trim()).filter(Boolean);
    }
  }
  const optIdx = process.argv.findIndex(arg => arg === "--opt" || arg === "--opts");
  if (optIdx !== -1 && process.argv[optIdx + 1]) {
    return process.argv[optIdx + 1].split(",").map(s => s.trim()).filter(Boolean);
  }
  const directFlags = [];
  for (const flag of ["--O0", "--O1", "--O2", "--O3"]) {
    if (process.argv.includes(flag)) {
      directFlags.push(`-${flag.slice(2)}`);
    }
  }
  if (directFlags.length > 0) return directFlags;
  if (process.argv.includes("--full") || process.env.PERF_FULL === "1") {
    return ["-O0", "-O1", "-O2"];
  }
  if (process.env.LLVM_OPTS) {
    return csvEnv("LLVM_OPTS", "");
  }
  if (process.env.K_LLVM_IEEE_CLANG_OPT) {
    return csvEnv("K_LLVM_IEEE_CLANG_OPT", "");
  }
  return ["-O1"];
}

const llvmOptLevels = getClangOptLevels();
const cacheDir = makeCacheDir("k-llvm-ieee-perf-");
const wasm = wasmSettings(10);

console.log("==> Initializing IEEE types and arithmetic");
const state = createState();
for (const name of [
  "core.k",
  "lib/ieee.k",
  "Examples/ieee-arithmetics.k"
]) {
  await evaluateInput(`:load ${fileURLToPath(import.meta.resolve(`@fraczak/k/${name}`))}`, state);
}

function generatePerfK(values) {
  const definitions = ops.map((op) => {
    const cases = values.flatMap((_, i) =>
      values.map((_, j) => `    {.p${i} x, .p${j} y} ${op} r_${i}_${j}`));
    return `perf_${op} =\n  {\n${cases.join(",\n")}\n  };`;
  });
  const calls = ops.map((op) => `    perf_${op} ${op}`);
  return [...definitions, `perf_ieee =\n  {\n${calls.join(",\n")}\n  };`].join("\n");
}

await evaluateInput(generatePerfK(values), state);

console.log("==> Preparing relation perf_ieee");
const relation = prepareRelation(state, "perf_ieee", {
  sourceLabel: "@fraczak/k/Examples/ieee-arithmetics.k#perf_ieee"
});
codes.load(state.codes);

const inputVal = Value.product(Object.fromEntries(values.map((value, i) => [`p${i}`, parseFloatValue(value)])));
const inferredPattern = inputPatternForObjectRelation(
  relation.object,
  relation.relationName
);
const { inputWire, inputPattern } = wireInput(inputVal, inferredPattern);

console.log("==> Computing expected results via Native JS");
run_converged.defs = state;
run.defs = state;
const expected = run_converged(codes.find, relation.relDef.def, inputVal, relation.relDef.typePatternGraph);
assert.ok(expected !== undefined, "Failed to compute expected results for perf_ieee");
const totalOps = ops.length * values.length * values.length;

const perfCase = { op: "perf_ieee", label: "params", inputVal, inputWire, inputPattern, expected };
const relations = { perf_ieee: relation };

// Setup LLVM: the same case once for each optimization level
const llvmCases = [];
if (runLLVM) {
  for (const opt of llvmOptLevels) {
    console.log(`==> Compiling LLVM executable (${opt})...`);
    const llvm = tryCompileCase({
      object: relation.object,
      relationName: relation.relationName,
      relHash: relation.relHash,
      inputPattern,
      cacheDir,
      sourceLabel: "@fraczak/k/Examples/ieee-arithmetics.k#perf_ieee",
      runtimeMode: llvmRuntimeMode,
      clangOpt: opt
    });
    const mode = llvmLaneName().replace(/^LLVM Executable\s*\((.*)\)$/, "$1");
    const laneName = llvmOptLevels.length > 1 ? `LLVM ${opt} (${mode})` : llvmLaneName();
    const llvmCase = { ...perfCase, llvm, opt, laneName, timing: null };
    llvmCases.push(llvmCase);
    printCompileFailures([llvmCase]);
  }
  codes.load(state.codes);
}

// Setup Wasm
let wasmExports = null;
let wasmPtrIn = null;
let wasmOutputPattern = null;
const wasmName = cleanName(relation.relHash);
if (runWasm) {
  if (wasm.persistent) {
    console.log("==> Compiling WebAssembly executable (persistent runner)...");
    perfCase.wasm = await tryCompileWasm(relation, cacheDir, "perf_ieee_wasm");
    if (perfCase.wasm.status !== "ok") {
      console.log("WebAssembly compilation failed:");
      console.log(firstLines(perfCase.wasm.error));
    }
  } else {
    console.log("==> Compiling WebAssembly module...");
    const wabtInstance = await wabtFactory();
    ({ exports: wasmExports } = await instantiateWasmModule([relation.relHash], state, wabtInstance));

    const { def, typePatternGraph } = relation.relDef;
    const outputNodeId = typePatternGraph.find(def.patterns[1]);
    wasmOutputPattern = patternToPropertyList(exportPatternGraph(typePatternGraph, outputNodeId));
    wasmPtrIn = writeValueToArena(wasmExports, inputVal, propertyListToPattern(inputPattern), 0);
  }
}

printDescription({
  subject: [
    "source: @fraczak/k/Examples/ieee-arithmetics.k#perf_ieee (single program)",
    `operations: ${ops.join(", ")}`,
    `values: ${values.join(", ")}`,
    `evaluation: 1 program call evaluating all ${totalOps} operations`
  ],
  llvm: [
    `llvm warmup iterations: ${llvmWarmupIterations}`,
    `llvm runtime mode: ${llvmRuntimeMode}`,
    `llvm clang opts: ${llvmOptLevels.join(", ")}`,
    `llvm cache dir: ${cacheDir}`
  ],
  llvmLanes: llvmCases.map(({ laneName }) => laneName),
  wasm,
  iterations
}, lanes);
console.log(`==> Running IEEE Performance Test (1 program call / iteration, Iterations: ${iterations})...`);

const baselineTimings = [];
if (runBaselines) {
  [runNativeAwareIterations, runNativeFreeIterations, runKVMIterations].forEach((runLane, index) => {
    console.log(`==> Running ${BASELINE_LANES[index]}...`);
    baselineTimings.push(runLane(iterations, [perfCase], relations, state, codes));
  });
}
for (const llvmCase of llvmCases) {
  const lane = `LLVM (${llvmCase.opt})`;
  try {
    llvmCase.timing = await timeLLVM([llvmCase], iterations, llvmWarmupIterations, `${lane} executable`, lane);
  } catch (err) {
    console.log(`==> ${lane} execution failed: ${err.message?.split("\n")[0]}`);
  }
}
const wasmTiming = runWasm
  ? await timeWasm([perfCase], iterations, wasm, () => callInArena(wasmExports, wasmName, wasmPtrIn, wasm))
  : null;

printResults("IEEE", [
  `Program calls per iteration: 1 (${totalOps} IEEE operations evaluated inside)`,
  `Total requested program calls: ${iterations} (${iterations * totalOps} equivalent IEEE operations)`
], baselineTimings, [
  ...llvmCases.map(({ laneName, timing }) => [laneName, formatTiming(timing)]),
  ...(runWasm ? [[wasm.laneName, wasmTiming ? formatTiming(wasmTiming) : "compile failed"]] : [])
]);

// Conformance Validation
const allOps = `all ${totalOps} ops`;
const validationSummary = [];
const check = (actual) => assert.deepEqual(toPlainObject(actual), toPlainObject(expected));

if (runBaselines) {
  check(runKVMCase(perfCase, relations, state, codes));
  validationSummary.push(`kVM (${allOps})`);
}

for (const llvmCase of llvmCases) {
  const { llvm, opt } = llvmCase;
  llvmCase.llvmConformance = await checkExecutable(llvm, inputWire, check, (error) => {
    console.log(`LLVM (${opt}) conformance failure:`);
    console.log(firstLines(error));
  });
  validationSummary.push(`LLVM ${opt} (${llvmCase.llvmConformance === "ok" ? allOps : llvmCase.llvmConformance})`);
}

if (runWasm) {
  let wasmOk = false;
  if (perfCase.wasm && perfCase.wasm.status !== "ok") {
    console.log("Wasm conformance failure: executable was not compiled");
  } else {
    try {
      if (wasm.persistent) {
        check(decodeWire(await runExecutable(perfCase.wasm.exePath, inputWire)).value);
      } else {
        callInArena(wasmExports, wasmName, wasmPtrIn, wasm, (result) => check(
          readArenaValue(wasmExports, result, propertyListToPattern(wasmOutputPattern), 0, wasmOutputPattern)
        ));
      }
      wasmOk = true;
    } catch (error) {
      console.log("Wasm conformance failure:", wasm.persistent ? error.message || error : error);
    }
  }
  validationSummary.push(`Wasm (${wasmOk ? allOps : "failed"})`);
  if (!wasmOk) process.exitCode = 1;
}

console.log(`Conformance validation: ${validationSummary.join(", ")} match expected values.`);
if (shouldStrictFail(llvmCases)) process.exitCode = 1;
