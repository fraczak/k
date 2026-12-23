import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import wabtFactory from "wabt";

import {
  codes,
  decodeWire,
  encodeToWire,
  executeKVM,
  propertyListToPattern,
  run,
  run_converged,
  Value
} from "@fraczak/k/backend-api.mjs";
import { compileLibrary, loadLibrary } from "@fraczak/k/object.mjs";
import { parse as parseIntValue } from "@fraczak/k/codecs/int.mjs";

import {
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
  tryCompileCase,
  PersistentExecutable
} from "../backends/llvm/tests/perf-support.mjs";

import {
  cleanName,
  instantiateWasmModule,
  readArenaValue,
  readWasmProfile,
  resetWasmProfile,
  writeValueToArena
} from "../backends/wasm/tests/perf-support.mjs";

import { inputPatternForObjectRelation } from "../backends/llvm/src/executable.mjs";
import {
  callInArena,
  checkExecutable,
  firstLines,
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
  console.log(`Usage: node scripts/perf-poly.mjs [options]

Polymorphic List Operations Benchmark Harness.
Benchmarks reverse, concat, split_by, get_nth, and length on
Examples/poly.k across Native JS, kVM interpreter, LLVM, and Wasm.

Options:
  --trace
      Enable 7-phase nanosecond execution timing.
  --profile
      Enable per-function call count profiling.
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
  LIST_LENGTH
      Workload size for list operations (default: 40).
  ITERATIONS
      Measured iterations per benchmark (default: 3).
  TRACE, K_TRACE
      Enable nanosecond execution tracing ('1' to enable).
  PROFILE, K_PROFILE
      Enable per-function call count profiling ('1' to enable).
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
      Run WebAssembly in-process ('1' to enable).`);
}

if (process.argv.includes("-h") || process.argv.includes("--help")) {
  printHelp();
  process.exit(0);
}

const lanes = selectLanes();
const { runLLVM, runWasm, runBaselines } = lanes;

const ops = ["reverse", "concat", "split_by", "get_nth", "length"];
const benchNames = Object.fromEntries(ops.map(op => [op, `bench_${op}`]));
const listLength = parsePositiveIntEnv("LIST_LENGTH", 40);
const iterations = parsePositiveIntEnv("ITERATIONS", 3);
const runTrace = process.argv.includes("--trace") || process.env.TRACE === "1" || process.env.K_TRACE === "1";
const runProfile = runTrace || process.argv.includes("--profile") || process.env.K_PROFILE === "1" || process.env.PROFILE === "1";

const llvmWarmupIterations = parseNonNegativeIntEnv("LLVM_WARMUP_ITERATIONS", 1);
const cacheDir = makeCacheDir("k-poly-perf-");
const wasm = wasmSettings(3);

console.log("==> Loading @fraczak/k/lib/integer.k as library");
const integerPath = fileURLToPath(import.meta.resolve("@fraczak/k/lib/integer.k"));
const depLib = loadLibrary(compileLibrary(fs.readFileSync(integerPath, "utf8"), {
  source: integerPath
}));

console.log("==> Compiling @fraczak/k/Examples/poly.k with library dependencies");
const polyPath = fileURLToPath(import.meta.resolve("@fraczak/k/Examples/poly.k"));
const polySource = fs.readFileSync(polyPath, "utf8");
const polyLib = loadLibrary(compileLibrary(polySource, {
  source: polyPath,
  libraries: [depLib],
  use: ["int[] nat int pos? neg? zero? gt? inc dec"]
}));

const state = {
  codes: { ...depLib.codes, ...polyLib.codes },
  rels: { ...depLib.rels, ...polyLib.rels },
  typeAliases: {},
  relAliases: { ...polyLib.relAlias },
  meta: { ...depLib.meta, ...polyLib.meta }
};
for (const [hash, entry] of Object.entries(depLib.meta)) {
  if (entry.type === "code") {
    for (const origin of entry.origins || []) {
      if (origin.name) state.typeAliases[origin.name] = hash;
    }
  }
}
for (const op of ops) {
  state.relAliases[benchNames[op]] = polyLib.relAlias[op];
}

