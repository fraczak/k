#!/usr/bin/env node

import fs from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const node = process.execPath;
const defaultJobs = Math.min(4, availableParallelism());
// Reserve five seconds of the minute for npm startup and cleanup.
const quickLimitSeconds = 55;
const correctnessBudgetMs = 2000;

function printHelp() {
  console.log(`Usage: node scripts/run-tests.mjs [options]

Runs the quick checks used by npm test and npm publish (${quickLimitSeconds}-second limit).

Options:
  --full
      Run all registered suites without a time limit (npm run test:full).
  -j, --jobs <count>
      Set the number of concurrent suites (default: ${defaultJobs} on this machine).
      Set to 1 for a serial run.
  -h, --help
      Show this help message and exit.`);
}

const { values: options } = parseArgs({ options: {
  full: { type: "boolean" },
  jobs: { type: "string", short: "j" },
  help: { type: "boolean", short: "h" }
} });
if (options.help) {
  printHelp();
  process.exit(0);
}
const jobs = options.jobs === undefined ? defaultJobs : Number(options.jobs);
if (!Number.isSafeInteger(jobs) || jobs < 1) {
  console.error("--jobs must be a positive integer");
  process.exit(2);
}

const derivationTests = fs.readdirSync(path.join(root, "tests/code-derivation"))
  .filter((name) => name.endsWith(".mjs"))
  .sort()
  .map((name) => `tests/code-derivation/${name}`);

// Start the longest suites first in each group.
const quickTests = [
  "tests/test-uvm-wire-providers.mjs",
  "tests/test-ieee.mjs",
  "tests/test-djson-methods.mjs",
  "tests/test-codecs.mjs",
  "tests/test-generic.mjs",
  "tests/test-kvm-polymorphic.mjs",
  "tests/test-k-object.mjs",
  "tests/test-uvm-live-session.mjs",
  "tests/test-foreign-context.mjs",
  "tests/test.mjs",
  "tests/test-named-patterns.mjs",
  ...derivationTests,
  "tests/test-hash-fuzz.mjs",
  "tests/test-hash-normalization.mjs",
  "tests/test-structural-values.mjs",
  "tests/test-textual-values.mjs",
  "tests/test-deep-wire-value.mjs",
  "tests/test-kir.mjs",
  "tests/test-factorization.mjs",
  "tests/test-factorization-grammars.mjs",
  "tests/test-factorization-artifacts.mjs",
  "tests/test-factorization-order.mjs",
  "tests/test-validate-object.mjs",
  "conformance/run.mjs",
  "tests/test-tree-view.mjs",
  "tests/test-kvm.mjs",
  "ktvm/test-ktvm.mjs"
];

const tests = options.full ? [
  "tests/test-arithmetics.mjs",
  "tests/test-djson.mjs",
  "tests/test-ieee-arithmetic.mjs",
  "tests/test-uvm.mjs",
  "tests/test-trusted-wire.mjs",
  "tests/test-uvm-live.mjs",
  "tests/test-uvm-live-device.mjs",
  "tests/test-uvm-live-polymorphic.mjs",
  "tests/test-factorization-recursive.mjs",
  "tests/test-factorization-native.mjs",
  "tests/test-factorization-executable.mjs",
  "tests/test-benchmark.mjs",
  "tests/test-uvm-cpu-images.mjs",
  "tests/test-polymorphic-boundary.mjs",
  "tests/test-integer.mjs",
  "ktvm/llvm/test-llvm.mjs",
  "tests/integration.sh",
  "tests/test-doc-examples.mjs",
  "tests/test-repl.mjs",
  "ktvm/test-conformance.mjs",
  "ktvm/wasm/test-wasm.mjs",
  "tests/test-repl-html.mjs",
  "tests/test-parse-json.mjs",
  "tests/test-poly.mjs",
  "ktvm/test-optimize.mjs",
  "tests/test-paper-examples.mjs",
  "tests/test-lib.mjs",
  "tests/test-library-isolation.mjs",
  "tests/test-polymorphic-tdd.mjs",
  "tests/test-factorization-library.mjs",
  ...quickTests
] : quickTests;

function formatDuration(milliseconds) {
  if (milliseconds < 1000) return `${milliseconds.toFixed(0)} ms`;
  return `${(milliseconds / 1000).toFixed(2)} s`;
}

async function runSuite(name, logPath) {
  const [command, args] = name.endsWith(".sh") ? [path.join(root, name), []] : [node, [name]];
  console.log(`==> ${name}`);
  const started = performance.now();
  const log = logPath === null ? null : fs.openSync(logPath, "w");
  let error;
  let status;
  let signal;
  try {
    ({ status, signal } = await new Promise(resolve => {
      const child = spawn(command, args, {
        cwd: root,
        signal: deadline?.signal,
        killSignal: "SIGKILL",
        stdio: log === null ? "inherit" : ["ignore", log, log]
      });
      child.on("error", cause => { error = cause; });
      child.on("close", (status, signal) => resolve({ status, signal }));
    }));
  } finally {
    if (log !== null) fs.closeSync(log);
  }
  const duration = formatDuration(performance.now() - started);
  timings.push({ name, milliseconds: performance.now() - started });
  if (log !== null) {
    const output = fs.readFileSync(logPath, "utf8");
    if (output) console.log(`\n--- ${name} ---\n${output.trimEnd()}`);
  }
  if (status === 0) {
    console.log(`<== ${name} passed (${duration})`);
  } else {
    console.error(`<== ${name} FAILED (${duration})`);
    if (error) console.error(error.message);
    if (signal) console.error(`Terminated by ${signal}`);
  }
  return status ?? 1;
}

const workerCount = Math.min(jobs, tests.length);
const logs = workerCount > 1 ? fs.mkdtempSync(path.join(tmpdir(), "k-tests-")) : null;
const suiteStarted = performance.now();
const timings = [];
let next = 0;
let passed = 0;
let exitCode = 0;

const deadline = options.full ? null : new AbortController();
const timer = deadline && setTimeout(() => {
  console.error(`Quick checks exceeded ${quickLimitSeconds} seconds. Use 'npm run test:full' for an untimed run.`);
  exitCode = 1;
  deadline.abort();
}, quickLimitSeconds * 1000);

async function worker() {
  while (next < tests.length && exitCode === 0) {
    const index = next++;
    const status = await runSuite(tests[index], logs && path.join(logs, `${index}.log`));
    if (status === 0) passed++;
    else exitCode ||= status;
  }
}

if (!options.full) console.log("Quick checks (use npm run test:full for all suites).");
console.log(`Running ${tests.length} suites with ${workerCount} worker${workerCount === 1 ? "" : "s"}.`);
try {
  await Promise.all(Array.from({ length: workerCount }, worker));
} finally {
  clearTimeout(timer);
  if (logs !== null) fs.rmSync(logs, { recursive: true, force: true });
}
const duration = formatDuration(performance.now() - suiteStarted);
const overBudget = timings.filter(({ milliseconds }) => milliseconds > correctnessBudgetMs);
if (overBudget.length) {
  console.log(`\n${overBudget.length} correctness suites exceeded 2 seconds:`);
  for (const { name, milliseconds } of overBudget.sort((a, b) => b.milliseconds - a.milliseconds)) {
    console.log(`  ${formatDuration(milliseconds).padStart(9)}  ${name}`);
  }
}
if (exitCode === 0) {
  console.log(`\nAll ${passed} suites passed (${duration})`);
} else {
  console.error(`\n${passed} of ${tests.length} suites passed (${duration})`);
  process.exitCode = exitCode;
}
