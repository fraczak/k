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

function printHelp() {
  console.log(`Usage: node scripts/run-tests.mjs [options]

Runs the comprehensive K language test suite, including core unit tests,
type derivation, codecs, object encoding, conformance, REPL, interpreter,
and arithmetic suites.

Options:
  -j, --jobs <count>
      Set the number of concurrent suites (default: ${defaultJobs} on this machine).
      Set to 1 for a serial run.
  -h, --help
      Show this help message and exit.`);
}

const { values: options } = parseArgs({ options: {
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
  .map((name) => [`tests/code-derivation/${name}`, node, [`tests/code-derivation/${name}`]]);

const tests = [
  // Start long-running suites early so they can overlap the shorter suites.
  ["tests/test-arithmetics.mjs", node, ["tests/test-arithmetics.mjs"]],
  ["tests/test-djson.mjs", node, ["tests/test-djson.mjs"]],
  ["tests/test-ieee-arithmetic.mjs", node, ["tests/test-ieee-arithmetic.mjs"]],
  ["tests/test-uvm.mjs", node, ["tests/test-uvm.mjs"]],
  ["tests/test-trusted-wire.mjs", node, ["tests/test-trusted-wire.mjs"]],
  ["tests/test-uvm-wire-providers.mjs", node, ["tests/test-uvm-wire-providers.mjs"]],
  ["tests/test-uvm-live-session.mjs", node, ["tests/test-uvm-live-session.mjs"]],
  ["tests/test-uvm-live.mjs", node, ["tests/test-uvm-live.mjs"]],
  ["tests/test-uvm-live-device.mjs", node, ["tests/test-uvm-live-device.mjs"]],
  ["tests/test-uvm-live-polymorphic.mjs", node, ["tests/test-uvm-live-polymorphic.mjs"]],
  ["tests/test-uvm-cpu-images.mjs", node, ["tests/test-uvm-cpu-images.mjs"]],
  ["tests/test-polymorphic-boundary.mjs", node, ["tests/test-polymorphic-boundary.mjs"]],
  ["tests/test-integer.mjs", node, ["tests/test-integer.mjs"]],
  ["ktvm/llvm/test-llvm.mjs", node, ["ktvm/llvm/test-llvm.mjs"]],
  ["tests/integration.sh", path.join(root, "tests/integration.sh"), []],
  ["tests/test-doc-examples.mjs", node, ["tests/test-doc-examples.mjs"]],
  ["tests/test-repl.mjs", node, ["tests/test-repl.mjs"]],
  ["ktvm/test-conformance.mjs", node, ["ktvm/test-conformance.mjs"]],
  ["ktvm/wasm/test-wasm.mjs", node, ["ktvm/wasm/test-wasm.mjs"]],
  ["tests/test-repl-html.mjs", node, ["tests/test-repl-html.mjs"]],
  ["tests/test-parse-json.mjs", node, ["tests/test-parse-json.mjs"]],
  ["tests/test-poly.mjs", node, ["tests/test-poly.mjs"]],
  ["ktvm/test-optimize.mjs", node, ["ktvm/test-optimize.mjs"]],
  ["tests/test.mjs", node, ["tests/test.mjs"]],
  [
    "tests/test-named-patterns.mjs",
    node,
    ["tests/test-named-patterns.mjs"]
  ],
  ...derivationTests,
  ["tests/test-paper-examples.mjs", node, ["tests/test-paper-examples.mjs"]],
  ["tests/test-hash-fuzz.mjs", node, ["tests/test-hash-fuzz.mjs"]],
  ["tests/test-hash-normalization.mjs", node, ["tests/test-hash-normalization.mjs"]],
  ["tests/test-structural-values.mjs", node, ["tests/test-structural-values.mjs"]],
  ["tests/test-codecs.mjs", node, ["tests/test-codecs.mjs"]],
  ["tests/test-djson-methods.mjs",
    node,
    ["tests/test-djson-methods.mjs"]
  ],
  ["tests/test-lib.mjs", node, ["tests/test-lib.mjs"]],
  ["tests/test-generic.mjs", node, ["tests/test-generic.mjs"]],
  ["tests/test-ieee.mjs", node, ["tests/test-ieee.mjs"]],
  ["tests/test-library-isolation.mjs", node, ["tests/test-library-isolation.mjs"]],
  ["tests/test-deep-wire-value.mjs", node, ["tests/test-deep-wire-value.mjs"]],
  ["tests/test-k-object.mjs", node, ["tests/test-k-object.mjs"]],
  ["tests/test-kir.mjs", node, ["tests/test-kir.mjs"]],
  ["tests/test-validate-object.mjs", node, ["tests/test-validate-object.mjs"]],
  ["conformance/run.mjs", node, ["conformance/run.mjs"]],
  ["tests/test-tree-view.mjs", node, ["tests/test-tree-view.mjs"]],
  ["tests/test-kvm.mjs", node, ["tests/test-kvm.mjs"]],
  ["tests/test-kvm-polymorphic.mjs", node, ["tests/test-kvm-polymorphic.mjs"]],
  ["ktvm/test-ktvm.mjs", node, ["ktvm/test-ktvm.mjs"]],
  ["tests/test-polymorphic-tdd.mjs", node, ["tests/test-polymorphic-tdd.mjs"]]
];

function formatDuration(milliseconds) {
  if (milliseconds < 1000) return `${milliseconds.toFixed(0)} ms`;
  return `${(milliseconds / 1000).toFixed(2)} s`;
}

async function runSuite([name, command, args], logPath) {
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
        stdio: log === null ? "inherit" : ["ignore", log, log]
      });
      child.on("error", cause => { error = cause; });
      child.on("close", (status, signal) => resolve({ status, signal }));
    }));
  } finally {
    if (log !== null) fs.closeSync(log);
  }
  const duration = formatDuration(performance.now() - started);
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
let next = 0;
let passed = 0;
let exitCode = 0;
async function worker() {
  while (next < tests.length && exitCode === 0) {
    const index = next++;
    const status = await runSuite(tests[index], logs && path.join(logs, `${index}.log`));
    if (status === 0) passed++;
    else exitCode ||= status;
  }
}

console.log(`Running ${tests.length} suites with ${workerCount} worker${workerCount === 1 ? "" : "s"}.`);
try {
  await Promise.all(Array.from({ length: workerCount }, worker));
} finally {
  if (logs !== null) fs.rmSync(logs, { recursive: true, force: true });
}
const duration = formatDuration(performance.now() - suiteStarted);
if (exitCode === 0) {
  console.log(`\nAll ${passed} suites passed (${duration})`);
} else {
  console.error(`\n${passed} of ${tests.length} suites passed (${duration})`);
  process.exitCode = exitCode;
}
