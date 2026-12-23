#!/usr/bin/env node

/**
 * Multiplication Performance Harness
 *
 * Benchmarks lib/integer.k multiplication ('times', Karatsuba)
 * across available execution backends:
 *   - LLVM (native binary via Clang/LLVM)
 *   - WebAssembly (persistent runner via Wasm)
 *   - kVM Interpreter (envelope-free bytecode engine)
 *   - Native JS (envelope-free convergence engine)
 *
 * Modes:
 *   --mode squaring : Successive squarings starting from --input
 *                     (bit length doubles each step)
 *   --mode sizes    : Multiplies pairs of numbers of specific bit sizes
 *                     (--sizes 64,128,256,512,...)
 *
 * Safety features:
 *   - Per-step timeout (--timeout <ms>, default: 30000ms)
 *   - Max RSS memory cap (--max-rss <mb>, default: 1024MB)
 *   - Automated conformance checking against BigInt oracle
 */

import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  codes,
  createState,
  decodeWire,
  evaluateInput,
  executeKVM,
  run_converged,
  Value
} from "@fraczak/k/backend-api.mjs";
import { parse as parseIntValue, print as printIntValue, INT_PATTERN } from "@fraczak/k/codecs/int.mjs";
import { composePattern } from "@fraczak/k/Value.mjs";
import {
  compileObjectToExecutable
} from "../backends/llvm/src/executable.mjs";
import {
  PersistentExecutable,
  makeCacheDir,
  prepareRelation,
  wireInput
} from "../backends/llvm/tests/perf-support.mjs";
import {
  compileWasmExecutable,
  countBits,
  heapMemoryMb,
  peakMemoryMb
} from "./perf-lanes.mjs";

const args = process.argv.slice(2);
function getArg(flag, fallback) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}
function hasFlag(flag) {
  return args.includes(flag);
}

function printHelp() {
  console.log(`Usage: node scripts/perf-multiplication.mjs [options]

Multiplication Performance Harness.
Benchmarks lib/integer.k multiplication ('times', Karatsuba) across
available execution backends (LLVM, Wasm, kVM, JS).

Options:
  --mode <squaring|sizes>
      Benchmark mode: 'squaring' (successive squarings starting from
      --input) or 'sizes' (multiplication of fixed bit-width pairs).
      (default: squaring)
  --backends <csv>
      Comma-separated list of execution backends to test:
      llvm, wasm, kvm, js.
      (default: llvm,wasm,kvm,js)
  --algos <csv>
      Comma-separated list of multiplication algorithms to test:
      times. (default: times)
  --steps <n>
      Number of squaring steps in squaring mode. (default: 8)
  --input <int>
      Initial integer operand for squaring mode. (default: 987654321)
  --sizes <csv>
      Comma-separated bit sizes in sizes mode.
      (default: 64,128,256,512,1024,2048)
  --timeout <ms>
      Execution timeout per step in milliseconds. (default: 30000)
  --max-rss <mb>
      Maximum RSS memory limit in MB before stopping. (default: 1024)
  --json
      Emit benchmark results in JSON format.
  -h, --help
      Show this help message and exit.

Environment Variables:
  K_LLVM_CLANG_OPT
      Clang optimization flag for LLVM compilation (e.g. -O3).
  K_LLVM_RUNTIME_MODE
      LLVM runtime compilation mode ('fast' or 'compact').
  K_LLVM_CACHE_DIR
      Directory used to cache compiled LLVM executable binaries.
  LLVM_PIPELINE
      Set to '1' to use persistent pipelined LLVM runner mode.
  LLVM_SPAWN_PER_CALL
      Set to '1' to spawn a new LLVM process on each invocation.`);
}

if (hasFlag("-h") || hasFlag("--help")) {
  printHelp();
  process.exit(0);
}

const mode = getArg("--mode", "squaring"); // 'squaring' or 'sizes'
const defaultBackends = "llvm,wasm,kvm,js";
const backendsArg = getArg(
  "--backends",
  process.env.BACKENDS || defaultBackends
);
const selectedBackends = backendsArg
  .split(",").map(b => b.trim().toLowerCase()).filter(Boolean);
const algosArg = getArg("--algos", "times");
const selectedAlgos = algosArg
  .split(",").map(a => a.trim().toLowerCase()).filter(Boolean);

const squaringSteps = parseInt(getArg("--steps", "8"), 10);
const squaringInputText = getArg("--input", "987654321");
const sizesList = getArg("--sizes", "64,128,256,512,1024,2048")
  .split(",")
  .map(s => parseInt(s.trim(), 10))
  .filter(n => !isNaN(n) && n > 0);
const stepTimeoutMs = parseInt(getArg("--timeout", "30000"), 10);
const maxRssMb = parseInt(getArg("--max-rss", "1024"), 10);

