import assert from "node:assert/strict";
import { parse } from "../codecs/int.mjs";
import { backendKVMArtifact, backendObjectForCase, benchmarkLLVM } from "../scripts/benchmark.mjs";

// Check the benchmark's actual factorial lowering without running a large
// allocation workload on machines where the wrong backend might exhaust RAM.
const factorial = backendKVMArtifact({ suite: "arithmetics", rel: "factorial" }, parse("5").pattern);
const llvm = benchmarkLLVM(factorial, "fast");
assert.ok(llvm.includes("call ptr @k_rt_compact("), "factorial must use compacting kVM tail calls");
const addition = backendObjectForCase({ suite: "ieee", rel: "add" });
assert.ok(addition.rels[addition.main]);
console.log("Arithmetic benchmark compilation passed");