function makeList(elements) {
  let curr = Value.variant("nil", Value.product({}));
  for (let i = elements.length - 1; i >= 0; i--) {
    curr = Value.variant("cons", Value.product({
      car: elements[i],
      cdr: curr
    }));
  }
  return curr;
}

console.log("==> Preparing relations");
const relations = {};
for (const op of ops) {
  const name = benchNames[op];
  relations[op] = prepareRelation(state, name);
}
codes.load(state.codes);
run.defs = state;
run_converged.defs = state;

console.log(`==> Generating test cases for list length ${listLength}`);
const intElements = Array.from({ length: listLength }, (_, i) => parseIntValue(String(i + 1)));
const fullList = makeList(intElements);
const halfLen = Math.floor(listLength / 2);
const firstHalf = makeList(intElements.slice(0, halfLen));
const secondHalf = makeList(intElements.slice(halfLen));
const midIdx = parseIntValue(String(halfLen));

const rawCases = [
  { op: "reverse", label: `len ${listLength}`, inputVal: fullList },
  { op: "concat", label: `2x len ${halfLen}`, inputVal: Value.product({ xs: firstHalf, ys: secondHalf }) },
  { op: "split_by", label: `at ${halfLen} of ${listLength}`, inputVal: Value.product({ n: midIdx, xs: fullList }) },
  { op: "get_nth", label: `idx ${halfLen} of ${listLength}`, inputVal: Value.product({ n: midIdx, xs: fullList }) },
  { op: "length", label: `len ${listLength}`, inputVal: fullList }
];

const kvmContext = { rels: state.rels, codes: state.codes, options: { envelopeFree: true } };

function expectedValue({ relDef, kvmFunc }, inputVal) {
  if (runBaselines && listLength <= 400) {
    try {
      return run_converged(codes.find, relDef.def, inputVal, relDef.typePatternGraph);
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
    }
  }
  return executeKVM(kvmFunc, inputVal, kvmContext);
}

const testSuite = [];
for (const { op, label, inputVal } of rawCases) {
  const relation = relations[op];
  const expected = expectedValue(relation, inputVal);
  assert.ok(expected !== undefined, `${op} should produce a value`);

  const inputWire = encodeToWire(inputVal, inputPatternForObjectRelation(relation.object, relation.relationName));
  testSuite.push({
    op,
    label,
    inputVal,
    inputWire,
    inputPattern: decodeWire(inputWire).pattern,
    outputPattern: decodeWire(encodeToWire(expected)).pattern,
    expected
  });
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
        `@fraczak/k/Examples/poly.k#${relation.relationName}`
    });
  }
  codes.load(state.codes);
  printCompileFailures(testSuite);
}

// Setup Wasm
let wasmExports = null;
let wasmProfileFunctions = [];
if (runWasm) {
  if (wasm.persistent) {
    console.log("==> Compiling WebAssembly executables (persistent runner)...");
    for (const tc of testSuite) {
      tc.wasm = await tryCompileWasm(relations[tc.op], cacheDir, `perf_poly_wasm_${tc.op}`);
    }
  } else {
    console.log("==> Compiling WebAssembly module...");
    const wabtInstance = await wabtFactory();
    const opHashes = ops.map(op => state.relAliases[benchNames[op]]);
    const wasmModule = await instantiateWasmModule(opHashes, state, wabtInstance, { profile: runProfile });
    wasmExports = wasmModule.exports;
    wasmProfileFunctions = wasmModule.profileFunctions || [];

    for (const tc of testSuite) {
      tc.wasmPtrIn = writeInput(tc);
    }
  }
}

function writeInput({ inputVal, inputPattern }) {
  return writeValueToArena(wasmExports, inputVal, propertyListToPattern(inputPattern), 0);
}

function readOutput(result, { outputPattern }) {
  return readArenaValue(wasmExports, result, propertyListToPattern(outputPattern), 0, outputPattern);
}

function wasmName(op) {
  return cleanName(state.relAliases[benchNames[op]]);
}

