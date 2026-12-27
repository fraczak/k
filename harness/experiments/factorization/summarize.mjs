import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const paths = process.argv.slice(2);
assert.ok(paths.length === 1 || paths.length === 2, "Usage: node summarize.mjs baseline.json [candidate.json]");
const [first, second] = paths.map(path => JSON.parse(readFileSync(path, "utf8")));

function rows(report) {
  const result = new Map();
  for (const [name, program] of Object.entries(report.programs)) {
    for (const [label, item] of Object.entries(program.cases)) result.set(name + "/" + label, item);
  }
  return result;
}

function quartiles(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  return [0.25, 0.5, 0.75].map(p => {
    const i = (sorted.length - 1) * p;
    const a = sorted[Math.floor(i)];
    return (a + (i % 1) * (sorted[Math.ceil(i)] - a)) / 1000;
  });
}

const baseline = rows(first);
const candidate = second && rows(second);
const table = [["case", "phase", "q1_us", "median_us", "q3_us"]];
if (candidate) {
  assert.deepEqual(new Set(candidate.keys()), new Set(baseline.keys()), "different cases");
  for (const key of ["samples", "batch", "warmup"]) {
    assert.equal(second.settings[key], first.settings[key], "different " + key);
  }
  table[0].push("new_q1_us", "new_median_us", "new_q3_us", "new/old");
}
for (const [key, item] of baseline) {
  const other = candidate?.get(key);
  if (other) {
    // A new representation can change the internal frames. Match the external contract.
    for (const field of ["status", "input", "output"]) assert.deepEqual(other[field], item[field], key + " " + field);
    assert.deepEqual(Object.keys(other.nsPerCall).sort(), Object.keys(item.nsPerCall).sort(), key + " phases");
  }
  for (const [phase, samples] of Object.entries(item.nsPerCall)) {
    const old = quartiles(samples);
    const numbers = [...old];
    if (other) {
      const next = quartiles(other.nsPerCall[phase]);
      numbers.push(...next, next[1] / old[1]);
    }
    table.push([key, phase, ...numbers.map(x => x.toFixed(3))]);
  }
}
for (const row of table) console.log(row.join("\t"));
