import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) throw new Error("Usage: node harness/experiments/summarize.mjs results.json");
const report = JSON.parse(readFileSync(file, "utf8"));

// Linear interpolation gives the usual sample median for even and odd counts.
function quantile(values, p) {
  const sorted = values.toSorted((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  return sorted[lower] + (index - lower) * (sorted[Math.ceil(index)] - sorted[lower]);
}

function micros(ns) {
  return (ns / 1000).toFixed(2);
}

function spread(times) {
  return micros(quantile(times, 0.5)) + " [" + micros(quantile(times, 0.25)) + ", " +
    micros(quantile(times, 0.75)) + "]";
}

function nativeCells({ decodeNs, evalNs, encodeNs }) {
  const total = decodeNs.map((d, i) => d + evalNs[i] + encodeNs[i]);
  const phases = [decodeNs, evalNs, encodeNs].map(v => micros(quantile(v, 0.5))).join(" / ");
  return [spread(total), phases];
}

console.log("Times in µs per wire request, median [Q1, Q3] of batch means. Native phases exclude IPC.\n");
console.log("| Workload | Size | Variant | Wasm | Native | Native decode / eval / encode | Wasm steps |");
console.log("|---|---|---|---:|---:|---:|---:|");
for (const w of report.workloads) {
  for (const c of w.cases) {
    for (const [name, t] of Object.entries(c.timings)) {
      console.log("| " + [w.name, c.size, name, spread(t.wasmNs), ...nativeCells(t.native),
        t.counters.steps].join(" | ") + " |");
      if (t.nativeO1) {
        console.log("| " + [w.name, c.size, name + " -O1", "—", ...nativeCells(t.nativeO1), "—"].join(" | ") + " |");
      }
    }
  }
}
console.log("\nBuild stage observations in ms per fresh artifact.\n");
console.log("| Workload | Variant | Lower | Optimize | Validate | Build + instantiate Wasm | Emit C | Clang -O3 | Clang -O1 |");
console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|");
for (const w of report.workloads) {
  for (const [name, b] of Object.entries(w.builds)) {
    const stages = [w.lowerMs, b.optimizeMs, b.validateMs, b.wasmBuildAndInstantiateMs,
      b.emitCMs, b.clangO3Ms, b.clangO1Ms].map(t => t?.toFixed(1) ?? "—");
    console.log("| " + [w.name, name, ...stages].join(" | ") + " |");
  }
}