printDescription({
  subject: [
    "source: @fraczak/k/Examples/poly.k",
    `benchmark relations: ${Object.values(benchNames).join(", ")}`,
    `operations: ${ops.join(", ")}`,
    `list length: ${listLength} elements`,
    `cases: ${testSuite.length} polymorphic operations`
  ],
  llvm: [
    `llvm-ready cases: ${testSuite.filter(tc => tc.llvm?.status === "ok").length}`,
    `llvm warmup iterations: ${llvmWarmupIterations}`
  ],
  llvmLanes: [llvmLaneName()],
  wasm,
  iterations
}, lanes);
console.log(`==> Running Polymorphic Performance Test (${testSuite.length} cases, Iterations: ${iterations})...`);

const baselineTimings = runBaselines
  ? [runNativeAwareIterations, runNativeFreeIterations, runKVMIterations]
    .map((runLane) => runLane(iterations, testSuite, relations, state, codes))
  : [];
const llvmTiming = runLLVM
  ? await timeLLVM(testSuite, iterations, llvmWarmupIterations, "LLVM executables", "LLVM")
  : null;
const wasmTiming = runWasm
  ? await timeWasm(testSuite, iterations, wasm, () => {
    for (const tc of testSuite) callInArena(wasmExports, wasmName(tc.op), tc.wasmPtrIn, wasm);
  })
  : null;

printResults("POLYMORPHIC", [
  `Polymorphic operations per iteration: ${testSuite.length}`,
  `Total requested operation calls: ${iterations * testSuite.length}`
], baselineTimings, [
  ...(runLLVM ? [[llvmLaneName(), formatTiming(llvmTiming)]] : []),
  ...(runWasm ? [[wasm.laneName, formatTiming(wasmTiming)]] : [])
]);

// Conformance Validation
for (const tc of testSuite) {
  const checkFor = (lane) => (actual) =>
    assert.ok(safeDeepEqual(actual, tc.expected), `${lane} output mismatch for ${tc.op}`);
  const reportFailure = (lane) => (error) => {
    console.log(`${lane} conformance failure for ${tc.op}:`, firstLines(error, 1));
  };

  if (runBaselines) checkFor("kVM")(runKVMCase(tc, relations, state, codes));
  if (runLLVM) {
    tc.llvmConformance = await checkExecutable(tc.llvm, tc.inputWire, checkFor("LLVM"), reportFailure("LLVM"));
  }
  if (!runWasm) continue;
  if (wasm.persistent) {
    tc.wasmConformance = await checkExecutable(tc.wasm, tc.inputWire, checkFor("Wasm"), reportFailure("Wasm"));
    continue;
  }
  try {
    callInArena(wasmExports, wasmName(tc.op), tc.wasmPtrIn, wasm, (result) =>
      checkFor("Wasm")(readOutput(result, tc)));
    tc.wasmConformance = "ok";
  } catch (error) {
    tc.wasmConformance = "failed";
    console.log(`Wasm conformance failure for ${tc.op}:`, error);
  }
}
printConformance(testSuite, lanes);

const TRACE_PHASES = [
  { name: "1. IPC Read (Pipe In)", key: "ipcReadNs" },
  { name: "2. Wire Decode & Validate", key: "decodeNs" },
  { name: "3. Flat Input Prep (Arena)", key: "flatInNs" },
  { name: "4. Pure Evaluation", key: "evalNs" },
  { name: "5. Flat Output Prep (Arena)", key: "flatOutNs" },
  { name: "6. Wire Encode", key: "encodeNs" },
  { name: "7. IPC Write (Pipe Out)", key: "ipcWriteNs" },
  { name: "Total Request Time", key: "totalNs", isTotal: true }
];

function sum(numbers) {
  return numbers.reduce((total, number) => total + number, 0);
}

function averageTrace(samples) {
  if (samples.length === 0) return null;
  return Object.fromEntries(TRACE_PHASES.map(({ key }) =>
    [key, sum(samples.map((sample) => sample[key] || 0)) / samples.length]));
}

