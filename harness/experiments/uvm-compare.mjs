#!/usr/bin/env node
/**
 * 4-Regime Head-to-Head Benchmark Runner (`harness/experiments/uvm-compare.mjs`).
 *
 * Compares `uvm`, `kvm`, `ktvm`, and `mixedvm` across both `llvm` (Native `-O3`)
 * and `wasm` (WebAssembly) on all 4 architectural regimes:
 *   1. Non-tail `append`-based `reverse` (N = 256, 1024, 10000) + opaque `identity` (512)
 *   2. Polymorphic structural lists (`Examples/poly.k` at L = 200 and L = 1000)
 *   3. Streaming & Karatsuba arithmetic (`lsb_add` 64k, `times` 256b/1024b, `square12(3)`, `square9(987654321)`)
 *   4. Speculative RFC 8259 JSON parsing (`lib/djson.k` `parse_json` at 8 & 60 objects + failure check)
 *
 * Usage:
 *   node harness/experiments/uvm-compare.mjs [--regime 1|2|3|4] [--target llvm,wasm]
 *     [--vm uvm,kvm,ktvm,mixedvm] [--mixed-root /home/wojtek/gits/K/k] > results.json
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uvmRoot = path.resolve(__dirname, "../..");
const defaultMixedRoot = path.resolve(uvmRoot, "../k");
const defaultAppendK = path.resolve(uvmRoot, "../benchmarks/419272c-six-targets/append.k");
const cellScript = path.join(__dirname, "uvm-compare-cell.mjs");

const { values } = parseArgs({
  options: {
    regime: { type: "string" },
    workload: { type: "string" },
    target: { type: "string", default: "llvm,wasm" },
    vm: { type: "string", default: "uvm,kvm,ktvm,mixedvm" },
    "mixed-root": { type: "string", default: defaultMixedRoot },
    "append-k": { type: "string", default: defaultAppendK },
    samples: { type: "string", default: "7" },
    "exec-timeout-ms": { type: "string", default: "15000" },
    "rss-cap-mib": { type: "string", default: "1536" },
    help: { type: "boolean" }
  }
});

if (values.help) {
  console.error(
    "Usage: node harness/experiments/uvm-compare.mjs [--regime 1,2,3,4] [--workload name]\n" +
    "  [--target llvm,wasm] [--vm uvm,kvm,ktvm,mixedvm] > results.json"
  );
  process.exit(0);
}

const ALL_SUITES = [
  // Regime 1: Non-tail recursion & zero-copy opaque forwarding
  { regime: 1, workload: "append", sizes: [256, 1024, 10000], timeoutMs: 40000 },
  { regime: 1, workload: "identity", sizes: [512] },

  // Regime 2: Polymorphic structural lists (Examples/poly.k — specialized per listLength)
  { regime: 2, workload: "poly-reverse", sizes: [200] },
  { regime: 2, workload: "poly-reverse", sizes: [1000] },
  { regime: 2, workload: "poly-concat", sizes: [200] },
  { regime: 2, workload: "poly-concat", sizes: [1000] },
  { regime: 2, workload: "poly-split_by", sizes: [200] },
  { regime: 2, workload: "poly-split_by", sizes: [1000] },
  { regime: 2, workload: "poly-get_nth", sizes: [200] },
  { regime: 2, workload: "poly-get_nth", sizes: [1000] },
  { regime: 2, workload: "poly-length", sizes: [200] },
  { regime: 2, workload: "poly-length", sizes: [1000] },

  // Regime 3: Streaming bitstreams & deep Karatsuba big-int arithmetic
  { regime: 3, workload: "lsb_add", sizes: [65536] },
  { regime: 3, workload: "times", sizes: [256, 1024] },
  { regime: 3, workload: "square12", sizes: [3] },
  { regime: 3, workload: "square9", sizes: [987654321], timeoutMs: 15000 },

  // Regime 4: Speculative RFC 8259 JSON parsing + rollback
  { regime: 4, workload: "json", sizes: [8, 60] }
];

const targets = values.target.split(",").map((s) => s.trim()).filter(Boolean);
const vms = values.vm.split(",").map((s) => s.trim()).filter(Boolean);
const regimeFilter = values.regime
  ? new Set(values.regime.split(",").map((s) => Number(s.trim())))
  : null;
const workloadFilter = values.workload
  ? new Set(values.workload.split(",").map((s) => s.trim()))
  : null;

const mixedRoot = path.resolve(values["mixed-root"]);
const appendK = path.resolve(values["append-k"]);
const samples = Number(values.samples);
const baseExecTimeoutMs = Number(values["exec-timeout-ms"]);
const rssCapMiB = Number(values["rss-cap-mib"]);

const suites = ALL_SUITES.filter(
  (s) => (!regimeFilter || regimeFilter.has(s.regime)) && (!workloadFilter || workloadFilter.has(s.workload))
);

function killDescendantsAndSelf(pid) {
  try {
    for (const t of fs.readdirSync(`/proc/${pid}/task`)) {
      try {
        const kids = fs.readFileSync(`/proc/${pid}/task/${t}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
        for (const k of kids) killDescendantsAndSelf(Number(k));
      } catch { /* gone */ }
    }
  } catch { /* gone */ }
  try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
}

