# Profiling and benchmarks

Run from a source checkout with Node.js 22 or newer. Native targets
need Clang. Choose the experiment by the comparison you want to make.
The engines are kVM, kTVM and uVM. Wasm and native are targets.

## Entry points

| Command | Workload |
| --- | --- |
| `npm run benchmark` | Arithmetic through JavaScript, the kVM interpreter, Wasm and LLVM, plus separate KIR-P export timing |
| `npm run compare` | Shared harness for polymorphic list operations (JS, kVM, Wasm, LLVM, kTVM) |
| `npm run perf:poly` | List operations across execution lanes |
| `npm run perf:poly:trace` | List timing phases and call profiles |
| `npm run perf:int` | Integer arithmetic |
| `npm run perf:ieee` | Binary64 arithmetic |
| `npm run perf:mult` | Multiplication algorithm comparison |
| `node harness/experiments/bottlenecks.mjs > results.json` | Paired kTVM compiler-pass, wire, arithmetic, JSON and native build experiments |
| `node harness/experiments/uvm-fusion.mjs` | Isolate fusion and table lookup on a 65,536-bit addition and check the uVM paper's opening example |
| `node harness/experiments/uvm-guarded-ieee.mjs` | Compare optional binary64 multiplication dispatch with the hosted K fallback |
| `node harness/experiments/uvm-compare.mjs --workload lsb_add` | Compare all three compiled engines on both targets |
| `npm run benchmark:html` | Render generated benchmark-results.json |

In `npm run benchmark`, Wasm and LLVM consume the same specialized kVM
program. The LLVM backend compacts its allocation arena at eligible
self-tail calls. Older benchmark runs that passed the intermediate KIR
directly to LLVM used a different lowering. Regenerate those baselines
before comparing memory usage. The reported peak RSS belongs to the
benchmark worker. Measure the LLVM server process separately for its
native memory use. Set `BENCHMARK_STRICT=1` to fail the run if any job
fails or times out.

See the [experiment guide](../harness/experiments/README.md) for inputs,
prerequisites and output formats. For a small list trace, run

```sh
ITERATIONS=1 LIST_LENGTH=10 npm run perf:poly:trace
```

`LIST_LENGTH` and `ITERATIONS` set workload and sample counts.
`TRACE_SAMPLES` controls trace repetitions. `WASM_ONLY=1` or `LLVM_ONLY=1`
selects a target; `BACKENDS_ONLY=1` skips native JavaScript baselines in the
performance scripts. Available lanes vary by tool.

The shared harness also supports explicit conformance and profile modes:

```sh
npm run compare -- --listLength 10 --iterations 1
npm run compare -- --listLength 10 --conformance
npm run compare -- --listLength 10 --profile
```

Inspect per-backend status: a tool can report an unavailable or failed lane
while continuing measurements for others.

## What the timings mean

End-to-end request time can include:

1. process input and output;
2. wire decoding and encoding;
3. conversion to/from a target arena;
4. relation evaluation.

In-process Wasm measurements and persistent LLVM executables have different
boundary costs. Compare evaluation and end-to-end time separately, and report
workload, engine, warmup, sample count, and machine with results.

Call profiles count relation invocations and tail-loop iterations. Matching
counts can reveal consistent work across backends; they do not prove identical
results or semantic equivalence. Correctness checks must compare outputs and
their envelopes where schema identity matters.

## Implementation

The shared harness lives in [harness/](../harness/).
Wasm profiling globals and arena access are emitted by
[kvm2wasm.mjs](../backends/wasm/src/kvm2wasm.mjs).
The kVM interpreter increments `context.profile` counters, and backend
performance helpers collect profiles and phase timings.

The [archived kVM and kTVM comparison](archive/KVM_VS_KTVM_COMPARATIVE_STUDY.md)
reports a November 2026 run. The [uVM paper](../paper/uvm.pdf) separates
its comparison of complete engines from a controlled experiment within
one engine. Use the [test suites](../tests/README.md) for regression checks.

The kTVM experiments include two ARM64 baseline runs, per-phase timings and
an ordered list of candidate compiler improvements. To compare a new revision,
run the same fixtures and print medians and interquartile ranges with
`node harness/experiments/summarize.mjs results.json`.
See the [experiment design and baseline](../harness/experiments/README.md).