function formatUs(ns) {
  return ns ? `${(ns / 1000).toFixed(2)} µs`.padStart(12) : "      -     ";
}

// Prints calls per relation in both engines, with totals; `rows` are [name, wasm calls, kVM calls].
function printCalls(title, rows, { indent = "", formatCount = String } = {}) {
  const printRow = (name, wasmCalls, kvmCalls) => {
    console.log(`${indent}${name.padEnd(24)} | ${wasmCalls.padStart(17)} | ${kvmCalls.padStart(16)}`);
  };
  const line = `${indent}-------------------------+-------------------+------------------`;
  printRow(title, "WebAssembly Calls", "kVM Interp Calls");
  console.log(line);
  for (const [name, wasmCalls, kvmCalls] of rows) {
    printRow(name, formatCount(wasmCalls), formatCount(kvmCalls));
  }
  console.log(line);
  printRow("Total Calls", String(sum(rows.map((row) => row[1]))), String(sum(rows.map((row) => row[2]))));
}

// Counts the calls of a benchmark relation under the name of its operation.
function renameBenchmark(profile, op) {
  const benchName = benchNames[op];
  if (profile[benchName] !== undefined && profile[op] === undefined) {
    profile[op] = profile[benchName];
    delete profile[benchName];
  }
  return profile;
}