function runSuiteCell({ vm, target, workload, sizes, execTimeoutMs }) {
  return new Promise((resolve) => {
    const root = vm === "mixedvm" ? mixedRoot : uvmRoot;
    if (vm === "mixedvm" && !fs.existsSync(path.join(mixedRoot, "mixedvm/targets/index.mjs"))) {
      resolve(sizes.map((size) => ({
        vm, target, workload, size, status: "SKIPPED", error: "mixedVM checkout not found"
      })));
      return;
    }

    const payload = JSON.stringify({
      root,
      vm,
      target,
      workload,
      sizes,
      appendK,
      samples,
      rssCapMiB
    });

    const child = spawn(process.execPath, [cellScript, payload], {
      stdio: ["ignore", "pipe", "pipe"]
    });

    const collected = new Map();
    let stdoutBuf = "";
    let stderrBuf = "";
    let built = false;
    let timedOut = false;
    let timer = null;

    const armTimer = (ms) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        killDescendantsAndSelf(child.pid);
      }, ms);
    };

    // Compilation phase budget (90s for large libraries like djson.k + clang -O3)
    armTimer(90_000);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let nl;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line.startsWith("BUILT ")) {
          built = true;
          armTimer(execTimeoutMs);
        } else if (line.startsWith("CELL ")) {
          try {
            const obj = JSON.parse(line.slice(5));
            collected.set(obj.size, obj);
            armTimer(execTimeoutMs);
          } catch { /* ignore */ }
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      const out = [];
      for (const sz of sizes) {
        if (collected.has(sz)) {
          out.push(collected.get(sz));
        } else if (timedOut) {
          out.push({
            vm,
            target,
            workload,
            size: sz,
            status: built ? "TIMEOUT" : "BUILD_TIMEOUT",
            error: built ? `Exceeded ${execTimeoutMs} ms runtime limit` : "Exceeded 90s compile limit"
          });
        } else {
          const errLine = stderrBuf.trim().split("\n").pop() || `Worker exited (${code ?? signal})`;
          out.push({
            vm,
            target,
            workload,
            size: sz,
            status: "CRASH",
            error: errLine.slice(0, 220)
          });
        }
      }
      resolve(out);
    });
  });
}

function fmtCell(c) {
  if (!c) return "—";
  if (c.status !== "OK") {
    if (c.status === "TIMEOUT") return `TIMEOUT (>${Math.round((c.timeoutMs || baseExecTimeoutMs) / 1000)}s)`;
    if (c.status === "RSS_CAP") return `OOM (>${rssCapMiB} MiB)`;
    if (/Maximum call stack/i.test(c.error || "")) return "STACK_OVERFLOW";
    if (/SIGSEGV/i.test(c.error || "")) return "SIGSEGV (stack)";
    if (/QUOTA/i.test(c.error || "") || /code=-2/.test(c.error || "")) return "STEP_QUOTA";
    return `${c.status}: ${(c.error || "").slice(0, 28)}`;
  }
  const mem = c.target === "llvm"
    ? `${c.peakRssMiB.toFixed(1)}M`
    : (c.wasmMemMiB != null ? `${c.wasmMemMiB.toFixed(1)}M` : "");
  return `${c.medianMs.toFixed(2)} ms${mem ? ` (${mem})` : ""}`;
}

const allCells = [];
for (const s of suites) {
  const execTimeoutMs = s.timeoutMs ?? baseExecTimeoutMs;
  for (const target of targets) {
    for (const vm of vms) {
      process.stderr.write(`[bench] regime=${s.regime} ${target}/${vm} ${s.workload} (${s.sizes.join(",")}) ... `);
      const t0 = performance.now();
      const cells = await runSuiteCell({ vm, target, workload: s.workload, sizes: s.sizes, execTimeoutMs });
      for (const c of cells) {
        c.regime = s.regime;
        c.timeoutMs = execTimeoutMs;
        allCells.push(c);
      }
      const summary = cells.map((c) => `${c.size}:${fmtCell(c)}`).join(" | ");
      process.stderr.write(`${summary}  [${((performance.now() - t0) / 1000).toFixed(1)}s]\n`);
    }
  }
}

// Print clean Markdown summary tables per target to stderr
for (const target of targets) {
  process.stderr.write(`\n### Summary (${target.toUpperCase()})\n`);
  process.stderr.write(`| Regime | Workload | Size | ${vms.join(" | ")} |\n`);
  process.stderr.write(`| :---: | :--- | ---: | ${vms.map(() => "---:").join(" | ")} |\n`);
  for (const s of suites) {
    for (const sz of s.sizes) {
      const cols = vms.map((vm) => {
        const c = allCells.find(
          (x) => x.target === target && x.vm === vm && x.workload === s.workload && x.size === sz
        );
        return fmtCell(c);
      });
      process.stderr.write(`| ${s.regime} | \`${s.workload}\` | ${sz} | ${cols.join(" | ")} |\n`);
    }
  }
}

let clangVer = "clang";
try {
  clangVer = execFileSync("clang", ["--version"], { encoding: "utf8" }).split("\n")[0].trim();
} catch { /* ignore */ }

const report = {
  environment: {
    timestamp: new Date().toISOString(),
    node: process.version,
    v8: process.versions.v8,
    clang: clangVer,
    os: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    cpu: os.cpus()[0]?.model || "unknown",
    cores: os.availableParallelism()
  },
  config: { targets, vms, samples, baseExecTimeoutMs, rssCapMiB },
  cells: allCells
};

process.stdout.write(JSON.stringify(report, null, 2) + "\n");