async function requestWithTimeout(server, wire, timeoutMs) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timeout after ${timeoutMs}ms`)),
      timeoutMs
    );
  });
  try {
    return await Promise.race([server.request(wire), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

// Format numbers
function fmtMs(ms) {
  if (ms == null) return "-";
  if (ms < 1) return `${(ms * 1000).toFixed(0)}µs`;
  if (ms < 10) return `${ms.toFixed(2)}ms`;
  if (ms < 1000) return `${ms.toFixed(1)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

const doubleLine = "=".repeat(72);
console.log(doubleLine);
console.log("       MULTIPLICATION ALGORITHM & MULTI-BACKEND HARNESS");
console.log(doubleLine);
console.log(`Mode:            ${mode}`);
console.log(`Algorithms:      ${selectedAlgos.join(", ")}`);
console.log(`Backends:        ${selectedBackends.join(", ")}`);
if (mode === "squaring") {
  console.log(
    `Squaring Steps:  ${squaringSteps} (input: ${squaringInputText})`
  );
} else {
  console.log(`Bit Sizes:       ${sizesList.join(", ")} bits`);
}
console.log(
  `Timeout / step:  ${stepTimeoutMs} ms | Max RSS: ${maxRssMb} MB`
);
console.log("-".repeat(72) + "\n");

const libraryPaths = ["../core.k", "../lib/integer.k"].map((name) => fileURLToPath(import.meta.resolve(name)));
const cacheDir = makeCacheDir("k-mult-perf-");

// Prepare relations and binaries.
// For squaring: relation `s_${algo} = {()x, ()y} ${algo};`
// For sizes:    relation `${algo}` itself, which takes `{ x: int[], y: int[] }`
const relations = {};
const servers = { llvm: {}, wasm: {} };

// The backends that run in this process.
const evaluators = {
  kvm: ({ state, kvmFunc }, value) => executeKVM(kvmFunc, value, {
    rels: state.rels,
    findCode: codes.find,
    options: { envelopeFree: true }
  }),
  js: ({ state, relDef }, value) => {
    run_converged.defs = state;
    return run_converged(codes.find, relDef.def, value, relDef.typePatternGraph);
  }
};

const pairIntPattern = composePattern("closed-product", [["x", INT_PATTERN], ["y", INT_PATTERN]]);
const zero = parseIntValue("0");
const { inputPattern: sampleInputPattern } = mode === "squaring"
  ? wireInput(zero)
  : wireInput(Value.product({ x: zero, y: zero }), pairIntPattern);

for (const algo of selectedAlgos) {
  const state = createState();
  for (const libPath of libraryPaths) {
    await evaluateInput(`:load ${libPath}`, state);
  }

  let relName = algo;
  if (mode === "squaring") {
    relName = `s_${algo}`;
    await evaluateInput(`${relName} = {()x, ()y} ${algo};`, state);
  }
  codes.load(state.codes);

  const relation = prepareRelation(state, relName, { sourceLabel: `${libraryPaths.at(-1)}#${relName}` });
  relations[algo] = { ...relation, state };

  const startServer = async (backend, title, compile) => {
    if (!selectedBackends.includes(backend)) return;
    try {
      servers[backend][algo] = new PersistentExecutable(await compile(`perf_mult_${backend}_${mode}_${algo}`));
    } catch (e) {
      console.warn(`[WARN] Failed to compile ${title} for ${algo}: ${e.message}`);
    }
  };
  await startServer("llvm", "LLVM", (name) => {
    const exePath = path.join(cacheDir, name);
    compileObjectToExecutable(relation.object, exePath, { clangOpt: "-O2", inputPattern: sampleInputPattern });
    return exePath;
  });
  await startServer("wasm", "Wasm", (name) => compileWasmExecutable(relation, cacheDir, name));
}

const squaringInput = parseIntValue(squaringInputText);
const stepBits = [];

function countBitsWire(wire) {
  try {
    return countBits(decodeWire(wire).value);
  } catch {
    return null;
  }
}

/** Squares the input until a step fails, exceeds a limit or was the last. `label` names the backend in warnings. */
async function runSquarings(backend, algo, label) {
  const server = servers[backend]?.[algo];
  const results = [];
  let current = server ? wireInput(squaringInput).inputWire : squaringInput;
  for (let step = 1; step <= squaringSteps; step++) {
    const usedMb = server ? peakMemoryMb(server.child.pid) : null;
    if (usedMb > maxRssMb) {
      console.warn(
        `[ABORT] Step ${step} aborted: peak RSS ` +
        `(${usedMb}MB) exceeded cap (${maxRssMb}MB)`
      );
      results.push({ status: "oom-abort" });
      break;
    }

    try {
      const startedAt = performance.now();
      current = server
        ? await requestWithTimeout(server, current, stepTimeoutMs)
        : evaluators[backend](relations[algo], current);
      const timeMs = performance.now() - startedAt;
      const memoryMb = server ? peakMemoryMb(server.child.pid) : heapMemoryMb();
      const memory = memoryMb == null ? "-" : `${memoryMb}MB ${server ? "RSS" : "heap"}`;
      results.push({ status: "ok", timeMs, memory });
      stepBits[step - 1] ??= server ? countBitsWire(current) : countBits(current);
      if (!server && timeMs > stepTimeoutMs) {
        console.warn(`    ${label} ${algo} step ${step} exceeded timeout (${fmtMs(timeMs)})`);
        break;
      }
    } catch (e) {
      console.warn(`    ${label} ${algo} step ${step} stopped: ${e.message}`);
      results.push({ status: "failed", error: e.message });
      break;
    }
  }
  return results;
}

async function benchmarkSquarings() {
  const results = {};
  for (const [backend, title, label] of [
    ["llvm", "LLVM", "llvm"],
    ["wasm", "WASM", "wasm"],
    ["kvm", "kVM", "kVM"],
    ["js", "JS Free", "JS"]
  ]) {
    if (!selectedBackends.includes(backend)) continue;
    results[backend] = {};
    for (const algo of selectedAlgos) {
      if (servers[backend] && !servers[backend][algo]) continue;
      console.log(`==> Running [${title}] with [${algo}]...`);
      results[backend][algo] = await runSquarings(backend, algo, label);
    }
  }

  console.log("\n" + doubleLine);
  console.log("                      SQUARING BENCHMARK RESULTS");
  console.log(doubleLine);

  for (const backend of selectedBackends) {
    console.log(`\n### Backend: ${backend.toUpperCase()}`);
    const header = selectedAlgos.includes("times")
      ? "Step | Bits  | Times Time  | Times Mem   "
      : "Step | Bits  ";
    console.log(header);
    console.log("-".repeat(header.length));

    (results[backend]?.times ?? []).forEach(({ status, timeMs, memory = "-", error }, index) => {
      const bits = stepBits[index] != null ? `${stepBits[index]}b`.padEnd(5) : " ?   ";
      const time = status === "ok" ? fmtMs(timeMs) : (error ? "error" : "-");
      console.log(`${String(index + 1).padStart(4)} | ${bits} | ${time.padStart(11)} | ${memory.padStart(11)} `);
    });
  }

  console.log();
}

function randomBigIntBits(bits) {
  let hex = "";
  const nibbles = Math.ceil(bits / 4);
  for (let i = 0; i < nibbles; i++) {
    hex += Math.floor(Math.random() * 16).toString(16);
  }
  const val = BigInt(`0x${hex}`) | (1n << BigInt(bits - 1));
  return val.toString();
}

/** Multiplies random N-bit numbers. */
async function benchmarkSizes() {
  console.log("==> Running Bit Sizes Multiplication Mode...");
  const header = "Size (bits) | Backend | Times       " +
                 "| Karatsuba   | Speedup (T/K) | Conformance";
  console.log("\n" + header);
  console.log("-".repeat(header.length));

  for (const bits of sizesList) {
    const strA = randomBigIntBits(bits);
    const strB = randomBigIntBits(bits);
    const expectedStr = (BigInt(strA) * BigInt(strB)).toString();
    const pairInput = Value.product({ x: parseIntValue(strA), y: parseIntValue(strB) });
    const { inputWire: pairWire } = wireInput(pairInput, pairIntPattern);

    for (const backend of selectedBackends) {
      let timeMs = null;
      let statusText = "MATCH OK";
      if (relations.times) {
        const server = servers[backend]?.times;
        if (!server && !evaluators[backend]) continue;
        try {
          const startedAt = performance.now();
          const output = server
            ? await requestWithTimeout(server, pairWire, stepTimeoutMs)
            : evaluators[backend](relations.times, pairInput);
          timeMs = performance.now() - startedAt;
          const product = server ? decodeWire(output).value : output;
          if (product == null || printIntValue(product) !== expectedStr) statusText = "MISMATCH";
        } catch (e) {
          statusText = `ERR: ${e.message.split("\n")[0]}`;
        }
      }
      console.log(
        `${String(bits).padStart(11)} | ${backend.padEnd(7)} | ${fmtMs(timeMs).padStart(11)} | ` +
        `${"-".padStart(11)} | ${"-".padStart(13)} | ${statusText}`
      );
    }
  }
}

try {
  if (mode === "squaring") await benchmarkSquarings();
  if (mode === "sizes") await benchmarkSizes();
} finally {
  for (const server of Object.values(servers).flatMap(Object.values)) server.close();
}