if (runTrace && process.exitCode !== 1) {
  console.log("\n=================== RUNNING MACRO-PHASE TRACING ===================");
  const sampleReps = parsePositiveIntEnv("TRACE_SAMPLES", 10);
  console.log(`Collecting phase timings (averaged over 3 warmup + ${sampleReps} sample calls)...`);

  const startServers = (lane) => new Map(testSuite
    .filter((tc) => tc[lane]?.status === "ok")
    .map((tc) => [tc.op, new PersistentExecutable(tc[lane].exePath)]));
  const llvmServers = startServers("llvm");
  const wasmServers = startServers("wasm");

  const traceServer = async (server, inputWire) => {
    for (let i = 0; i < 3; i++) await server.requestWithTrace(inputWire);
    const samples = [];
    for (let i = 0; i < sampleReps; i++) {
      const { trace } = await server.requestWithTrace(inputWire);
      if (trace) samples.push(trace);
    }
    return averageTrace(samples);
  };

  const traceInProcess = (tc) => {
    const name = wasmName(tc.op);
    const samples = [];
    for (let i = 0; i < sampleReps + 3; i++) {
      const t0 = process.hrtime.bigint();
      const wasmPtrIn = writeInput(tc);
      const t1 = process.hrtime.bigint();
      const mark = wasm.reset ? wasmExports.arena_mark() : 0;
      const [result] = wasmExports[name](wasmPtrIn);
      const t2 = process.hrtime.bigint();
      readOutput(result, tc);
      const t3 = process.hrtime.bigint();
      if (wasm.reset) wasmExports.arena_reset(mark);
      const t4 = process.hrtime.bigint();

      if (i >= 3) {
        samples.push({
          flatInNs: Number(t1 - t0),
          evalNs: Number(t2 - t1),
          flatOutNs: Number(t3 - t2),
          ipcWriteNs: Number(t4 - t3),
          totalNs: Number(t4 - t0)
        });
      }
    }
    return averageTrace(samples);
  };

  // Name a relation by an alias of its own rather than by its benchmark, and by the shortest one.
  const isBench = (alias) => alias.startsWith("bench_");
  const kvmHashToName = new Map();
  for (const [alias, hash] of Object.entries(state.relAliases)) {
    const current = kvmHashToName.get(hash);
    const isBetter = !current
      || (isBench(current) === isBench(alias) ? alias.length < current.length : isBench(current));
    if (isBetter) kvmHashToName.set(hash, alias);
  }

  const phaseResults = [];
  for (const tc of testSuite) {
    const { op, label, inputVal, inputWire } = tc;
    const opData = { op, label };
    phaseResults.push(opData);

    if (llvmServers.has(op)) opData.llvm = await traceServer(llvmServers.get(op), inputWire);
    if (wasmServers.has(op)) opData.wasm = await traceServer(wasmServers.get(op), inputWire);
    if (wasmExports) {
      opData.wasm = traceInProcess(tc);
      if (wasmProfileFunctions.length > 0) {
        resetWasmProfile(wasmExports, wasmProfileFunctions);
        const mark = wasm.reset ? wasmExports.arena_mark() : 0;
        wasmExports[wasmName(op)](tc.wasmPtrIn);
        const profile = readWasmProfile(wasmExports, wasmProfileFunctions);
        if (wasm.reset) wasmExports.arena_reset(mark);
        if (profile) opData.wasmProfile = renameBenchmark(profile, op);
      }
    }

    if (runBaselines) {
      const { relDef, kvmFunc } = relations[op];
      const samples = [];
      for (let i = 0; i < sampleReps + 2; i++) {
        const startedAt = process.hrtime.bigint();
        run_converged(codes.find, relDef.def, inputVal, relDef.typePatternGraph);
        const evalNs = Number(process.hrtime.bigint() - startedAt);
        if (i >= 2) samples.push({ evalNs, totalNs: evalNs });
      }
      opData.kvm = averageTrace(samples);

      const profile = {};
      executeKVM(kvmFunc, inputVal, {
        ...kvmContext,
        findCode: codes.find,
        profile,
        hashToName: kvmHashToName
      });
      opData.kvmProfile = renameBenchmark(profile, op);
    }
  }

  for (const server of [...llvmServers.values(), ...wasmServers.values()]) server.close();

  const traceLanes = [];
  if (runLLVM) traceLanes.push({ id: "llvm", label: "LLVM" });
  if (runWasm) traceLanes.push({ id: "wasm", label: "WebAssembly" });
  if (runBaselines) traceLanes.push({ id: "kvm", label: "kVM Interp" });

  const printPhases = (valueOf) => {
    const divider = ["------------------------", ...traceLanes.map(() => "-------------")].join("-+-");
    console.log(["Phase                   ", ...traceLanes.map(({ label }) => label.padEnd(13))].join(" | "));
    console.log(divider);
    for (const { name, key, isTotal } of TRACE_PHASES) {
      if (isTotal) console.log(divider);
      console.log([name.padEnd(24), ...traceLanes.map(({ id }) => formatUs(valueOf(id, key)))].join(" | "));
    }
  };

  for (const item of phaseResults) {
    const { op, label, wasmProfile = {}, kvmProfile = {} } = item;
    console.log(`\n--- Operation: ${op} (${label}) ---`);
    printPhases((lane, key) => item[lane]?.[key]);
    if (!item.wasmProfile && !item.kvmProfile) continue;

    const names = [...new Set([...Object.keys(wasmProfile), ...Object.keys(kvmProfile)])];
    const rank = (name) => [benchNames[op], op, name].indexOf(name);
    names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    console.log(`\n  Function Call Profile: ${op}`);
    printCalls("Function Name", names.map((name) => [name, wasmProfile[name] ?? 0, kvmProfile[name] ?? 0]), {
      indent: "  ",
      formatCount: (count) => (count > 0 ? String(count) : "-")
    });
  }

  console.log(`\n=== AVERAGE ACROSS ALL ${phaseResults.length} OPERATIONS ===`);
  printPhases((lane, key) => {
    const values = phaseResults.map((result) => result[lane]?.[key]).filter((value) => value > 0);
    return values.length === 0 ? null : sum(values) / values.length;
  });

  if (phaseResults.some(({ wasmProfile, kvmProfile }) => wasmProfile || kvmProfile)) {
    console.log("\n=== FUNCTION CALL COUNT SUMMARY ACROSS ALL OPERATIONS ===");
    printCalls("Operation (Case)", phaseResults.map(({ op, label, wasmProfile = {}, kvmProfile = {} }) => [
      `${op} (${label})`.slice(0, 24),
      sum(Object.values(wasmProfile)),
      sum(Object.values(kvmProfile))
    ]));
  }
  console.log("=====================================================================\n");
}
